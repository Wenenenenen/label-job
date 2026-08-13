import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  LOCKFILE_NAMES,
  MIN_ROUNDS,
  REQUIRED_DIRECTORIES,
  REQUIRED_FILES,
  SECRET_PATTERNS,
} from './constants.js';
import { analyzeTaskTrajectory } from './trajectory.js';
import { countConfirmedRoundScreenshots } from './rounds.js';
import {
  ensureDirectory,
  makeIssue,
  normalizeText,
  pathExists,
  readJson,
  sha256File,
  summarizeIssues,
  toPosixPath,
  writeJson,
} from './utils.js';

async function listFilesRecursive(rootDirectory) {
  const files = [];
  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(target);
      } else if (entry.isFile()) {
        files.push(target);
      }
    }
  }
  await visit(rootDirectory);
  return files;
}

async function pngDimensions(file) {
  const handle = await import('node:fs/promises').then((module) => module.open(file, 'r'));
  try {
    const buffer = Buffer.alloc(24);
    const { bytesRead } = await handle.read(buffer, 0, 24, 0);
    if (bytesRead < 24 || buffer.toString('ascii', 1, 4) !== 'PNG') return null;
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  } finally {
    await handle.close();
  }
}

async function addManifestIssues(manifest, taskDirectory, confirmedRounds, issues) {
  const requiredFields = [
    'task_id', 'track', 'req_type', 'scene', 'level', 'tech', 'rounds',
    'ai_model', 'has_ref_image', 'run_entry', 'repro_cmd', 'author',
    'qc_by', 'created_at',
  ];
  for (const field of requiredFields) {
    if (!Object.hasOwn(manifest, field)) {
      issues.push(makeIssue('ERROR', 'MANIFEST_FIELD_MISSING', `manifest 缺少字段：${field}`));
    }
  }
  if (String(manifest.task_id ?? '') !== path.basename(taskDirectory)) {
    issues.push(makeIssue(
      'ERROR',
      'TASK_ID_DIRECTORY_MISMATCH',
      `manifest.task_id=${manifest.task_id ?? ''} 与目录名 ${path.basename(taskDirectory)} 不一致`,
    ));
  }
  if (!Object.hasOwn(MIN_ROUNDS, manifest.track)) {
    issues.push(makeIssue('ERROR', 'TRACK_INVALID', 'manifest.track 只能是 2d 或 3d'));
  } else if (!Object.hasOwn(MIN_ROUNDS[manifest.track], manifest.level)) {
    issues.push(makeIssue('ERROR', 'LEVEL_INVALID', 'manifest.level 只能是 L1、L2 或 L3'));
  } else if (confirmedRounds < MIN_ROUNDS[manifest.track][manifest.level]) {
    issues.push(makeIssue(
      'ERROR',
      'ROUNDS_BELOW_MINIMUM',
      `${manifest.track.toUpperCase()} ${manifest.level} 至少需要 ${MIN_ROUNDS[manifest.track][manifest.level]} 轮，当前连续标准截图为 ${confirmedRounds} 轮`,
    ));
  }
  if (!Number.isInteger(manifest.rounds)) {
    issues.push(makeIssue('ERROR', 'ROUNDS_INVALID', 'manifest.rounds 必须是整数'));
  } else if (manifest.rounds !== confirmedRounds) {
    issues.push(makeIssue(
      'WARNING',
      'ROUND_COUNT_SYNC_REQUIRED',
      `manifest.rounds=${manifest.rounds}，连续标准轮次截图=${confirmedRounds}，应同步 manifest`,
    ));
  }
  if (!Array.isArray(manifest.tech) || manifest.tech.length === 0) {
    issues.push(makeIssue('ERROR', 'TECH_EMPTY', 'manifest.tech 必须填写实际技术栈'));
  }
  for (const field of ['req_type', 'scene', 'author', 'qc_by']) {
    if (normalizeText(manifest[field]) === '') {
      issues.push(makeIssue('ERROR', 'MANIFEST_VALUE_EMPTY', `manifest.${field} 不能为空`));
    }
  }
  const runEntry = String(manifest.run_entry ?? '').replaceAll('\\', '/');
  const runEntrySegments = runEntry.split('/');
  if (!runEntry.startsWith('workspace/dist/')
    || path.posix.extname(runEntry).toLocaleLowerCase() !== '.html'
    || runEntrySegments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    issues.push(makeIssue('ERROR', 'RUN_ENTRY_INVALID', 'run_entry 必须是 workspace/dist 下的相对 HTML 路径'));
  } else if (!await pathExists(path.join(taskDirectory, runEntry))) {
    issues.push(makeIssue('ERROR', 'RUN_ENTRY_MISSING', `配置的运行入口不存在：${runEntry}`));
  }
  if (Number.isNaN(Date.parse(manifest.created_at))) {
    issues.push(makeIssue('ERROR', 'CREATED_AT_INVALID', 'created_at 不是有效的 ISO-8601 时间'));
  }
}

