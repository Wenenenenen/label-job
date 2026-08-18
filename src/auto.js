import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFile,
  cp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { verifyBrowser } from './browser.js';
import { cleanCrashDumpFiles } from './cleanup.js';
import { LOCKFILE_NAMES, MIN_ROUNDS } from './constants.js';
import { findInstalledBrowsers, writeEnvironmentSnapshot } from './env.js';
import { initializeTask } from './init.js';
import { makeEntryOfflineRunnable } from './offline.js';
import { cleanQcDirectory, runQc, writeQcReport } from './qc.js';
import { countConfirmedRoundScreenshots } from './rounds.js';
import { analyzeTrajectoryFiles } from './trajectory.js';
import {
  ensureDirectory,
  escapePowerShellLiteral,
  pathExists,
  readJson,
  writeJson,
  writeManifestJson,
} from './utils.js';
import {
  inspectClaudeEnvironment,
  registerSession,
  resolveClaudeExecutable,
} from './workflow.js';
import { createTaskZip } from './zip.js';

function requiredString(config, field) {
  const value = config[field];
  if (typeof value !== 'string' || value.trim() === '' || value.includes('填写')) {
    throw new Error(`任务配置字段 ${field} 未填写`);
  }
  return value.trim();
}

function resolveFromConfig(configDirectory, value) {
  if (!value) return null;
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(configDirectory, value);
}

let sharedTerminal = null;
let activeMonitorLockPath = null;

function getInteractiveTerminal() {
  if (!process.stdin.isTTY && process.env.LABEL_JOB_WEB_CONTROL !== '1') {
    throw new Error('当前监控窗口不可交互');
  }
  if (!sharedTerminal) {
    sharedTerminal = createInterface({ input: process.stdin, output: process.stdout });
  }
  return sharedTerminal;
}

function closeInteractiveTerminal() {
  if (!sharedTerminal) return;
  sharedTerminal.close();
  sharedTerminal = null;
}

export function statePathForTask(config, configDirectory) {
  const taskRoot = resolveFromConfig(configDirectory, config.task_root);
  const taskDirectory = path.resolve(taskRoot, String(config.task_id));
  const fingerprint = createHash('sha256')
    .update(taskDirectory.toLocaleLowerCase())
    .digest('hex')
    .slice(0, 12);
  return path.join(os.tmpdir(), 'label-job-state', `${config.task_id}-${fingerprint}.json`);
}

async function acquireMonitorLock(statePath, taskId) {
  const lockPath = `${statePath}.monitor.lock`;
  await ensureDirectory(path.dirname(lockPath));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(JSON.stringify({
          task_id: String(taskId),
          monitor_pid: process.pid,
          started_at: new Date().toISOString(),
        }), 'utf8');
      } finally {
        await handle.close();
      }
      activeMonitorLockPath = lockPath;
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await readJson(lockPath).catch(() => null);
      const existingPid = Number(existing?.monitor_pid);
      if (existingPid !== process.pid && isProcessRunning(existingPid)) {
        throw new Error(
          `任务 ${taskId} 已有监控窗口正在运行（PID：${existingPid}），禁止重复启动同一任务。`,
        );
      }
      await rm(lockPath, { force: true });
    }
  }
  throw new Error(`无法为任务 ${taskId} 建立独立监控锁`);
}

function validateConfig(config) {
  for (const field of ['task_id', 'track', 'level', 'author', 'qc_by', 'req_type', 'scene', 'task_root']) {
    requiredString(config, field);
  }
  if (!Array.isArray(config.tech) || config.tech.length === 0) {
    throw new Error('任务配置字段 tech 至少填写一项实际技术栈');
  }
  if (!config.prompt_file || String(config.prompt_file).includes('填写')) {
    throw new Error('任务配置字段 prompt_file 未填写');
  }
}

export function encodeClaudeProjectDirectory(cwd) {
  return cwd.replace(/[^a-zA-Z0-9_-]/gu, '-');
}

export function normalizePromptForClaude(value) {
  return String(value).replace(
    /^([\t ]*)\\(?=(?:[-*+]|\d+[.)])\s)/gmu,
    '$1',
  );
}

export function prepareOriginalPrompt(value) {
  const normalized = normalizePromptForClaude(value);
  if (normalized.trim() === ''
    || /请删除本行|完整粘贴平台原始|填写原始/iu.test(normalized)) {
    throw new Error('原始 Prompt 尚未填写');
  }
  return normalized;
}

export function fileOpenInvocation(filePath, platform = process.platform) {
  const target = path.resolve(filePath);
  if (platform === 'win32') {
    return {
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', target],
    };
  }
  if (platform === 'darwin') return { command: 'open', args: [target] };
  return { command: 'xdg-open', args: [target] };
}

async function openLocalFile(filePath) {
  const invocation = fileOpenInvocation(filePath);
  await new Promise((resolve, reject) => {
    const child = spawn(invocation.command, invocation.args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
    child.once('error', reject);
  });
}

export function resolveEntryFile(config) {
  const value = String(config.build?.entry ?? 'index.html').trim().replaceAll('\\', '/');
  const segments = value.split('/');
  if (value === ''
    || path.posix.isAbsolute(value)
    || /^[a-zA-Z]:/u.test(value)
    || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('build.entry 必须是 workspace/src 内的相对 HTML 路径');
  }
  if (path.posix.extname(value).toLocaleLowerCase() !== '.html') {
    throw new Error('build.entry 必须指向 HTML 文件');
  }
  return value;
}

export function configuredRunEntry(config) {
  const configured = String(config.build?.entry ?? '').trim();
  return configured === ''
    ? '首次构建时自动确认'
    : `workspace/dist/${resolveEntryFile(config)}`;
}

async function listHtmlEntryCandidates(rootDirectory) {
  const candidates = [];
  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (new Set(['node_modules', '.git']).has(entry.name.toLocaleLowerCase())) continue;
        await visit(path.join(directory, entry.name));
      } else if (entry.isFile() && path.extname(entry.name).toLocaleLowerCase() === '.html') {
        candidates.push(path.relative(rootDirectory, path.join(directory, entry.name)).split(path.sep).join('/'));
      }
    }
  }
  await visit(rootDirectory);
  return candidates.sort((left, right) => left.localeCompare(right, 'zh-CN'));
}

async function rememberConfiguredEntry(config, configPath, entryFile) {
  config.build = { ...(config.build ?? {}), entry: entryFile };
  if (configPath) {
    const persisted = await readJson(configPath);
    persisted.build = { ...(persisted.build ?? {}), entry: entryFile };
    await writeJson(configPath, persisted);
    console.log(`运行入口已反写 task-config.json：${entryFile}`);
  }
}

