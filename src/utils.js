import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function normalizeText(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim();
}

export function toPosixPath(value) {
  return value.split(path.sep).join('/');
}

export function escapePowerShellLiteral(value) {
  return String(value).replaceAll("'", "''");
}

export async function pathExists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

export async function ensureDirectory(targetPath) {
  await mkdir(targetPath, { recursive: true });
}

export async function readJson(targetPath) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const pendingWrite = writeQueues.get(targetPath);
    if (pendingWrite) await pendingWrite;
    try {
      const text = await readFile(targetPath, 'utf8');
      return JSON.parse(text.replace(/^\uFEFF/u, ''));
    } catch (error) {
      const canRetry = error.code === 'ENOENT' || error instanceof SyntaxError;
      if (!canRetry || attempt === 11) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`JSON 文件读取失败：${targetPath}`);
}

export async function writeJson(targetPath, value) {
  await ensureDirectory(path.dirname(targetPath));
  await withWriteLock(targetPath, async () => {
    await writeFile(targetPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  });
}

export async function writeManifestJson(targetPath, value) {
  let content = JSON.stringify(value, null, 2);
  content = content.replace(
    /"tech": \[\s*([^\]]*?)\s*\]/u,
    (_match, values) => `"tech": [${values.replace(/\s+/gu, ' ').trim()}]`,
  );
  await ensureDirectory(path.dirname(targetPath));
  await withWriteLock(targetPath, async () => {
    await writeFile(targetPath, `${content}\n`, 'utf8');
  });
}

const writeQueues = new Map();

async function withWriteLock(targetPath, operation) {
  const previous = writeQueues.get(targetPath) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  writeQueues.set(targetPath, current);
  try {
    return await current;
  } finally {
    if (writeQueues.get(targetPath) === current) writeQueues.delete(targetPath);
  }
}

export async function sha256File(targetPath) {
  return await new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(targetPath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export function parseOptions(args) {
  const positional = [];
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const current = args[index];
    if (!current.startsWith('--')) {
      positional.push(current);
      continue;
    }
    const equalIndex = current.indexOf('=');
    if (equalIndex > 2) {
      options[current.slice(2, equalIndex)] = current.slice(equalIndex + 1);
      continue;
    }
    const key = current.slice(2);
    const next = args[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      options[key] = next;
      index += 1;
    } else {
      options[key] = true;
    }
  }
  return { positional, options };
}

export function requireOption(options, name) {
  const value = options[name];
  if (value === undefined || value === true || String(value).trim() === '') {
    throw new Error(`缺少必填参数 --${name}`);
  }
  return String(value).trim();
}

export function makeIssue(level, code, message, details = undefined) {
  const issue = { level, code, message };
  if (details !== undefined) {
    issue.details = details;
  }
  return issue;
}

export function summarizeIssues(issues) {
  const summary = { error: 0, warning: 0, pass: 0 };
  for (const issue of issues) {
    if (issue.level === 'ERROR') summary.error += 1;
    if (issue.level === 'WARNING') summary.warning += 1;
    if (issue.level === 'PASS') summary.pass += 1;
  }
  return summary;
}

export function printIssues(issues) {
  for (const issue of issues) {
    const prefix = issue.level.padEnd(7, ' ');
    console.log(`${prefix} ${issue.code} ${issue.message}`);
  }
}