async function addEnvironmentIssues(taskDirectory, issues) {
  const target = path.join(taskDirectory, 'env', 'env_snapshot.json');
  if (!await pathExists(target)) return;
  try {
    const snapshot = await readJson(target);
    for (const field of ['node', 'package_manager', 'build_tool', 'browser', 'gpu', 'os', 'seed', 'timestamp']) {
      if (!Object.hasOwn(snapshot, field)) {
        issues.push(makeIssue('ERROR', 'ENV_FIELD_MISSING', `env_snapshot.json 缺少字段：${field}`));
      }
    }
    if (!Array.isArray(snapshot.browser) || snapshot.browser.length === 0) {
      issues.push(makeIssue('ERROR', 'BROWSER_SNAPSHOT_EMPTY', '环境快照没有记录浏览器版本'));
    }
    if (!snapshot.os || typeof snapshot.os !== 'object') {
      issues.push(makeIssue('ERROR', 'OS_SNAPSHOT_EMPTY', '环境快照没有记录操作系统'));
    }
  } catch (error) {
    issues.push(makeIssue('ERROR', 'ENV_JSON_INVALID', `env_snapshot.json 无法解析：${error.message}`));
  }
}

async function addScreenshotIssues(taskDirectory, rounds, issues) {
  const directory = path.join(taskDirectory, 'screenshots');
  if (!await pathExists(directory)) return;
  const entries = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.png$/iu.test(entry.name));
  const names = new Set(entries.map((entry) => entry.name.toLocaleLowerCase()));
  for (let round = 1; round <= rounds; round += 1) {
    if (!names.has(`round_${round}_screenshot.png`)) {
      issues.push(makeIssue('ERROR', 'ROUND_SCREENSHOT_MISSING', `缺少第 ${round} 轮标准截图`));
    }
  }
  if (!names.has('final_screenshot.png')) {
    issues.push(makeIssue('ERROR', 'FINAL_SCREENSHOT_MISSING', '缺少 final_screenshot.png'));
  }

  const ordered = [];
  for (let round = 1; round <= rounds; round += 1) {
    const entry = entries.find((item) => item.name.toLocaleLowerCase() === `round_${round}_screenshot.png`);
    if (!entry) continue;
    const target = path.join(directory, entry.name);
    const metadata = await stat(target);
    const dimensions = await pngDimensions(target);
    ordered.push({ round, mtimeMs: metadata.mtimeMs, dimensions });
    if (!dimensions || dimensions.width < 800 || dimensions.height < 600) {
      issues.push(makeIssue('WARNING', 'SCREENSHOT_SIZE_SMALL', `第 ${round} 轮截图尺寸低于建议的 800×600`));
    }
  }
  let reversed = 0;
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index].mtimeMs < ordered[index - 1].mtimeMs) reversed += 1;
  }
  if (reversed > 0) {
    issues.push(makeIssue(
      'WARNING',
      'SCREENSHOT_TIME_REVERSED',
      `发现 ${reversed} 处轮次截图修改时间倒序，需人工核对证据与轮次对应关系`,
    ));
  }
}

