import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const { inject } = require('postject');
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDirectory, '..');
const buildRoot = path.join(projectRoot, '.exe-build');
const releaseRoot = path.join(projectRoot, 'release');
const bundlePath = path.join(buildRoot, 'label-job.cjs');
const blobPath = path.join(buildRoot, 'label-job.blob');
const configPath = path.join(buildRoot, 'sea-config.json');
const executablePath = path.join(releaseRoot, 'label-job.exe');
const nodeMajor = process.versions.node.split('.')[0];

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) {
    const details = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`命令执行失败：${command} ${args.join(' ')}${details ? `\n${details}` : ''}`);
  }
  return result;
}

async function removeWindowsSignature(filePath) {
  const executable = await readFile(filePath);
  const peOffset = executable.readUInt32LE(0x3c);
  if (executable.toString('ascii', peOffset, peOffset + 4) !== 'PE\u0000\u0000') {
    throw new Error('复制的 Node 可执行文件不是有效的 PE 文件。');
  }
  const optionalHeader = peOffset + 24;
  const magic = executable.readUInt16LE(optionalHeader);
  const dataDirectory = optionalHeader + (magic === 0x20b ? 112 : 96);
  const securityDirectory = dataDirectory + (8 * 4);
  const certificateOffset = executable.readUInt32LE(securityDirectory);
  const certificateSize = executable.readUInt32LE(securityDirectory + 4);
  if (certificateOffset === 0 || certificateSize === 0) return;
  executable.writeUInt32LE(0, securityDirectory);
  executable.writeUInt32LE(0, securityDirectory + 4);
  const certificateAtEnd = certificateOffset + certificateSize === executable.length;
  await writeFile(
    filePath,
    certificateAtEnd ? executable.subarray(0, certificateOffset) : executable,
  );
}

if (process.platform !== 'win32') {
  throw new Error('当前构建脚本只生成 Windows EXE，请在 Windows 中执行。');
}

await rm(buildRoot, { recursive: true, force: true });
await mkdir(buildRoot, { recursive: true });
await mkdir(releaseRoot, { recursive: true });
await rm(executablePath, { force: true });
await rm(path.join(releaseRoot, 'SHA256SUMS.txt'), { force: true });

console.log('正在合并程序代码……');
await build({
  entryPoints: [path.join(projectRoot, 'bin', 'label-job.js')],
  outfile: bundlePath,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: `node${nodeMajor}`,
  sourcemap: false,
  minify: false,
  logLevel: 'warning',
});

const seaConfig = {
  main: bundlePath,
  output: blobPath,
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false,
  assets: {
    'task-config.example.json': path.join(projectRoot, 'task-config.example.json'),
    'original-prompt.example.md': path.join(projectRoot, 'original-prompt.example.md'),
  },
};
await writeFile(configPath, `${JSON.stringify(seaConfig, null, 2)}\n`, 'utf8');

console.log('正在生成 Node 单文件数据……');
run(process.execPath, ['--experimental-sea-config', configPath]);

console.log('正在生成 label-job.exe……');
await copyFile(process.execPath, executablePath);
await removeWindowsSignature(executablePath);
await inject(
  executablePath,
  'NODE_SEA_BLOB',
  await readFile(blobPath),
  { sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2' },
);

const verification = run(executablePath, ['help']);
if (!verification.stdout.includes('label-job')) {
  throw new Error('EXE 已生成，但启动验证没有返回预期内容。');
}

const executable = await readFile(executablePath);
const checksum = createHash('sha256').update(executable).digest('hex');
await writeFile(
  path.join(releaseRoot, 'SHA256SUMS.txt'),
  `${checksum}  label-job.exe\n`,
  'utf8',
);

console.log(`构建完成：${executablePath}`);
console.log(`SHA256：${checksum}`);
