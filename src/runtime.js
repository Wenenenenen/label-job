import { spawnSync } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { getAsset, isSea } from 'node:sea';
import path from 'node:path';

export const isPackagedExecutable = isSea();

function resolveDevelopmentRoot() {
  const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
  const entryDirectory = entryPath ? path.dirname(entryPath) : '';
  if (path.basename(entryDirectory).toLocaleLowerCase() === 'bin') {
    return path.dirname(entryDirectory);
  }
  return process.cwd();
}

export const applicationRoot = isPackagedExecutable
  ? path.dirname(process.execPath)
  : resolveDevelopmentRoot();

export async function readApplicationText(name) {
  if (isPackagedExecutable) {
    return Buffer.from(getAsset(name)).toString('utf8');
  }
  return await readFile(path.join(applicationRoot, name), 'utf8');
}

export function automaticTaskInvocation(configPath) {
  if (isPackagedExecutable) {
    return {
      command: process.execPath,
      args: ['auto', configPath],
    };
  }
  return {
    command: process.execPath,
    args: [path.join(applicationRoot, 'bin', 'label-job.js'), 'auto', configPath],
  };
}

export async function recordStartupError(error) {
  const message = error?.stack || error?.message || String(error);
  const line = `[${new Date().toISOString()}] ${message}\n`;
  const output = path.join(applicationRoot, 'label-job.log');
  await appendFile(output, line, 'utf8').catch(() => {});
  return output;
}

export function showPackagedError(message, logPath) {
  if (!isPackagedExecutable || process.platform !== 'win32') return;
  const script = [
    'Add-Type -AssemblyName PresentationFramework',
    '$text = [Environment]::GetEnvironmentVariable(\'LABEL_JOB_ERROR_MESSAGE\')',
    '$log = [Environment]::GetEnvironmentVariable(\'LABEL_JOB_ERROR_LOG\')',
    '[System.Windows.MessageBox]::Show(($text + [Environment]::NewLine + [Environment]::NewLine + \'错误日志：\' + $log), \'Label Job 启动失败\', \'OK\', \'Error\') | Out-Null',
  ].join('; ');
  spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    env: {
      ...process.env,
      LABEL_JOB_ERROR_MESSAGE: String(message),
      LABEL_JOB_ERROR_LOG: logPath,
    },
    windowsHide: true,
  });
}