async function addAssetIssues(taskDirectory, manifest, issues) {
  const directory = path.join(taskDirectory, 'task', 'assets');
  if (!await pathExists(directory)) return;
  const entries = (await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isFile());
  if (manifest?.has_ref_image === true && entries.length === 0) {
    issues.push(makeIssue('ERROR', 'REFERENCE_ASSET_MISSING', 'manifest 声明有参考图，但 task/assets 为空'));
  }
  if (entries.length > 0) {
    const licenseNames = new Set(['readme.md', 'licenses.md', 'assets.json', '授权说明.md']);
    if (!entries.some((entry) => licenseNames.has(entry.name.toLocaleLowerCase()))) {
      issues.push(makeIssue('ERROR', 'ASSET_LICENSE_MISSING', 'task/assets 中存在素材，但缺少来源与授权说明'));
    }
  }
}

async function addLockfileIssues(taskDirectory, issues) {
  const envDirectory = path.join(taskDirectory, 'env');
  if (!await pathExists(envDirectory)) return;
  const names = new Set((await readdir(envDirectory)).map((name) => name.toLocaleLowerCase()));
  if (!LOCKFILE_NAMES.some((name) => names.has(name.toLocaleLowerCase()))) {
    issues.push(makeIssue(
      'ERROR',
      'LOCKFILE_MISSING',
      'env 目录缺少依赖锁文件；无依赖项目也建议提供最小 package-lock.json',
    ));
  }
}

async function addQcReportIssues(taskDirectory, issues) {
  const target = path.join(taskDirectory, 'qc', 'qc_report.json');
  if (!await pathExists(target)) return;
  try {
    const report = await readJson(target);
    if (!report || typeof report !== 'object' || Array.isArray(report)) {
      issues.push(makeIssue('ERROR', 'QC_REPORT_NOT_OBJECT', 'qc_report.json 顶层必须是对象'));
      return;
    }
    const expectedFields = ['task_id', 'result', 'qc_by', 'qc_at', 'summary', 'issues'];
    const actualFields = Object.keys(report);
    for (const field of expectedFields) {
      if (!Object.hasOwn(report, field)) {
        issues.push(makeIssue('ERROR', 'QC_REPORT_FIELD_MISSING', `qc_report.json 缺少字段：${field}`));
      }
    }
    if (actualFields.some((field) => !expectedFields.includes(field))) {
      issues.push(makeIssue('ERROR', 'QC_REPORT_FIELD_EXTRA', 'qc_report.json 包含示例格式以外的字段'));
    }
    if (!Array.isArray(report.issues)) {
      issues.push(makeIssue('ERROR', 'QC_REPORT_ISSUES_INVALID', 'qc_report.json 的 issues 必须是数组'));
    }
  } catch (error) {
    issues.push(makeIssue('ERROR', 'QC_REPORT_INVALID', `qc_report.json 无法解析：${error.message}`));
  }
}

async function addQcDirectoryIssues(taskDirectory, issues) {
  const directory = path.join(taskDirectory, 'qc');
  if (!await pathExists(directory)) return;
  const allowed = new Set(['qc_report.json', 'self_check.md']);
  const extras = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => !allowed.has(entry.name.toLocaleLowerCase()))
    .map((entry) => entry.name);
  if (extras.length > 0) {
    issues.push(makeIssue(
      'ERROR',
      'QC_DIRECTORY_EXTRA_FILES',
      `qc 目录只允许 qc_report.json 和 self_check.md，发现：${extras.join('、')}`,
    ));
  }
}