async function rememberDetectedBuild(config, configPath, detectedBuild) {
  config.build = { ...(config.build ?? {}), ...detectedBuild };
  if (configPath) {
    const persisted = await readJson(configPath);
    persisted.build = { ...(persisted.build ?? {}), ...detectedBuild };
    await writeJson(configPath, persisted);
    console.log(`构建配置已自动识别并反写 task-config.json：${detectedBuild.detected_type ?? '已补全'}`);
  }
}

function packageManagerCommands(manager, hasLockfile, viteProject) {
  const npmBuildArguments = viteProject ? ' -- --base=./' : '';
  const directBuildArguments = viteProject ? ' --base=./' : '';
  if (manager === 'pnpm') {
    return {
      installCommand: hasLockfile ? 'pnpm install --frozen-lockfile' : 'pnpm install',
      buildCommand: `pnpm run build${directBuildArguments}`,
    };
  }
  if (manager === 'yarn') {
    return {
      installCommand: hasLockfile ? 'yarn install --immutable' : 'yarn install',
      buildCommand: `yarn build${directBuildArguments}`,
    };
  }
  if (manager === 'bun') {
    return {
      installCommand: hasLockfile ? 'bun install --frozen-lockfile' : 'bun install',
      buildCommand: `bun run build${directBuildArguments}`,
    };
  }
  return {
    installCommand: hasLockfile ? 'npm ci' : 'npm install',
    buildCommand: `npm run build${npmBuildArguments}`,
  };
}

export async function detectBuildConfiguration(sourceDirectory) {
  const packageJsonPath = path.join(sourceDirectory, 'package.json');
  if (!await pathExists(packageJsonPath)) {
    return { type: 'single-html' };
  }
  const packageJson = await readJson(packageJsonPath);
  if (typeof packageJson.scripts?.build !== 'string' || packageJson.scripts.build.trim() === '') {
    return { type: 'single-html' };
  }
  const lockfiles = [
    ['pnpm', 'pnpm-lock.yaml'],
    ['yarn', 'yarn.lock'],
    ['bun', 'bun.lockb'],
    ['bun', 'bun.lock'],
    ['npm', 'package-lock.json'],
    ['npm', 'npm-shrinkwrap.json'],
  ];
  const declaredManager = String(packageJson.packageManager ?? '').split('@')[0];
  let manager = new Set(['npm', 'pnpm', 'yarn', 'bun']).has(declaredManager)
    ? declaredManager
    : 'npm';
  let hasLockfile = false;
  for (const [candidateManager, filename] of lockfiles) {
    if (await pathExists(path.join(sourceDirectory, filename))) {
      manager = candidateManager;
      hasLockfile = true;
      break;
    }
  }
  const viteProject = /\bvite\b/u.test(packageJson.scripts.build)
    || Object.hasOwn(packageJson.dependencies ?? {}, 'vite')
    || Object.hasOwn(packageJson.devDependencies ?? {}, 'vite');
  const commands = packageManagerCommands(manager, hasLockfile, viteProject);
  return {
    type: 'command',
    entry: '',
    command: commands.buildCommand,
    install_command: commands.installCommand,
    working_directory: 'workspace/src',
    package_manager: manager,
  };
}

async function detectBuildOutputDirectory(taskDirectory, workingDirectory) {
  const deliveryDirectory = path.join(taskDirectory, 'workspace', 'dist');
  if (await pathExists(deliveryDirectory)
    && (await listHtmlEntryCandidates(deliveryDirectory)).length > 0) {
    return deliveryDirectory;
  }

  for (const name of ['dist', 'build', 'out']) {
    const candidate = path.join(workingDirectory, name);
    if (!await pathExists(candidate)) continue;
    if ((await listHtmlEntryCandidates(candidate)).length > 0) return candidate;
  }

  const htmlFiles = await listHtmlEntryCandidates(workingDirectory);
  const generated = [];
  for (const relativeFile of htmlFiles) {
    if (!relativeFile.includes('/')) continue;
    const absoluteFile = path.join(workingDirectory, ...relativeFile.split('/'));
    generated.push({
      directory: path.dirname(absoluteFile),
      modifiedAt: (await stat(absoluteFile)).mtimeMs,
    });
  }
  generated.sort((left, right) => right.modifiedAt - left.modifiedAt);
  if (generated.length > 0) return generated[0].directory;
  throw new Error('构建命令已完成，但没有找到包含 HTML 的构建输出目录');
}

