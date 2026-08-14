import { spawnSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { cleanCrashDumpFiles } from './cleanup.js';
import { escapePowerShellLiteral, pathExists } from './utils.js';

export async function createTaskZip(taskDirectory, outputPath, options = {}) {
  const task = path.resolve(taskDirectory);
  const output = path.resolve(outputPath ?? `${task}.zip`);
  await cleanCrashDumpFiles(task);
  if (await pathExists(output)) {
    if (!options.force) {
      throw new Error(`压缩包已存在：${output}；如需覆盖请添加 --force`);
    }
    await rm(output, { force: true });
  }

  let result;
  if (process.platform === 'win32') {
    const script = [
      "$ErrorActionPreference='Stop'",
      `Compress-Archive -LiteralPath '${escapePowerShellLiteral(task)}' -DestinationPath '${escapePowerShellLiteral(output)}' -CompressionLevel Optimal`,
    ].join('; ');
    result = spawnSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      script,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: Number(options.timeout ?? 120_000),
    });
  } else {
    result = spawnSync('zip', ['-r', '-q', output, path.basename(task)], {
      cwd: path.dirname(task),
      encoding: 'utf8',
      timeout: Number(options.timeout ?? 120_000),
    });
  }

  if (result.error) throw result.error;
  if (result.status !== 0 || !await pathExists(output)) {
    throw new Error(`生成 ZIP 失败：${String(result.stderr || result.stdout).trim()}`);
  }
  return output;
}