async function addDocumentationIssues(taskDirectory, manifest, issues) {
  const selfCheckPath = path.join(taskDirectory, 'qc', 'self_check.md');
  if (await pathExists(selfCheckPath)) {
    const content = await readFile(selfCheckPath, 'utf8');
    const requiredConcepts = [
      { name: '代码可执行性', regex: /(?:代码|工程).*(?:可执行|可运行)|可执行性/iu },
      { name: '完整轨迹', regex: /轨迹/iu },
      { name: '有效轮次', regex: /有效.*轮次|轮次.*有效/iu },
      { name: '原始 Prompt', regex: /prompt|原始需求/iu },
      { name: '页面功能效果', regex: /页面.*(?:功能|效果)|功能.*完整/iu },
    ];
    const missing = requiredConcepts.filter((item) => !item.regex.test(content)).map((item) => item.name);
    if (missing.length > 0 || /仅检查.*文件.*缺失.*不校验.*内容/iu.test(content)) {
      issues.push(makeIssue(
        'ERROR',
        'SELF_CHECK_SCOPE_INCOMPLETE',
        `self_check.md 未覆盖完整内容核验：${missing.join('、') || '文件明确声明不校验内容'}`,
      ));
    }
  }

  const buildPath = path.join(taskDirectory, 'env', 'build.md');
  if (await pathExists(buildPath)) {
    const content = await readFile(buildPath, 'utf8');
    const runEntry = String(manifest?.run_entry ?? '').replaceAll('\\', '/');
    if (runEntry === '' || !content.replaceAll('\\', '/').includes(runEntry)) {
      issues.push(makeIssue('ERROR', 'BUILD_ENTRY_MISSING', 'env/build.md 没有写明 manifest 配置的 dist HTML 运行入口'));
    }
    if (/请填写|待补充|TODO/iu.test(content)) {
      issues.push(makeIssue('ERROR', 'BUILD_DOCUMENT_PLACEHOLDER', 'env/build.md 仍包含待填写内容'));
    }
    if (!/(?:构建命令|无需构建|npm run|pnpm|yarn|vite|webpack)/iu.test(content)) {
      issues.push(makeIssue('ERROR', 'BUILD_COMMAND_MISSING', 'env/build.md 没有明确构建命令或无需构建'));
    }
  }
}

async function addWorkspaceIssues(taskDirectory, issues) {
  const sourceDirectory = path.join(taskDirectory, 'workspace', 'src');
  if (await pathExists(sourceDirectory)) {
    const sourceFiles = await listFilesRecursive(sourceDirectory);
    if (sourceFiles.length === 0) {
      issues.push(makeIssue('ERROR', 'SOURCE_EMPTY', 'workspace/src 为空'));
    }
  }
  const distDirectory = path.join(taskDirectory, 'workspace', 'dist');
  if (await pathExists(distDirectory)) {
    const distFiles = await listFilesRecursive(distDirectory);
    if (distFiles.length === 0) {
      issues.push(makeIssue('ERROR', 'DIST_EMPTY', 'workspace/dist 为空'));
    }
  }
}