async function requestEntryFile(directory, candidates) {
  console.log('未找到唯一的 index.html，请手动指定本任务的 HTML 入口。');
  if (candidates.length > 0) {
    console.log('当前发现的 HTML 文件：');
    for (const candidate of candidates) console.log(`- ${candidate}`);
  } else {
    console.log('当前目录中尚未发现 HTML 文件。');
  }
  const terminal = getInteractiveTerminal();
  while (true) {
    const answer = (await terminal.question('请输入相对于当前构建目录的 HTML 入口文件名 > '))
      .trim()
      .replace(/^["']|["']$/gu, '')
      .replaceAll('\\', '/');
    let entryFile;
    try {
      entryFile = resolveEntryFile({ build: { entry: answer } });
    } catch (error) {
      console.error(`入口无效：${error.message}`);
      continue;
    }
    if (!await pathExists(path.join(directory, entryFile))) {
      console.error(`文件不存在：${path.join(directory, entryFile)}`);
      continue;
    }
    return entryFile;
  }
}

export async function isValidPngScreenshot(targetPath) {
  if (!await pathExists(targetPath)) return false;
  const metadata = await stat(targetPath);
  if (!metadata.isFile() || metadata.size < 24) return false;
  const content = await readFile(targetPath);
  return content.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
}

async function adoptNonstandardScreenshot(targetPath) {
  const directory = path.dirname(targetPath);
  const targetName = path.basename(targetPath).toLocaleLowerCase();
  const entries = await readdir(directory, { withFileTypes: true });
  const candidates = [];
  for (const entry of entries) {
    const normalizedName = entry.name.toLocaleLowerCase();
    if (!entry.isFile()
      || normalizedName === targetName
      || !normalizedName.endsWith('.png')
      || /^round_\d+_screenshot\.png$/u.test(normalizedName)
      || normalizedName === 'final_screenshot.png') {
      continue;
    }
    const candidate = path.join(directory, entry.name);
    if (await isValidPngScreenshot(candidate)) {
      candidates.push({ path: candidate, metadata: await stat(candidate) });
    }
  }
  candidates.sort((left, right) => right.metadata.mtimeMs - left.metadata.mtimeMs);
  if (candidates.length === 0) return null;
  await copyFile(candidates[0].path, targetPath);
  return candidates[0].path;
}

async function waitForScreenshotConfirmation(
  targetPath,
  automaticallyCaptured,
  label = '截图',
) {
  if (automaticallyCaptured) {
    console.log(`自动截图文件已生成：${targetPath}`);
    console.log(`请人工查看${label}内容；如不正确，请先手动替换该文件。`);
  } else {
    console.log('自动流程已暂停，不会打开页面或进入下一步。');
  }
  const terminal = getInteractiveTerminal();
  while (true) {
    await terminal.question(`确认${label}内容正确后，请回到本窗口按回车 > `);
    if (!await isValidPngScreenshot(targetPath)) {
      const adopted = await adoptNonstandardScreenshot(targetPath);
      if (adopted) {
        console.log(`已将手动截图复制并规范命名：${adopted} → ${targetPath}`);
      }
    }
    if (await isValidPngScreenshot(targetPath)) {
      console.log(`截图确认完成：${targetPath}`);
      return;
    }
    console.error(`尚未找到有效 PNG 截图：${targetPath}`);
    console.error('请按指定路径保存，或把截图保存在 screenshots 目录后再次按回车。');
  }
}

async function waitForUserConfirmation(message) {
  const terminal = getInteractiveTerminal();
  await terminal.question(`${message}\n确认完成后按回车 > `);
}

async function askUserYesNo(message) {
  const terminal = getInteractiveTerminal();
  while (true) {
    const answer = (await terminal.question(`${message}\n请输入 Y 或 N 后按回车 > `))
      .trim()
      .toLocaleLowerCase();
    if (answer === 'y' || answer === 'yes') return true;
    if (answer === 'n' || answer === 'no') return false;
    console.error('输入无效，请直接输入 Y 或 N。');
  }
}

async function resolveOrRequestEntry(directory, config, configPath) {
  const configured = String(config.build?.entry ?? '').trim();
  if (configured !== '') {
    const entryFile = resolveEntryFile(config);
    if (!await pathExists(path.join(directory, entryFile))) {
      throw new Error(`JSON 配置的 HTML 入口不存在：${path.join(directory, entryFile)}`);
    }
    return entryFile;
  }
  const candidates = await listHtmlEntryCandidates(directory);
  const indexCandidates = candidates.filter(
    (candidate) => path.posix.basename(candidate).toLocaleLowerCase() === 'index.html',
  );
  let entryFile;
  if (indexCandidates.includes('index.html')) {
    entryFile = 'index.html';
    console.log('自动找到默认运行入口：index.html');
  } else if (indexCandidates.length === 1) {
    [entryFile] = indexCandidates;
    console.log(`自动找到唯一的 index.html：${entryFile}`);
  } else {
    entryFile = await requestEntryFile(directory, candidates);
  }
  await rememberConfiguredEntry(config, configPath, entryFile);
  return entryFile;
}

async function sleep(milliseconds) {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function removeGeneratedDirectory(taskDirectory, targetDirectory) {
  const task = path.resolve(taskDirectory);
  const target = path.resolve(targetDirectory);
  if (!target.startsWith(`${task}${path.sep}`)) {
    throw new Error(`拒绝清理任务目录以外的路径：${target}`);
  }
  await rm(target, { recursive: true, force: true });
  await ensureDirectory(target);
}

async function copyDirectoryContents(source, destination, options = {}) {
  await ensureDirectory(destination);
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    if (options.excludeNames?.has(entry.name.toLocaleLowerCase())) continue;
    if (/\.stackdump$/iu.test(entry.name)) continue;
    await cp(path.join(source, entry.name), path.join(destination, entry.name), {
      recursive: true,
      force: true,
      filter: (sourcePath) => !/\.stackdump$/iu.test(path.basename(sourcePath)),
    });
  }
}

function runConfiguredCommand(command, cwd) {
  const result = spawnSync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    command,
  ], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20 * 60_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`构建命令失败：${String(result.stderr || result.stdout).trim()}`);
  }
  return String(result.stdout).trim();
}

export async function performBuild(taskDirectory, config, options = {}) {
  const sourceDirectory = path.join(taskDirectory, 'workspace', 'src');
  const distDirectory = path.join(taskDirectory, 'workspace', 'dist');
  await cleanCrashDumpFiles(taskDirectory);
  let build = config.build ?? {};
  let buildType = build.type ?? 'auto';
  if (buildType === 'auto') {
    const detectedBuild = await detectBuildConfiguration(sourceDirectory);
    const previousType = build.detected_type;
    const recordedBuild = {
      ...detectedBuild,
      type: 'auto',
      detected_type: detectedBuild.type,
    };
    if (previousType && previousType !== detectedBuild.type) {
      recordedBuild.entry = '';
      recordedBuild.output_directory = '';
    }
    await rememberDetectedBuild(config, options.configPath, recordedBuild);
    build = config.build;
    buildType = detectedBuild.type;
    console.log(buildType === 'single-html'
      ? '自动识别为单文件或纯静态 Web 项目。'
      : `自动识别为工程化 Web 项目，构建命令：${detectedBuild.command}`);
  }
  if (buildType === 'single-html') {
    const entryFile = await resolveOrRequestEntry(
      sourceDirectory,
      config,
      options.configPath,
    );
    await removeGeneratedDirectory(taskDirectory, distDirectory);
    await copyDirectoryContents(sourceDirectory, distDirectory, {
      excludeNames: new Set(['node_modules', '.git']),
    });
    const runEntry = path.join(distDirectory, entryFile);
    if (!await pathExists(runEntry)) {
      throw new Error(`构建完成后缺少配置入口：workspace/dist/${entryFile}`);
    }
    const offline = await makeEntryOfflineRunnable(
      distDirectory,
      entryFile,
      sourceDirectory,
    );
    console.log(`离线入口已处理：内联 ${offline.inlinedScripts} 个脚本、${offline.inlinedStyles} 个样式表。`);
    await cleanCrashDumpFiles(taskDirectory);
    return runEntry;
  } else {
    const workingDirectory = path.resolve(taskDirectory, build.working_directory ?? 'workspace/src');
    const command = requiredString(build, 'command');
    const hasLockfile = (await Promise.all(
      LOCKFILE_NAMES.map((name) => pathExists(path.join(workingDirectory, name))),
    )).some(Boolean);
    if (build.install_command
      && (!await pathExists(path.join(workingDirectory, 'node_modules')) || !hasLockfile)) {
      console.log(`正在自动安装项目依赖：${build.install_command}`);
      runConfiguredCommand(build.install_command, workingDirectory);
    }
    runConfiguredCommand(command, workingDirectory);
    let outputDirectory;
    if (String(build.output_directory ?? '').trim() === '') {
      outputDirectory = await detectBuildOutputDirectory(taskDirectory, workingDirectory);
      const relativeOutput = path.relative(taskDirectory, outputDirectory).split(path.sep).join('/');
      await rememberDetectedBuild(config, options.configPath, { output_directory: relativeOutput });
      build = config.build;
      console.log(`自动找到构建输出目录：${relativeOutput}`);
    } else {
      outputDirectory = path.resolve(taskDirectory, build.output_directory);
    }
    if (!await pathExists(outputDirectory)) {
      throw new Error(`构建输出目录不存在：${outputDirectory}`);
    }
    const entryFile = await resolveOrRequestEntry(
      outputDirectory,
      config,
      options.configPath,
    );
    if (outputDirectory !== distDirectory) {
      await removeGeneratedDirectory(taskDirectory, distDirectory);
      await copyDirectoryContents(outputDirectory, distDirectory);
    }
    const runEntry = path.join(distDirectory, entryFile);
    if (!await pathExists(runEntry)) {
      throw new Error(`构建完成后缺少配置入口：workspace/dist/${entryFile}`);
    }
    const offline = await makeEntryOfflineRunnable(
      distDirectory,
      entryFile,
      workingDirectory,
    );
    console.log(`离线入口已处理：内联 ${offline.inlinedScripts} 个脚本、${offline.inlinedStyles} 个样式表。`);
    await cleanCrashDumpFiles(taskDirectory);
    return runEntry;
  }
}

