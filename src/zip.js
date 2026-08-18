import { spawnSync } from 'node:child_process';
import { rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { cleanCrashDumpFiles } from './cleanup.js';
import { escapePowerShellLiteral, pathExists } from './utils.js';

export async function createTaskZip(taskDirectory, outputPath, options = {}) {
  const task = path.resolve(taskDirectory);
  const output = path.resolve(outputPath ?? `${task}.zip`);
  await cleanCrashDumpFiles(task);
  const outputExists = await pathExists(output);
  if (outputExists && !options.force) {
    throw new Error(`压缩包已存在：${output}；如需覆盖请添加 --force`);
  }
  const temporaryOutput = outputExists
    ? path.join(
      path.dirname(output),
      `.${path.basename(output, '.zip')}.rework-${process.pid}-${Date.now()}.zip`,
    )
    : output;

  let result;
  if (process.platform === 'win32') {
    const script = [
      "$ErrorActionPreference='Stop'",
      `Compress-Archive -LiteralPath '${escapePowerShellLiteral(task)}' -DestinationPath '${escapePowerShellLiteral(temporaryOutput)}' -CompressionLevel Optimal`,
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
    result = spawnSync('zip', ['-r', '-q', temporaryOutput, path.basename(task)], {
      cwd: path.dirname(task),
      encoding: 'utf8',
      timeout: Number(options.timeout ?? 120_000),
    });
  }

  if (result.error) throw result.error;
  if (result.status !== 0 || !await pathExists(temporaryOutput)) {
    if (temporaryOutput !== output) await rm(temporaryOutput, { force: true }).catch(() => {});
    throw new Error(`生成 ZIP 失败：${String(result.stderr || result.stdout).trim()}`);
  }
  if (temporaryOutput !== output) {
    const backupOutput = `${output}.pre-rework-${process.pid}`;
    await rm(backupOutput, { force: true });
    await rename(output, backupOutput);
    try {
      await rename(temporaryOutput, output);
    } catch (error) {
      if (!await pathExists(output) && await pathExists(backupOutput)) {
        await rename(backupOutput, output).catch(() => {});
      }
      await rm(temporaryOutput, { force: true }).catch(() => {});
      throw error;
    }
    await rm(backupOutput, { force: true }).catch(() => {});
  }
  return output;
}