async function addSecretIssues(taskDirectory, issues) {
  const files = await listFilesRecursive(taskDirectory);
  const textExtensions = new Set([
    '.json', '.jsonl', '.md', '.txt', '.html', '.css', '.js', '.mjs', '.cjs',
    '.ts', '.tsx', '.jsx', '.xml', '.yaml', '.yml', '.env', '.toml', '.ini',
  ]);
  for (const file of files) {
    if (!textExtensions.has(path.extname(file).toLocaleLowerCase())) continue;
    let content;
    try {
      content = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    for (const pattern of SECRET_PATTERNS) {
      const regex = new RegExp(pattern.regex.source, pattern.regex.flags);
      if (regex.test(content)) {
        issues.push(makeIssue(
          'ERROR',
          'POSSIBLE_SECRET',
          `${toPosixPath(path.relative(taskDirectory, file))} 疑似包含${pattern.name}`,
        ));
      }
    }
  }
}

async function addSourceDistIssues(taskDirectory, manifest, issues) {
  const runEntry = String(manifest?.run_entry ?? '').replaceAll('\\', '/');
  if (!runEntry.startsWith('workspace/dist/')) return;
  const entryFile = runEntry.slice('workspace/dist/'.length);
  const source = path.join(taskDirectory, 'workspace', 'src', entryFile);
  const dist = path.join(taskDirectory, 'workspace', 'dist', entryFile);
  if (!await pathExists(source) || !await pathExists(dist)) return;
  const buildPath = path.join(taskDirectory, 'env', 'build.md');
  const buildText = await pathExists(buildPath) ? await readFile(buildPath, 'utf8') : '';
  if (/(?:单文件|无需构建|HTML 本身就是完整源码)/u.test(buildText)) {
    const [sourceHash, distHash] = await Promise.all([sha256File(source), sha256File(dist)]);
    if (sourceHash !== distHash) {
      issues.push(makeIssue('ERROR', 'SINGLE_FILE_HASH_MISMATCH', `单文件项目的 src/${entryFile} 与 dist/${entryFile} 不一致`));
    }
  }
}

async function addTrajectoryIssues(taskDirectory, manifest, confirmedRounds, issues) {
  const trajectory = await analyzeTaskTrajectory(taskDirectory);
  if (trajectory.files.length === 0) {
    issues.push(makeIssue('ERROR', 'TRAJECTORY_MISSING', 'trajectory 目录没有 JSON/JSONL 轨迹文件'));
    return trajectory;
  }
  if (trajectory.parse_errors.length > 0) {
    issues.push(makeIssue('ERROR', 'TRAJECTORY_PARSE_ERROR', `轨迹包含 ${trajectory.parse_errors.length} 条无法解析的记录`));
  }
  if (trajectory.sessions.length === 0) {
    issues.push(makeIssue('ERROR', 'TRAJECTORY_SESSION_EMPTY', '轨迹中没有 session ID'));
  }
  if (trajectory.thinking_blocks === 0) {
    issues.push(makeIssue('ERROR', 'SIGNATURE_EVIDENCE_EMPTY', '轨迹中没有 thinking/signature 证据'));
  } else if (trajectory.thinking_blocks !== trajectory.thinking_blocks_with_signature) {
    issues.push(makeIssue(
      'ERROR',
      'SIGNATURE_INCOMPLETE',
      `thinking 共 ${trajectory.thinking_blocks} 个，带 signature 的只有 ${trajectory.thinking_blocks_with_signature} 个`,
    ));
  }

  const expectedRounds = confirmedRounds;
  if (expectedRounds > trajectory.human_prompt_count) {
    issues.push(makeIssue(
      'ERROR',
      'ROUND_COUNT_MISMATCH',
      `manifest 声明 ${expectedRounds} 个有效轮次，但轨迹只有 ${trajectory.human_prompt_count} 条人工提示`,
    ));
  }
  if (expectedRounds > 0 && expectedRounds !== trajectory.valid_candidate_rounds) {
    issues.push(makeIssue(
      'WARNING',
      'VALID_ROUND_COUNT_REVIEW_REQUIRED',
      `manifest 声明 ${expectedRounds} 个有效轮次，自动规则识别到 ${trajectory.valid_candidate_rounds} 个候选轮次，需人工复核`,
    ));
  }
  if (trajectory.valid_candidate_rounds < trajectory.human_prompt_count) {
    issues.push(makeIssue(
      'WARNING',
      'ROUND_EVIDENCE_REVIEW_REQUIRED',
      `${trajectory.human_prompt_count} 轮中有 ${trajectory.human_prompt_count - trajectory.valid_candidate_rounds} 轮未被保守规则判为有效候选，需人工复核`,
    ));
  }

  const taskId = String(manifest?.task_id ?? path.basename(taskDirectory));
  const mismatchedCwd = trajectory.cwd.filter((cwd) => {
    const segments = cwd.replaceAll('\\', '/').split('/').filter(Boolean);
    return !segments.includes(taskId);
  });
  if (mismatchedCwd.length > 0) {
    issues.push(makeIssue(
      'ERROR',
      'TRAJECTORY_TASK_ID_MISMATCH',
      `轨迹工作目录未绑定当前 task_id：${mismatchedCwd.join('；')}`,
    ));
  }

  const sessionPath = path.join(taskDirectory, 'session_id.txt');
  if (await pathExists(sessionPath)) {
    const sessionText = await readFile(sessionPath, 'utf8');
    const declared = new Set(sessionText.split(/\r?\n/u).map((item) => item.trim()).filter(Boolean));
    const actual = new Set(trajectory.sessions);
    if (declared.size === 0) {
      issues.push(makeIssue('ERROR', 'SESSION_FILE_EMPTY', 'session_id.txt 为空'));
    } else if (declared.size !== actual.size || [...declared].some((item) => !actual.has(item))) {
      issues.push(makeIssue('ERROR', 'SESSION_ID_MISMATCH', 'session_id.txt 与轨迹中的 session ID 不一致'));
    }
  }

  const promptPath = path.join(taskDirectory, 'task', 'prompt.md');
  if (await pathExists(promptPath) && trajectory.rounds.length > 0) {
    const originalPrompt = normalizeText(await readFile(promptPath, 'utf8'));
    if (originalPrompt !== trajectory.rounds[0].prompt) {
      issues.push(makeIssue('ERROR', 'ORIGINAL_PROMPT_MISMATCH', 'task/prompt.md 与轨迹首轮人工输入不一致'));
    }
  }

  if (manifest?.ai_model && !trajectory.models.some((model) => /opus.?5/iu.test(model))) {
    issues.push(makeIssue(
      'WARNING',
      'MODEL_MAPPING_REQUIRED',
      `轨迹模型标识为 ${trajectory.models.join(', ') || '空'}，无法直接证明 manifest 中的 ${manifest.ai_model}`,
    ));
  }
  return trajectory;
}

export async function runQc(taskDirectory) {
  const task = path.resolve(taskDirectory);
  const issues = [];
  if (!await pathExists(task)) {
    throw new Error(`任务目录不存在：${task}`);
  }
  const confirmedRounds = await countConfirmedRoundScreenshots(task);

  for (const relativeDirectory of REQUIRED_DIRECTORIES) {
    if (!await pathExists(path.join(task, relativeDirectory))) {
      issues.push(makeIssue('ERROR', 'DIRECTORY_MISSING', `缺少目录：${relativeDirectory}`));
    }
  }
  for (const relativeFile of REQUIRED_FILES) {
    if (!await pathExists(path.join(task, relativeFile))) {
      issues.push(makeIssue('ERROR', 'FILE_MISSING', `缺少文件：${relativeFile}`));
    }
  }

  let manifest = null;
  const manifestPath = path.join(task, 'manifest.json');
  if (await pathExists(manifestPath)) {
    try {
      manifest = await readJson(manifestPath);
      await addManifestIssues(manifest, task, confirmedRounds, issues);
    } catch (error) {
      issues.push(makeIssue('ERROR', 'MANIFEST_INVALID', `manifest.json 无法解析：${error.message}`));
    }
  }

  const trajectory = await addTrajectoryIssues(task, manifest, confirmedRounds, issues);
  await addEnvironmentIssues(task, issues);
  await addScreenshotIssues(task, confirmedRounds, issues);
  await addAssetIssues(task, manifest, issues);
  await addLockfileIssues(task, issues);
  await addQcDirectoryIssues(task, issues);
  await addQcReportIssues(task, issues);
  await addDocumentationIssues(task, manifest, issues);
  await addWorkspaceIssues(task, issues);
  await addSourceDistIssues(task, manifest, issues);
  await addSecretIssues(task, issues);

  if (!issues.some((issue) => issue.level === 'ERROR')) {
    issues.push(makeIssue('PASS', 'OBJECTIVE_QC_PASSED', '全部客观规则检查通过，仍需人工完成主观验收'));
  }
  return {
    task_directory: task,
    generated_at: new Date().toISOString(),
    summary: summarizeIssues(issues),
    confirmed_rounds: confirmedRounds,
    issues,
    trajectory,
  };
}

export async function cleanQcDirectory(taskDirectory) {
  const directory = path.join(taskDirectory, 'qc');
  await ensureDirectory(directory);
  const allowed = new Set(['qc_report.json', 'self_check.md']);
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (!allowed.has(entry.name.toLocaleLowerCase())) {
      await rm(path.join(directory, entry.name), { recursive: true, force: true });
    }
  }
}

export async function writeQcReport(taskDirectory) {
  await cleanQcDirectory(taskDirectory);
  const manifest = await readJson(path.join(taskDirectory, 'manifest.json'));
  const jsonPath = path.join(taskDirectory, 'qc', 'qc_report.json');
  await writeJson(jsonPath, {
    task_id: String(manifest.task_id),
    result: '',
    qc_by: String(manifest.qc_by ?? ''),
    qc_at: '',
    summary: '',
    issues: [],
  });
  return { jsonPath };
}