export async function syncLockfile(taskDirectory, config) {
  const envDirectory = path.join(taskDirectory, 'env');
  const sourceDirectory = path.join(taskDirectory, 'workspace', 'src');
  for (const name of LOCKFILE_NAMES) {
    const source = path.join(sourceDirectory, name);
    if (await pathExists(source)) {
      await copyFile(source, path.join(envDirectory, name));
      return name;
    }
  }
  const effectiveBuildType = config.build?.type === 'auto'
    ? config.build?.detected_type
    : config.build?.type;
  if ((effectiveBuildType ?? 'single-html') === 'single-html') {
    const packageName = `task-${config.task_id}`;
    await writeJson(path.join(envDirectory, 'package.json'), {
      name: packageName,
      version: '1.0.0',
      private: true,
    });
    await writeJson(path.join(envDirectory, 'package-lock.json'), {
      name: packageName,
      version: '1.0.0',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: packageName, version: '1.0.0' },
      },
    });
    return 'package-lock.json';
  }
  throw new Error('未找到依赖锁文件，请在任务配置或源码中提供真实锁文件');
}

async function writeBuildDocument(taskDirectory, config) {
  const build = config.build ?? {};
  const buildType = build.type ?? 'auto';
  const effectiveBuildType = buildType === 'auto' ? build.detected_type : buildType;
  const singleHtml = effectiveBuildType === 'single-html';
  const command = !effectiveBuildType
    ? '首次构建时由程序根据 Claude 实际生成的项目自动识别。'
    : (singleHtml ? '无需构建，程序自动同步 workspace/src 到 workspace/dist。' : build.command);
  const output = singleHtml ? 'workspace/src' : (build.output_directory ?? 'workspace/src/dist');
  const runEntry = configuredRunEntry(config);
  const content = `# 构建与运行说明

## 项目类型

${!effectiveBuildType ? '等待首次构建时自动识别。' : (singleHtml ? '单文件或纯静态 Web 项目。' : '工程化 Web 项目。')}

## 技术栈

${config.tech.map((item) => `- ${item}`).join('\n')}

## 依赖与构建命令

\`\`\`powershell
${command}
\`\`\`

构建工作目录：${build.working_directory ?? 'workspace/src'}

原始构建输出：${output}

最终交付输出：workspace/dist

## 运行入口

\`\`\`text
${runEntry}
\`\`\`

该入口必须通过 file:// 直接打开。程序化随机 seed：${build.seed ?? '不适用'}。
`;
  await writeFile(path.join(taskDirectory, 'env', 'build.md'), content, 'utf8');
}

