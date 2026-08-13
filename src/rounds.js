import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathExists } from './utils.js';

export async function countConfirmedRoundScreenshots(taskDirectory) {
  const directory = path.join(taskDirectory, 'screenshots');
  if (!await pathExists(directory)) return 0;
  const entries = await readdir(directory, { withFileTypes: true });
  const confirmed = new Set();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = /^round_(\d+)_screenshot\.png$/iu.exec(entry.name);
    if (!match) continue;
    const metadata = await stat(path.join(directory, entry.name));
    if (metadata.size > 0) confirmed.add(Number(match[1]));
  }
  let count = 0;
  while (confirmed.has(count + 1)) count += 1;
  return count;
}
