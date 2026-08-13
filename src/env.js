import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { escapePowerShellLiteral, pathExists, writeJson } from './utils.js';

const WINDOWS_BROWSER_CANDIDATES = Object.freeze([
  ['Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
  ['Google Chrome', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'],
  ['Microsoft Edge', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'],
  ['Microsoft Edge', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'],
]);

function runVersion(command, args = ['--version']) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  if (result.error || result.status !== 0) return null;
  return String(result.stdout || result.stderr).trim() || null;
}

function readWindowsFileVersion(executable) {
  const script = `(Get-Item -LiteralPath '${escapePowerShellLiteral(executable)}').VersionInfo.ProductVersion`;
  const result = spawnSync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  if (result.error || result.status !== 0) return null;
  return String(result.stdout).trim() || null;
}

export async function findInstalledBrowsers() {
  const browsers = [];
  if (process.platform === 'win32') {
    for (const [name, executable] of WINDOWS_BROWSER_CANDIDATES) {
      if (!await pathExists(executable)) continue;
      const versionText = readWindowsFileVersion(executable);
      const version = versionText?.match(/[\d.]+/u)?.[0] ?? null;
      if (!browsers.some((browser) => browser.executable === executable)) {
        browsers.push({ name, version, executable });
      }
    }
    return browsers;
  }

  const candidates = [
    ['Google Chrome', 'google-chrome'],
    ['Chromium', 'chromium'],
    ['Chromium', 'chromium-browser'],
    ['Microsoft Edge', 'microsoft-edge'],
  ];
  for (const [name, executable] of candidates) {
    const versionText = runVersion(executable);
    if (!versionText) continue;
    browsers.push({
      name,
      version: versionText.match(/[\d.]+/u)?.[0] ?? null,
      executable,
    });
  }
  return browsers;
}

function collectWindowsGpu() {
  const script = 'Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name | ConvertTo-Json -Compress';
  const result = spawnSync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  });
  if (result.error || result.status !== 0 || !result.stdout.trim()) return [];
  try {
    const parsed = JSON.parse(result.stdout.trim());
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

export async function collectEnvironmentSnapshot() {
  const browsers = await findInstalledBrowsers();
  const npmCli = path.join(
    path.dirname(process.execPath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  const npmVersionText = await pathExists(npmCli)
    ? runVersion(process.execPath, [npmCli, '--version'])
    : runVersion(process.platform === 'win32' ? 'cmd.exe' : 'npm', process.platform === 'win32'
      ? ['/d', '/s', '/c', 'npm --version']
      : ['--version']);
  return {
    node: {
      version: process.version,
      executable: process.execPath,
    },
    package_manager: npmVersionText
      ? { name: 'npm', version: npmVersionText.match(/[\d.]+/u)?.[0] ?? npmVersionText }
      : null,
    build_tool: null,
    browser: browsers.map(({ name, version }) => ({ name, version })),
    gpu: process.platform === 'win32' ? collectWindowsGpu() : [],
    os: {
      platform: process.platform,
      release: os.release(),
      arch: process.arch,
      version: typeof os.version === 'function' ? os.version() : null,
    },
    seed: null,
    timestamp: new Date().toISOString(),
  };
}

export async function writeEnvironmentSnapshot(taskDirectory) {
  const snapshot = await collectEnvironmentSnapshot();
  const output = path.join(taskDirectory, 'env', 'env_snapshot.json');
  await writeJson(output, snapshot);
  return { output, snapshot };
}