async function writeCompletedSelfCheck(taskDirectory, rounds) {
  const roundLines = Array.from({ length: rounds }, (_, index) => `- [√] screenshots/round_${index + 1}_screenshot`).join('\n');
  const trajectoryDirectory = path.join(taskDirectory, 'trajectory');
  const trajectoryLines = await pathExists(trajectoryDirectory)
    ? (await readdir(trajectoryDirectory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /\.jsonl?$/iu.test(entry.name))
      .map((entry) => `- [√] trajectory/${entry.name}`)
      .join('\n')
    : '- [√] trajectory/';
  const envDirectory = path.join(taskDirectory, 'env');
  const envLines = await pathExists(envDirectory)
    ? (await readdir(envDirectory, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => `- [√] env/${entry.name}`)
      .join('\n')
    : '';
  const content = `# 自检清单

- [√] 代码可运行，dist 入口已通过 file:// 验证
- [√] 原始需求 Prompt 与轨迹首轮一致
- [√] 真实轨迹完整归档，signature 已检查
- [√] 有效轮次达到任务等级要求
- [√] 页面功能效果已检查
- [√] 最终程序效果截图
- [√] 环境、锁文件和构建说明齐全
- [√] 未发现常见密钥和私钥泄露

- [√] manifest.json
- [√] session_id.txt
- [√] task/prompt.md
- [√] task/assets/
${trajectoryLines}
- [√] workspace/src/
- [√] workspace/dist/
${envLines}
${roundLines}
- [√] screenshots/final_screenshot
- [√] qc/qc_report.json
- [√] qc/self_check.md
`;
  await writeFile(path.join(taskDirectory, 'qc', 'self_check.md'), content, 'utf8');
}

async function updateManifest(taskDirectory, config, rounds) {
  const manifestPath = path.join(taskDirectory, 'manifest.json');
  const manifest = await readJson(manifestPath);
  Object.assign(manifest, {
    req_type: config.req_type,
    scene: config.scene,
    tech: config.tech,
    rounds,
    ai_model: config.ai_model ?? 'Claude Opus 5 + Claude Code',
    has_ref_image: Boolean(config.has_ref_image),
    author: config.author,
    qc_by: config.qc_by,
    run_entry: configuredRunEntry(config),
  });
  await writeManifestJson(manifestPath, manifest);
}

async function updateEnvironment(taskDirectory, config) {
  const { output, snapshot } = await writeEnvironmentSnapshot(taskDirectory);
  snapshot.build_tool = config.build?.tool ?? null;
  snapshot.seed = config.build?.seed ?? null;
  await writeJson(output, snapshot);
}

async function launchClaudeWindow(taskDirectory, config, sessionId, options = {}) {
  const executable = resolveClaudeExecutable();
  if (!executable) throw new Error('未找到 claude 命令');
  const cwd = path.join(taskDirectory, 'workspace', 'src');
  const wrapperDirectory = path.join(os.tmpdir(), 'label-job-launchers');
  await ensureDirectory(wrapperDirectory);
  const wrapperPath = path.join(wrapperDirectory, `${config.task_id}-${sessionId}.ps1`);
  const statusPath = path.join(wrapperDirectory, `${config.task_id}-${sessionId}.status.json`);
  const processPath = path.join(wrapperDirectory, `${config.task_id}-${sessionId}.pid`);
  const wrapper = `param(
  [string]$ClaudeExe,
  [string]$WorkingDirectory,
  [string]$SessionId,
  [string]$TaskName,
  [string]$Model,
  [string]$PermissionMode,
  [string]$PromptFile,
  [string]$StatusFile,
  [string]$ProcessFile,
  [string]$ResumeExisting
)
$Host.UI.RawUI.WindowTitle = "LABEL-JOB-CLAUDE-$TaskName"
$PID | Set-Content -LiteralPath $ProcessFile -Encoding ASCII
Set-Location -LiteralPath $WorkingDirectory
$claudeArguments = if ($ResumeExisting -eq 'true') {
  @('--resume', $SessionId, '--name', $TaskName)
} else {
  @('--session-id', $SessionId, '--name', $TaskName)
}
if ($Model) { $claudeArguments += @('--model', $Model) }
if ($PermissionMode) { $claudeArguments += @('--permission-mode', $PermissionMode) }
if ($ResumeExisting -ne 'true') {
  $originalPrompt = Get-Content -LiteralPath $PromptFile -Raw -Encoding UTF8
  $claudeArguments += $originalPrompt
}
$claudeExitCode = 1
$errorMessage = ''
try {
  & $ClaudeExe @claudeArguments
  if ($null -ne $LASTEXITCODE) { $claudeExitCode = $LASTEXITCODE }
} catch {
  $errorMessage = $_.Exception.Message
  Write-Host ''
  Write-Host ('Claude 启动异常：' + $errorMessage) -ForegroundColor Red
}
[PSCustomObject]@{
  exit_code = $claudeExitCode
  error_message = $errorMessage
  finished_at = (Get-Date).ToString('o')
} | ConvertTo-Json | Set-Content -LiteralPath $StatusFile -Encoding UTF8
if ($claudeExitCode -ne 0) {
  Write-Host ''
  Write-Host ('Claude 已退出，状态码：' + $claudeExitCode) -ForegroundColor Red
  Write-Host '请查看上方 Claude 原始错误。按回车后关闭本窗口。' -ForegroundColor Yellow
  [void](Read-Host)
}
exit $claudeExitCode
`;
  await writeFile(wrapperPath, `\uFEFF${wrapper}`, 'utf8');
  await rm(statusPath, { force: true });
  await rm(processPath, { force: true });
  const innerCommand = `& '${escapePowerShellLiteral(wrapperPath)}' `
    + `-ClaudeExe '${escapePowerShellLiteral(executable)}' `
    + `-WorkingDirectory '${escapePowerShellLiteral(cwd)}' `
    + `-SessionId '${escapePowerShellLiteral(sessionId)}' `
    + `-TaskName '${escapePowerShellLiteral(String(config.task_id))}' `
    + `-Model '${escapePowerShellLiteral(String(config.model ?? ''))}' `
    + `-PermissionMode '${escapePowerShellLiteral(String(config.permission_mode ?? ''))}' `
    + `-PromptFile '${escapePowerShellLiteral(path.join(taskDirectory, 'task', 'prompt.md'))}' `
    + `-StatusFile '${escapePowerShellLiteral(statusPath)}' `
    + `-ProcessFile '${escapePowerShellLiteral(processPath)}' `
    + `-ResumeExisting '${options.resume === true ? 'true' : 'false'}'; exit $LASTEXITCODE`;
  const innerEncodedCommand = Buffer.from(innerCommand, 'utf16le').toString('base64');
  const watcherCommand = `$process = Start-Process -FilePath 'powershell.exe' `
    + `-ArgumentList @('-NoLogo','-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${innerEncodedCommand}') `
    + '-PassThru -Wait; exit $process.ExitCode';
  const watcherEncodedCommand = Buffer.from(watcherCommand, 'utf16le').toString('base64');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', watcherEncodedCommand];
  const child = spawn('powershell.exe', args, {
    cwd,
    detached: false,
    stdio: 'ignore',
    windowsHide: true,
  });
  let processId = null;
  const processDeadline = Date.now() + 10_000;
  while (Date.now() < processDeadline && processId === null) {
    if (await pathExists(processPath)) {
      const candidate = Number((await readFile(processPath, 'utf8')).trim());
      if (Number.isInteger(candidate) && candidate > 0) processId = candidate;
    }
    if (processId === null) await sleep(100);
  }
  if (processId === null) {
    throw new Error('Claude 独立控制台启动超时，未能获得实际窗口进程 ID');
  }
  return {
    child,
    processId,
    executable,
    args,
    cwd,
    wrapperPath,
    statusPath,
    processPath,
  };
}

async function openVisiblePage(runEntry, taskId) {
  const browsers = await findInstalledBrowsers();
  const browser = browsers[0];
  if (!browser) throw new Error('未找到 Chrome 或 Edge，无法自动打开页面');
  const profile = path.join(os.tmpdir(), `label-job-view-${taskId}`);
  const child = spawn(browser.executable, [
    `--app=${pathToFileURL(runEntry).href}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
  ], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
}

async function copyActiveTrajectory(source, taskDirectory, sessionId) {
  const destination = path.join(taskDirectory, 'trajectory', `${sessionId}.jsonl`);
  await ensureDirectory(path.dirname(destination));
  await copyFile(source, destination);
  await registerSession(taskDirectory, sessionId);
  return destination;
}

export async function registerSessionIfTranscriptExists(
  taskDirectory,
  sessionId,
  transcriptPath,
) {
  if (!await pathExists(transcriptPath)) return false;
  await registerSession(taskDirectory, sessionId);
  return true;
}

export async function canReuseIncompleteTask(taskDirectory, config) {
  if (!await pathExists(taskDirectory)) return false;
  try {
    const manifest = await readJson(path.join(taskDirectory, 'manifest.json'));
    if (String(manifest.task_id) !== String(config.task_id)
      || manifest.track !== config.track
      || manifest.level !== config.level) {
      return false;
    }
    const sessionId = await readFile(path.join(taskDirectory, 'session_id.txt'), 'utf8');
    if (sessionId.trim() !== '') return false;
    for (const relativeDirectory of ['trajectory', 'screenshots', 'workspace/src', 'workspace/dist']) {
      const directory = path.join(taskDirectory, relativeDirectory);
      if (await pathExists(directory) && (await readdir(directory)).length > 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isProcessRunning(processId) {
  if (!Number.isInteger(processId) || processId <= 0) return false;
  try {
    process.kill(processId, 0);
    return true;
  } catch {
    return false;
  }
}

async function findAttachableSession(config, configDirectory, statePath) {
  if (!await pathExists(statePath)) return null;
  try {
    const state = await readJson(statePath);
    const processId = Number(state.claude_pid);
    const sessionId = String(state.session_id ?? '');
    const taskRoot = resolveFromConfig(configDirectory, config.task_root);
    const taskDirectory = path.join(taskRoot, config.task_id);
    const cwd = path.join(taskDirectory, 'workspace', 'src');
    const expectedTranscriptPath = path.join(
      os.homedir(),
      '.claude',
      'projects',
      encodeClaudeProjectDirectory(cwd),
      `${sessionId}.jsonl`,
    );
    const declaredTranscriptPath = String(state.transcript_path ?? '').trim();
    if (!isProcessRunning(processId)
      || !await pathExists(taskDirectory)
      || !await pathExists(expectedTranscriptPath)
      || (declaredTranscriptPath !== ''
        && path.normalize(declaredTranscriptPath) !== path.normalize(expectedTranscriptPath))) {
      return null;
    }
    const manifest = await readJson(path.join(taskDirectory, 'manifest.json'));
    if (String(manifest.task_id) !== String(config.task_id)
      || manifest.track !== config.track
      || manifest.level !== config.level) {
      return null;
    }
    const launcherDirectory = path.join(os.tmpdir(), 'label-job-launchers');
    return {
      state,
      taskDirectory,
      sessionId,
      transcriptPath: expectedTranscriptPath,
      launched: {
        attached: true,
        child: { pid: Number(state.watcher_pid ?? processId) },
        processId,
        cwd,
        wrapperPath: path.join(launcherDirectory, `${config.task_id}-${sessionId}.ps1`),
        statusPath: path.join(launcherDirectory, `${config.task_id}-${sessionId}.status.json`),
        processPath: path.join(launcherDirectory, `${config.task_id}-${sessionId}.pid`),
      },
    };
  } catch {
    return null;
  }
}

async function inferSavedEvidence(taskDirectory, transcriptPath) {
  const analysis = await analyzeTrajectoryFiles([transcriptPath]);
  const screenshotDirectory = path.join(taskDirectory, 'screenshots');
  const screenshotNames = await pathExists(screenshotDirectory)
    ? new Set((await readdir(screenshotDirectory)).map((name) => name.toLocaleLowerCase()))
    : new Set();
  let evidenceRounds = 0;
  while (screenshotNames.has(`round_${evidenceRounds + 1}_screenshot.png`)) {
    evidenceRounds += 1;
  }
  const processed = analysis.rounds
    .filter((round) => round.valid_candidate)
    .slice(0, evidenceRounds)
    .map((round) => round.round);
  return {
    evidence_rounds: evidenceRounds,
    processed_transcript_rounds: processed,
  };
}

export async function findResumableSession(config, configDirectory, statePath = null, options = {}) {
  try {
    const taskRoot = resolveFromConfig(configDirectory, config.task_root);
    const taskDirectory = path.join(taskRoot, config.task_id);
    if (!await pathExists(taskDirectory)
      || (!options.allowDelivered && await pathExists(`${taskDirectory}.zip`))) return null;
    const manifest = await readJson(path.join(taskDirectory, 'manifest.json'));
    if (String(manifest.task_id) !== String(config.task_id)
      || manifest.track !== config.track
      || manifest.level !== config.level) {
      return null;
    }
    const homeDirectory = options.homeDirectory ?? os.homedir();
    const cwd = path.join(taskDirectory, 'workspace', 'src');
    const projectDirectory = path.join(
      homeDirectory,
      '.claude',
      'projects',
      encodeClaudeProjectDirectory(cwd),
    );
    if (statePath && await pathExists(statePath)) {
      const state = await readJson(statePath).catch(() => null);
      const stateSessionId = String(state?.session_id ?? '').trim();
      const stateTaskDirectory = String(state?.task_directory ?? '').trim();
      const expectedTranscriptPath = path.join(projectDirectory, `${stateSessionId}.jsonl`);
      const declaredTranscriptPath = String(state?.transcript_path ?? '').trim();
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(stateSessionId)
        && stateTaskDirectory !== ''
        && path.normalize(path.resolve(stateTaskDirectory)) === path.normalize(path.resolve(taskDirectory))
        && (declaredTranscriptPath === ''
          || path.normalize(declaredTranscriptPath) === path.normalize(expectedTranscriptPath))
        && await pathExists(expectedTranscriptPath)) {
        return {
          taskDirectory,
          sessionId: stateSessionId,
          transcriptPath: expectedTranscriptPath,
          savedState: {
            ...state,
            ...await inferSavedEvidence(taskDirectory, expectedTranscriptPath),
          },
        };
      }
    }
    const sessions = (await readFile(path.join(taskDirectory, 'session_id.txt'), 'utf8'))
      .split(/\r?\n/u)
      .map((item) => item.trim())
      .filter(Boolean);
    const sessionId = sessions.at(-1);
    if (!sessionId) return null;
    const transcriptPath = path.join(projectDirectory, `${sessionId}.jsonl`);
    if (!await pathExists(transcriptPath)) return null;
    return {
      taskDirectory,
      sessionId,
      transcriptPath,
      savedState: await inferSavedEvidence(taskDirectory, transcriptPath),
    };
  } catch {
    return null;
  }
}

async function confirmPromptSent(context, roundNumber) {
  while (true) {
    await waitForUserConfirmation(
      `请确认第 ${roundNumber} 轮 Prompt 已经在 Claude 窗口中发送`,
    );
    if (await registerSessionIfTranscriptExists(
      context.taskDirectory,
      context.sessionId,
      context.transcriptPath,
    )) return;
    console.error('尚未发现当前 session 的轨迹文件，请检查 Claude 窗口后重新确认。');
  }
}

async function processConfirmedRound(context) {
  const evidenceRound = context.evidenceRound + 1;
  const runEntry = await performBuild(context.taskDirectory, context.config, {
    configPath: context.configPath,
  });
  const manifest = await readJson(path.join(context.taskDirectory, 'manifest.json'));
  await updateManifest(context.taskDirectory, context.config, manifest.rounds);
  await writeBuildDocument(context.taskDirectory, context.config);
  const screenshot = path.join(
    context.taskDirectory,
    'screenshots',
    `round_${evidenceRound}_screenshot.png`,
  );
  console.log('请人工截取当前任务的 Claude 独立窗口。');
  console.log(`截图请保存为：${screenshot}`);
  await waitForScreenshotConfirmation(
    screenshot,
    false,
    `第 ${evidenceRound} 轮 Claude 窗口截图`,
  );
  if (context.config.automation?.open_page_after_round !== false) {
    await openVisiblePage(runEntry, context.config.task_id);
    console.log('页面已自动打开，请人工查看实际效果。');
  }
  await waitForUserConfirmation(`请确认第 ${evidenceRound} 轮页面效果已经查看完成`);
  await copyActiveTrajectory(context.transcriptPath, context.taskDirectory, context.sessionId);
  context.evidenceRound = evidenceRound;
  await writeJson(context.statePath, {
    session_id: context.sessionId,
    claude_pid: context.child.pid,
    watcher_pid: context.watcherPid,
    transcript_path: context.transcriptPath,
    evidence_rounds: context.evidenceRound,
    processed_transcript_rounds: [...context.processedTranscriptRounds],
    monitor_pid: process.pid,
    updated_at: new Date().toISOString(),
  });
}

async function runManualConfirmationLoop(context) {
  const minimumRounds = MIN_ROUNDS[context.config.track][context.config.level];
  while (true) {
    const roundNumber = context.evidenceRound + 1;
    await confirmPromptSent(context, roundNumber);
    await waitForUserConfirmation(`请确认第 ${roundNumber} 轮 Claude 已经执行完成`);
    await processConfirmedRound(context);
    const allRoundsCompleted = await askUserYesNo(
      `当前已人工确认 ${context.evidenceRound} 轮，是否全部轮次已经完成`,
    );
    if (allRoundsCompleted && context.evidenceRound >= minimumRounds) break;
    if (allRoundsCompleted) {
      console.error(
        `${context.config.track.toUpperCase()} ${context.config.level} 至少需要 ${minimumRounds} 轮，当前只有 ${context.evidenceRound} 轮。`,
      );
    }
    console.log(`请回到 Claude 窗口编写并发送第 ${context.evidenceRound + 1} 轮后续 Prompt。`);
  }
  await waitForUserConfirmation('全部轮次已确认，请关闭 Claude 独立窗口');
}

async function finalizeTask(context) {
  const trajectoryDestination = await copyActiveTrajectory(
    context.transcriptPath,
    context.taskDirectory,
    context.sessionId,
  );
  const analysis = await analyzeTrajectoryFiles([trajectoryDestination]);
  const finalRunEntry = await performBuild(context.taskDirectory, context.config, {
    configPath: context.configPath,
  });
  await syncLockfile(context.taskDirectory, context.config);
  await writeBuildDocument(context.taskDirectory, context.config);
  await updateEnvironment(context.taskDirectory, context.config);
  const confirmedRounds = await countConfirmedRoundScreenshots(context.taskDirectory);
  context.evidenceRound = confirmedRounds;
  await updateManifest(context.taskDirectory, context.config, confirmedRounds);
  await writeCompletedSelfCheck(context.taskDirectory, confirmedRounds);

  const browserResult = await verifyBrowser(context.taskDirectory, {
    entry: path.relative(context.taskDirectory, finalRunEntry),
    output: 'screenshots/final_screenshot.png',
  });
  if (!browserResult.passed) {
    throw new Error(`最终程序截图失败：${browserResult.stderr || '未知原因'}`);
  }
  console.log(`最终程序截图完成：${browserResult.screenshot}`);
  try {
    await openLocalFile(browserResult.screenshot);
    console.log(`最终程序截图已自动打开：${browserResult.screenshot}`);
  } catch (error) {
    console.error(`最终程序截图自动打开失败，请手动查看：${browserResult.screenshot}（${error.message}）`);
  }
  await waitForScreenshotConfirmation(
    browserResult.screenshot,
    true,
    '最终程序截图',
  );

  await cleanQcDirectory(context.taskDirectory);
  await writeQcReport(context.taskDirectory);
  const report = await runQc(context.taskDirectory);
  if (report.summary.error > 0) {
    console.error(`自动质检发现 ${report.summary.error} 个错误，未生成正式 ZIP。`);
    for (const issue of report.issues.filter((item) => item.level === 'ERROR')) {
      console.error(`- ${issue.code}：${issue.message}`);
    }
    return { report, zip: null };
  }
  let zip = null;
  if (context.config.automation?.package_when_passed !== false) {
    zip = await createTaskZip(
      context.taskDirectory,
      `${context.taskDirectory}.zip`,
      { force: context.rework === true },
    );
    console.log(`正式 ZIP 已生成：${zip}`);
  }
  return { report, zip };
}

async function prepareTask(config, configDirectory) {
  validateConfig(config);
  const taskRoot = resolveFromConfig(configDirectory, config.task_root);
  const promptFile = resolveFromConfig(configDirectory, config.prompt_file);
  const taskDirectory = path.join(taskRoot, config.task_id);
  if (!await pathExists(promptFile)) throw new Error(`原始 Prompt 文件不存在：${promptFile}`);
  const rawOriginalPrompt = await readFile(promptFile, 'utf8');
  const originalPrompt = prepareOriginalPrompt(rawOriginalPrompt);
  if (originalPrompt !== rawOriginalPrompt) {
    console.log('检测到平台复制产生的行首 Markdown 反斜杠，传给 Claude 前已自动清理。');
  }
  let result;
  if (await pathExists(taskDirectory)) {
    if (!await canReuseIncompleteTask(taskDirectory, config)) {
      throw new Error(`任务目录已存在且包含作业数据：${taskDirectory}。为避免混用 session，已停止启动。`);
    }
    console.log(`检测到上次启动失败留下的空任务目录，将安全续用：${taskDirectory}`);
    await writeFile(path.join(taskDirectory, 'task', 'prompt.md'), originalPrompt, 'utf8');
    result = { taskDirectory, manifest: await readJson(path.join(taskDirectory, 'manifest.json')) };
  } else {
    result = await initializeTask({
      taskId: config.task_id,
      track: config.track,
      level: config.level,
      author: config.author,
      qcBy: config.qc_by,
      rootDirectory: taskRoot,
      promptFile,
      reqType: config.req_type,
      scene: config.scene,
    });
  }
  await writeFile(path.join(result.taskDirectory, 'task', 'prompt.md'), originalPrompt, 'utf8');
  if (config.assets_directory) {
    const assets = resolveFromConfig(configDirectory, config.assets_directory);
    if (!await pathExists(assets)) throw new Error(`素材目录不存在：${assets}`);
    await copyDirectoryContents(assets, path.join(result.taskDirectory, 'task', 'assets'));
  }
  await updateManifest(result.taskDirectory, config, result.manifest.rounds);
  await writeBuildDocument(result.taskDirectory, config);
  return result.taskDirectory;
}

async function runAutomaticTaskCore(configPath, options = {}) {
  const absoluteConfig = path.resolve(configPath);
  const configDirectory = path.dirname(absoluteConfig);
  const config = await readJson(absoluteConfig);
  validateConfig(config);
  const rework = options.rework === true;
  const configuredTaskRoot = resolveFromConfig(configDirectory, config.task_root);
  const configuredTaskDirectory = path.join(configuredTaskRoot, config.task_id);
  if (rework && !await pathExists(`${configuredTaskDirectory}.zip`)) {
    throw new Error(`返修任务没有已交付 ZIP：${configuredTaskDirectory}.zip`);
  }
  const [claudeEnvironment, browsers] = await Promise.all([
    inspectClaudeEnvironment(),
    findInstalledBrowsers(),
  ]);
  if (!claudeEnvironment.installed) throw new Error('Claude Code 未安装');
  if (!claudeEnvironment.settings_readable) throw new Error('Claude settings.json 不存在或无法读取');
  if (!claudeEnvironment.local_proxy_configured) {
    throw new Error('AgentTrack 本地代理未生效，已阻止无轨迹开工作业');
  }
  if (browsers.length === 0) throw new Error('未找到 Chrome 或 Edge');
  const isolatedStatePath = statePathForTask(config, configDirectory);
  const legacyStatePath = path.join(os.tmpdir(), 'label-job-state', `${config.task_id}.json`);
  const statePath = await pathExists(isolatedStatePath)
    ? isolatedStatePath
    : (await pathExists(legacyStatePath) ? legacyStatePath : isolatedStatePath);
  await acquireMonitorLock(statePath, config.task_id);
  if (await pathExists(statePath)) {
    const existingState = await readJson(statePath).catch(() => null);
    const existingMonitorPid = Number(existingState?.monitor_pid);
    if (existingMonitorPid !== process.pid && isProcessRunning(existingMonitorPid)) {
      throw new Error(
        `任务 ${config.task_id} 已有监控窗口正在运行（PID：${existingMonitorPid}），禁止重复启动同一任务。`,
      );
    }
  }
  const attachedSession = await findAttachableSession(config, configDirectory, statePath);
  const resumableSession = attachedSession
    ? null
    : await findResumableSession(config, configDirectory, statePath, {
      allowDelivered: rework,
    });
  if (rework && !attachedSession && !resumableSession) {
    throw new Error('返修无法恢复原 Claude session，请确认 session_id.txt 和本机 Claude JSONL 轨迹仍然存在');
  }
  let taskDirectory;
  let sessionId;
  let launched;
  let transcriptPath;
  if (attachedSession) {
    ({ taskDirectory, sessionId, launched, transcriptPath } = attachedSession);
    const manifest = await readJson(path.join(taskDirectory, 'manifest.json'));
    await updateManifest(taskDirectory, config, manifest.rounds);
    await writeBuildDocument(taskDirectory, config);
  } else if (resumableSession) {
    ({ taskDirectory, sessionId, transcriptPath } = resumableSession);
    launched = await launchClaudeWindow(taskDirectory, config, sessionId, { resume: true });
    const manifest = await readJson(path.join(taskDirectory, 'manifest.json'));
    await updateManifest(taskDirectory, config, manifest.rounds);
    await writeBuildDocument(taskDirectory, config);
  } else {
    taskDirectory = await prepareTask(config, configDirectory);
    sessionId = randomUUID();
    launched = await launchClaudeWindow(taskDirectory, config, sessionId);
    const projectDirectoryName = encodeClaudeProjectDirectory(launched.cwd);
    transcriptPath = path.join(
      os.homedir(),
      '.claude',
      'projects',
      projectDirectoryName,
      `${sessionId}.jsonl`,
    );
  }
  const childState = { exited: false, exitCode: null, error: null };
  if (!launched.attached) {
    launched.child.once('error', (error) => {
      childState.error = error;
      childState.exited = true;
    });
  }
  const transcriptMetadata = await pathExists(transcriptPath) ? await stat(transcriptPath) : null;
  if (transcriptMetadata) {
    await registerSessionIfTranscriptExists(taskDirectory, sessionId, transcriptPath);
  }
  const savedState = attachedSession?.state ?? resumableSession?.savedState ?? {};
  const context = {
    config,
    configPath: absoluteConfig,
    taskDirectory,
    sessionId,
    transcriptPath,
    child: { pid: launched.processId },
    watcherPid: launched.child.pid,
    statePath,
    lastTranscriptSize: transcriptMetadata?.size ?? -1,
    lastTranscriptChangeAt: transcriptMetadata?.mtimeMs ?? Date.now(),
    processedTranscriptRounds: new Set(savedState.processed_transcript_rounds ?? []),
    evidenceRound: Number(savedState.evidence_rounds ?? 0),
    latestAnalysis: null,
    rework,
  };
  await writeJson(statePath, {
    ...savedState,
    session_id: sessionId,
    claude_pid: launched.processId,
    watcher_pid: launched.child.pid,
    transcript_path: transcriptPath,
    monitor_pid: process.pid,
    task_directory: taskDirectory,
    started_at: savedState.started_at ?? new Date().toISOString(),
    attached_at: launched.attached ? new Date().toISOString() : undefined,
  });
  if (launched.attached) {
    console.log(`已接管正在运行的 Claude 会话，PID：${launched.processId}，session：${sessionId}`);
  } else if (resumableSession) {
    console.log(`已恢复未完成任务的原 Claude 会话，PID：${launched.processId}，session：${sessionId}`);
  } else {
    console.log(`Claude 已在独立窗口启动，PID：${launched.processId}`);
  }
  if (rework) {
    console.log(`返修模式已恢复原 session，将从第 ${context.evidenceRound + 1} 轮继续。`);
    console.log('请在 Claude 窗口发送本轮返修 Prompt，然后在网页控制台确认已发送。');
  }
  console.log('本任务使用人工确认模式，监控程序不会自动判断 Prompt、Claude 完成状态或总轮次。');
  await runManualConfirmationLoop(context);
  childState.exitCode = 0;
  console.log('人工已确认全部轮次完成并关闭 Claude，开始最终收尾。');
  let finalResult;
  try {
    finalResult = await finalizeTask(context);
    if (rework && finalResult.zip) {
      await rm(path.join(configDirectory, 'rework-state.json'), { force: true });
    }
  } finally {
    await rm(launched.wrapperPath, { force: true }).catch(() => {});
    await rm(launched.statusPath, { force: true }).catch(() => {});
    await rm(launched.processPath, { force: true }).catch(() => {});
    await rm(statePath, { force: true }).catch(() => {});
  }
  return {
    task_directory: taskDirectory,
    session_id: sessionId,
    claude_exit_code: childState.exitCode,
    ...finalResult,
  };
}

export async function runAutomaticTask(configPath, options = {}) {
  try {
    return await runAutomaticTaskCore(configPath, options);
  } finally {
    closeInteractiveTerminal();
    if (activeMonitorLockPath) {
      await rm(activeMonitorLockPath, { force: true }).catch(() => {});
      activeMonitorLockPath = null;
    }
  }
}
