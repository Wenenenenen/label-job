import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathExists } from './utils.js';

async function removeStackDumpsRecursively(directory) {
  if (!await pathExists(directory)) return [];
  const removed = [];
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      removed.push(...await removeStackDumpsRecursively(target));
    } else if (/\.stackdump$/iu.test(entry.name)) {
      await rm(target, { force: true });
      removed.push(target);
    }
  }
  return removed;
}

export async function cleanCrashDumpFiles(taskDirectory) {
  const roots = [
    path.join(taskDirectory, 'workspace', 'src'),
    path.join(taskDirectory, 'workspace', 'dist'),
  ];
  const removed = [];
  for (const root of roots) removed.push(...await removeStackDumpsRecursively(root));
  return removed;
}
