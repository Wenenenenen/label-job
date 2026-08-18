import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findInstalledBrowsers } from './env.js';
import { ensureDirectory, pathExists } from './utils.js';

async function waitForFile(targetPath, timeoutMs = 5_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await pathExists(targetPath)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

export async function verifyBrowser(taskDirectory, options = {}) {
  const entry = path.resolve(taskDirectory, options.entry ?? 'workspace/dist/index.html');
  if (!await pathExists(entry)) {
    throw new Error(`浏览器入口不存在：${entry}`);
  }
  const browsers = await findInstalledBrowsers();
  const selected = options.browser
    ? browsers.find((item) => item.name.toLocaleLowerCase().includes(options.browser.toLocaleLowerCase()))
    : browsers[0];
  if (!selected) {
    throw new Error('未找到可用的 Chrome、Chromium 或 Edge');
  }

  const output = path.resolve(
    taskDirectory,
    options.output ?? 'screenshots/final_screenshot.auto.png',
  );
  await ensureDirectory(path.dirname(output));
  await rm(output, { force: true });
  const profile = await mkdtemp(path.join(os.tmpdir(), 'label-job-browser-'));
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--force-prefers-reduced-motion',
    `--user-data-dir=${profile}`,
    `--window-size=${options.viewport ?? '1440,900'}`,
    `--screenshot=${output}`,
    pathToFileURL(entry).href,
  ];
  const result = spawnSync(selected.executable, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: Number(options.timeout ?? 30_000),
  });
  const screenshotExists = await waitForFile(output);
  let screenshotBytes = 0;
  if (screenshotExists) {
    screenshotBytes = (await stat(output)).size;
  }
  let cleanupWarning = null;
  if (profile.startsWith(os.tmpdir())) {
    try {
      await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (error) {
      cleanupWarning = `临时浏览器目录未能自动清理：${error.message}`;
    }
  }

  return {
    passed: result.status === 0 && screenshotExists && screenshotBytes > 0,
    browser: { name: selected.name, version: selected.version },
    entry,
    protocol: 'file:',
    reduced_motion: true,
    screenshot: output,
    screenshot_bytes: screenshotBytes,
    exit_code: result.status,
    stderr: String(result.stderr ?? '').trim(),
    cleanup_warning: cleanupWarning,
  };
}
