import { spawnSync } from 'node:child_process';
import { copyFile, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyzeTrajectoryFiles } from './trajectory.js';
import { ensureDirectory, pathExists, sha256File } from './utils.js';

function validateSessionId(sessionId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(sessionId)) {
    throw new Error(`session ID 格式无效：${sessionId}`);
  }
}

async function readSessionIds(file) {
  if (!await pathExists(file)) return [];
  return (await readFile(file, 'utf8'))
    .split(/\r?\n/u)
    .map((item) => item.trim())
    .filter(Boolean);
}

export async function registerSession(taskDirectory, sessionId) {
  validateSessionId(sessionId);
  const task = path.resolve(taskDirectory);
  const parent = path.dirname(task);
  const currentName = path.basename(task);
  const siblings = await readdir(parent, { withFileTypes: true });
  for (const sibling of siblings) {
    if (!sibling.isDirectory() || sibling.name === currentName) continue;
    const otherFile = path.join(parent, sibling.name, 'session_id.txt');
    const otherIds = await readSessionIds(otherFile);
    if (otherIds.includes(sessionId)) {
      throw new Error(`session ${sessionId} 已登记在其他任务 ${sibling.name}，禁止跨题复用`);
    }
  }

  const file = path.join(task, 'session_id.txt');
  const currentIds = await readSessionIds(file);
  if (!currentIds.includes(sessionId)) {
    currentIds.push(sessionId);
    await writeFile(file, `${currentIds.join('\n')}\n`, 'utf8');
  }
  return { file, sessions: currentIds };
}

export async function importTrajectory(taskDirectory, sourceFiles) {
  if (sourceFiles.length === 0) throw new Error('至少需要提供一个轨迹 JSON/JSONL 文件');
  const sources = sourceFiles.map((file) => path.resolve(file));
  for (const source of sources) {
    if (!await pathExists(source)) throw new Error(`轨迹源文件不存在：${source}`);
    if (!/\.jsonl?$/iu.test(source)) throw new Error(`轨迹文件扩展名必须是 .json 或 .jsonl：${source}`);
  }

  const analysis = await analyzeTrajectoryFiles(sources);
  if (analysis.parse_errors.length > 0) {
    throw new Error(`轨迹包含 ${analysis.parse_errors.length} 条无法解析的记录，已拒绝导入`);
  }
  if (analysis.sessions.length === 0) {
    throw new Error('轨迹中没有 session ID，已拒绝导入');
  }

  const destinationDirectory = path.join(path.resolve(taskDirectory), 'trajectory');
  await ensureDirectory(destinationDirectory);
  const imported = [];
  for (const source of sources) {
    const destination = path.join(destinationDirectory, path.basename(source));
    if (await pathExists(destination)) {
      const [sourceHash, destinationHash] = await Promise.all([
        sha256File(source),
        sha256File(destination),
      ]);
      if (sourceHash !== destinationHash) {
        throw new Error(`目标轨迹文件已存在但内容不同：${destination}`);
      }
      imported.push({ source, destination, status: '已存在且哈希一致' });
      continue;
    }
    await copyFile(source, destination);
    imported.push({ source, destination, status: '已复制' });
  }
  for (const sessionId of analysis.sessions) {
    await registerSession(taskDirectory, sessionId);
  }
  return { imported, analysis };
}

export function resolveClaudeExecutable() {
  if (process.platform === 'win32') {
    const result = spawnSync('where.exe', ['claude'], { encoding: 'utf8', windowsHide: true });
    if (result.status !== 0) return null;
    const candidates = result.stdout.split(/\r?\n/u).map((item) => item.trim()).filter(Boolean);
    return candidates.find((item) => /\.exe$/iu.test(item)) ?? candidates[0] ?? null;
  }
  const result = spawnSync('which', ['claude'], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

export async function inspectClaudeEnvironment() {
  const executable = resolveClaudeExecutable();
  let version = null;
  if (executable) {
    const result = spawnSync(executable, ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    });
    if (!result.error && result.status === 0) {
      version = String(result.stdout || result.stderr).trim() || null;
    }
  }

  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  const settingsExists = await pathExists(settingsPath);
  let settingsReadable = false;
  let baseUrlConfigured = false;
  let localProxyConfigured = false;
  if (settingsExists) {
    try {
      const settings = JSON.parse((await readFile(settingsPath, 'utf8')).replace(/^\uFEFF/u, ''));
      settingsReadable = true;
      const baseUrl = settings?.env?.ANTHROPIC_BASE_URL ?? settings?.ANTHROPIC_BASE_URL;
      baseUrlConfigured = typeof baseUrl === 'string' && baseUrl.trim() !== '';
      localProxyConfigured = baseUrlConfigured && /(?:127\.0\.0\.1|localhost)/iu.test(baseUrl);
    } catch {
      settingsReadable = false;
    }
  }
  return {
    installed: Boolean(executable),
    executable,
    version,
    settings_path: settingsPath,
    settings_exists: settingsExists,
    settings_readable: settingsReadable,
    base_url_configured: baseUrlConfigured,
    local_proxy_configured: localProxyConfigured,
  };
}

export async function startClaude(taskDirectory, options = {}) {
  const task = path.resolve(taskDirectory);
  const cwd = path.join(task, 'workspace', 'src');
  if (!await pathExists(cwd)) throw new Error(`源码工作目录不存在：${cwd}`);
  const executable = resolveClaudeExecutable();
  if (!executable) throw new Error('未找到 claude 命令，请先安装并配置 Claude Code');
  const claudeArgs = [];
  if (options.model) claudeArgs.push('--model', String(options.model));
  if (options.dryRun) {
    return { executable, args: claudeArgs, cwd, exit_code: null, dry_run: true };
  }

  let result;
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(executable)) {
    const escapedExecutable = executable.replaceAll('"', '""');
    const command = [`"${escapedExecutable}"`, ...claudeArgs.map((item) => `"${String(item).replaceAll('"', '""')}"`)].join(' ');
    result = spawnSync('cmd.exe', ['/d', '/s', '/c', command], {
      cwd,
      stdio: 'inherit',
      windowsHide: false,
    });
  } else {
    result = spawnSync(executable, claudeArgs, { cwd, stdio: 'inherit', windowsHide: false });
  }
  if (result.error) throw result.error;
  return { executable, args: claudeArgs, cwd, exit_code: result.status, dry_run: false };
}
