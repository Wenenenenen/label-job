import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  canReuseIncompleteTask,
  configuredRunEntry,
  detectBuildConfiguration,
  encodeClaudeProjectDirectory,
  fileOpenInvocation,
  findResumableSession,
  isValidPngScreenshot,
  normalizePromptForClaude,
  performBuild,
  prepareOriginalPrompt,
  registerSessionIfTranscriptExists,
  resolveEntryFile,
  syncLockfile,
  statePathForTask,
} from '../src/auto.js';
import { cleanCrashDumpFiles } from '../src/cleanup.js';
import { MIN_ROUNDS } from '../src/constants.js';
import { makeEntryOfflineRunnable } from '../src/offline.js';
import { readJson, writeJson, writeManifestJson } from '../src/utils.js';
import { createTaskZip } from '../src/zip.js';

test('能够定位 Claude 当前工作目录对应的日志目录', () => {
  const encoded = encodeClaudeProjectDirectory('E:\\WorkSpace\\jianzhi\\2d3d\\41162035\\workspace\\src');
  assert.equal(encoded, 'E--WorkSpace-jianzhi-2d3d-41162035-workspace-src');
});

test('不同任务目录使用相互隔离的监控状态文件', () => {
  const first = statePathForTask(
    { task_id: '40001', task_root: 'E:\\jobs-a' },
    'E:\\profiles\\40001',
  );
  const second = statePathForTask(
    { task_id: '40001', task_root: 'E:\\jobs-b' },
    'E:\\profiles\\40001',
  );
  const third = statePathForTask(
    { task_id: '40002', task_root: 'E:\\jobs-a' },
    'E:\\profiles\\40002',
  );
  assert.notEqual(first, second);
  assert.notEqual(first, third);
  assert.match(first, /40001-[a-f\d]{12}\.json$/u);
});

test('构建前后能够清理源码和产物中的 shell 崩溃转储', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-stackdump-'));
  const sourceDump = path.join(root, 'workspace', 'src', 'sh.exe.stackdump');
  const distDump = path.join(root, 'workspace', 'dist', 'nested', 'sh.exe.stackdump');
  try {
    await mkdir(path.dirname(sourceDump), { recursive: true });
    await mkdir(path.dirname(distDump), { recursive: true });
    await writeFile(sourceDump, 'shell crash', 'utf8');
    await writeFile(distDump, 'shell crash', 'utf8');
    const removed = await cleanCrashDumpFiles(root);
    assert.equal(removed.length, 2);
    await assert.rejects(readFile(sourceDump, 'utf8'), { code: 'ENOENT' });
    await assert.rejects(readFile(distDump, 'utf8'), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('manifest 技术栈数组固定写在一行', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-manifest-format-'));
  try {
    const target = path.join(root, 'manifest.json');
    await writeManifestJson(target, {
      task_id: '40001',
      tech: ['HTML5', 'CSS3', 'JavaScript'],
      rounds: 3,
    });
    const content = await readFile(target, 'utf8');
    assert.match(content, /"tech": \["HTML5", "CSS3", "JavaScript"\]/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('配置 JSON 并发写入期间不会暴露半截内容', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-json-'));
  const target = path.join(root, 'task-config.json');
  try {
    await writeJson(target, { round: 0, content: '初始配置' });
    const writes = Array.from({ length: 40 }, (_, index) => writeJson(target, {
      round: index + 1,
      content: '配置内容'.repeat(200),
    }));
    const reads = Array.from({ length: 200 }, async () => {
      const value = await readJson(target);
      assert.equal(typeof value.round, 'number');
    });
    await Promise.all([...writes, ...reads]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('配置 JSON 被其他进程短暂写成半截时能够自动重读', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-json-retry-'));
  const target = path.join(root, 'task-config.json');
  try {
    await writeFile(target, '{"task_id":', 'utf8');
    const completion = new Promise((resolve) => setTimeout(resolve, 40)).then(
      () => writeFile(target, '{"task_id":"123"}', 'utf8'),
    );
    assert.deepEqual(await readJson(target), { task_id: '123' });
    await completion;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('2D 和 3D 使用统一的最低有效轮次', () => {
  assert.deepEqual(MIN_ROUNDS['2d'], { L1: 3, L2: 5, L3: 8 });
  assert.deepEqual(MIN_ROUNDS['3d'], { L1: 3, L2: 5, L3: 8 });
});

test('能够清理平台复制产生的行首 Markdown 反斜杠', () => {
  const prompt = '功能要求：\n\\- 第一项\n  \\* 第二项\n\\1. 第三项\nanother\\_response\n\\\\server';
  assert.equal(
    normalizePromptForClaude(prompt),
    '功能要求：\n- 第一项\n  * 第二项\n1. 第三项\nanother\\_response\n\\\\server',
  );
});

test('原始 Prompt 不限制最短长度但仍拒绝未替换模板', () => {
  assert.equal(prepareOriginalPrompt('改'), '改');
  assert.equal(prepareOriginalPrompt('改颜色'), '改颜色');
  assert.throws(() => prepareOriginalPrompt(''), /尚未填写/u);
  assert.throws(() => prepareOriginalPrompt('  \r\n  '), /尚未填写/u);
  assert.throws(
    () => prepareOriginalPrompt('请删除本行，然后完整粘贴平台原始 Prompt。'),
    /尚未填写/u,
  );
});

test('最终截图在 Windows 中使用默认图片程序打开', () => {
  const target = 'E:\\tasks\\8\\screenshots\\final_screenshot.png';
  assert.deepEqual(fileOpenInvocation(target, 'win32'), {
    command: 'rundll32.exe',
    args: ['url.dll,FileProtocolHandler', path.resolve(target)],
  });
});

test('第一轮中断后能够从任务状态恢复原 Claude session', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-resume-state-'));
  try {
    const configDirectory = path.join(root, 'jobs', '8');
    const taskRoot = path.join(root, 'tasks');
    const taskDirectory = path.join(taskRoot, '8');
    const homeDirectory = path.join(root, 'home');
    const sessionId = 'cf1fc092-46d9-4fb5-a6ab-1313a2fd29ad';
    const cwd = path.join(taskDirectory, 'workspace', 'src');
    const transcriptPath = path.join(
      homeDirectory,
      '.claude',
      'projects',
      encodeClaudeProjectDirectory(cwd),
      `${sessionId}.jsonl`,
    );
    const statePath = path.join(root, 'task-state.json');
    const config = {
      task_id: '8',
      track: '2d',
      level: 'L2',
      task_root: taskRoot,
    };
    await mkdir(configDirectory, { recursive: true });
    await mkdir(cwd, { recursive: true });
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    await writeJson(path.join(taskDirectory, 'manifest.json'), {
      task_id: '8',
      track: '2d',
      level: 'L2',
    });
    await writeFile(path.join(taskDirectory, 'session_id.txt'), '', 'utf8');
    await writeFile(transcriptPath, '', 'utf8');
    await writeJson(statePath, {
      session_id: sessionId,
      transcript_path: transcriptPath,
      task_directory: taskDirectory,
      evidence_rounds: 0,
    });
    const resumed = await findResumableSession(
      config,
      configDirectory,
      statePath,
      { homeDirectory },
    );
    assert.equal(resumed.sessionId, sessionId);
    assert.equal(resumed.taskDirectory, taskDirectory);
    assert.equal(resumed.transcriptPath, transcriptPath);
    await writeFile(`${taskDirectory}.zip`, '旧交付包', 'utf8');
    assert.equal(
      await findResumableSession(config, configDirectory, statePath, { homeDirectory }),
      null,
    );
    const reworkSession = await findResumableSession(
      config,
      configDirectory,
      statePath,
      { homeDirectory, allowDelivered: true },
    );
    assert.equal(reworkSession.sessionId, sessionId);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('返修重新打包时安全替换旧 ZIP', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-rework-zip-'));
  try {
    const taskDirectory = path.join(root, '8');
    const output = `${taskDirectory}.zip`;
    await mkdir(path.join(taskDirectory, 'workspace', 'dist'), { recursive: true });
    await writeFile(path.join(taskDirectory, 'workspace', 'dist', 'index.html'), '<title>返修版本</title>', 'utf8');
    await writeFile(output, '旧交付包', 'utf8');
    assert.equal(await createTaskZip(taskDirectory, output, { force: true }), output);
    assert.notEqual(await readFile(output, 'utf8'), '旧交付包');
    const leftovers = (await readdir(root)).filter(
      (name) => name.includes('.rework-') || name.includes('.pre-rework-'),
    );
    assert.deepEqual(leftovers, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Claude JSONL 出现后立即登记 session 而不等待整轮完成', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-register-early-'));
  try {
    const taskDirectory = path.join(root, '8');
    const transcriptPath = path.join(root, 'claude', 'session.jsonl');
    const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    await mkdir(taskDirectory, { recursive: true });
    await writeFile(path.join(taskDirectory, 'session_id.txt'), '', 'utf8');
    assert.equal(
      await registerSessionIfTranscriptExists(taskDirectory, sessionId, transcriptPath),
      false,
    );
    assert.equal(await readFile(path.join(taskDirectory, 'session_id.txt'), 'utf8'), '');
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    await writeFile(transcriptPath, '{"type":"user"}\n', 'utf8');
    assert.equal(
      await registerSessionIfTranscriptExists(taskDirectory, sessionId, transcriptPath),
      true,
    );
    assert.equal(
      await readFile(path.join(taskDirectory, 'session_id.txt'), 'utf8'),
      `${sessionId}\n`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('运行入口由 JSON 构建配置决定', () => {
  const config = { build: { entry: 'pages/traffic-parking-guide.html' } };
  assert.equal(resolveEntryFile(config), 'pages/traffic-parking-guide.html');
  assert.equal(configuredRunEntry(config), 'workspace/dist/pages/traffic-parking-guide.html');
  assert.throws(
    () => resolveEntryFile({ build: { entry: '../outside.html' } }),
    /相对 HTML 路径/u,
  );
});

test('能够根据 Claude 实际生成物自动识别构建方式', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-build-detect-'));
  try {
    const staticDirectory = path.join(root, 'static');
    const viteDirectory = path.join(root, 'vite');
    await mkdir(staticDirectory, { recursive: true });
    await mkdir(viteDirectory, { recursive: true });
    assert.deepEqual(
      await detectBuildConfiguration(staticDirectory),
      { type: 'single-html' },
    );
    await writeFile(path.join(viteDirectory, 'package.json'), JSON.stringify({
      packageManager: 'pnpm@10.0.0',
      scripts: { build: 'vite build' },
      devDependencies: { vite: '^7.0.0' },
    }), 'utf8');
    const detected = await detectBuildConfiguration(viteDirectory);
    assert.equal(detected.type, 'command');
    assert.equal(detected.package_manager, 'pnpm');
    assert.equal(detected.install_command, 'pnpm install');
    assert.equal(detected.command, 'pnpm run build --base=./');
    assert.equal(Object.hasOwn(detected, 'output_directory'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('能够校验人工保存的 PNG 截图', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-manual-shot-'));
  try {
    const valid = path.join(root, 'valid.png');
    const invalid = path.join(root, 'invalid.png');
    await writeFile(
      valid,
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
    );
    await writeFile(invalid, '不是 PNG', 'utf8');
    assert.equal(await isValidPngScreenshot(valid), true);
    assert.equal(await isValidPngScreenshot(invalid), false);
    assert.equal(await isValidPngScreenshot(path.join(root, 'missing.png')), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('可以安全续用启动失败留下的空任务目录', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-reuse-'));
  try {
    await mkdir(path.join(root, 'trajectory'), { recursive: true });
    await mkdir(path.join(root, 'screenshots'), { recursive: true });
    await mkdir(path.join(root, 'workspace', 'src'), { recursive: true });
    await mkdir(path.join(root, 'workspace', 'dist'), { recursive: true });
    await writeFile(path.join(root, 'manifest.json'), JSON.stringify({
      task_id: '41162035',
      track: '2d',
      level: 'L2',
    }), 'utf8');
    await writeFile(path.join(root, 'session_id.txt'), '', 'utf8');
    const config = { task_id: '41162035', track: '2d', level: 'L2' };
    assert.equal(await canReuseIncompleteTask(root, config), true);
    await writeFile(path.join(root, 'workspace', 'src', 'index.html'), '<title>已有作业</title>', 'utf8');
    assert.equal(await canReuseIncompleteTask(root, config), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('自动模式能够识别单文件项目、同步源码并生成最小锁文件', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-auto-build-'));
  try {
    const source = path.join(root, 'workspace', 'src');
    await mkdir(source, { recursive: true });
    await mkdir(path.join(root, 'workspace', 'dist'), { recursive: true });
    await mkdir(path.join(root, 'env'), { recursive: true });
    await writeFile(path.join(source, 'index.html'), '<!doctype html><title>自动构建</title>', 'utf8');
    await writeFile(path.join(source, 'asset.txt'), '资源', 'utf8');
    const config = {
      task_id: '40001',
      build: { type: 'auto' },
    };
    const configPath = path.join(root, 'task-config.json');
    await writeFile(configPath, JSON.stringify(config), 'utf8');
    const entry = await performBuild(root, config, { configPath });
    const lockfile = await syncLockfile(root, config);
    assert.equal(entry, path.join(root, 'workspace', 'dist', 'index.html'));
    assert.equal(await readFile(entry, 'utf8'), '<!doctype html><title>自动构建</title>');
    assert.equal(await readFile(path.join(root, 'workspace', 'dist', 'asset.txt'), 'utf8'), '资源');
    assert.equal(config.build.entry, 'index.html');
    assert.equal(config.build.type, 'auto');
    assert.equal(config.build.detected_type, 'single-html');
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).build.entry, 'index.html');
    assert.equal(lockfile, 'package-lock.json');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('工程构建能够识别源码同级的 workspace/dist 输出目录', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-sibling-dist-'));
  try {
    const source = path.join(root, 'workspace', 'src');
    const dist = path.join(root, 'workspace', 'dist');
    await mkdir(source, { recursive: true });
    await mkdir(dist, { recursive: true });
    await writeFile(path.join(source, 'package.json'), JSON.stringify({
      scripts: { build: 'node build.js' },
    }), 'utf8');
    await writeFile(
      path.join(source, 'build.js'),
      "import { mkdirSync, writeFileSync } from 'node:fs'; mkdirSync('../dist', { recursive: true }); writeFileSync('../dist/index.html', '<title>同级输出</title>');",
      'utf8',
    );
    const config = {
      task_id: '40002',
      build: {
        type: 'command',
        entry: '',
        command: 'node build.js',
        working_directory: 'workspace/src',
        output_directory: '',
      },
    };
    const configPath = path.join(root, 'task-config.json');
    await writeFile(configPath, JSON.stringify(config), 'utf8');
    const entry = await performBuild(root, config, { configPath });
    assert.equal(entry, path.join(dist, 'index.html'));
    assert.equal(config.build.output_directory, 'workspace/dist');
    assert.equal(config.build.entry, 'index.html');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('离线入口能够移除本地样式跨域属性并安全内联模块脚本', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-offline-entry-'));
  try {
    const assets = path.join(root, 'assets');
    await mkdir(assets, { recursive: true });
    await writeFile(path.join(assets, 'style.css'), 'body { color: #111; }', 'utf8');
    await writeFile(path.join(assets, 'app.js'), "document.body.dataset.value = '$&';", 'utf8');
    await writeFile(
      path.join(root, 'index.html'),
      '<link rel="stylesheet" crossorigin href="./assets/style.css"><script type="module" crossorigin src="./assets/app.js"></script>',
      'utf8',
    );
    const result = await makeEntryOfflineRunnable(root, 'index.html', root);
    const html = await readFile(path.join(root, 'index.html'), 'utf8');
    assert.equal(result.inlinedScripts, 1);
    assert.doesNotMatch(html, /stylesheet" crossorigin/iu);
    assert.match(html, /data-label-job-inline="app\.js"/u);
    assert.match(html, /dataset\.value = '\$&'/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('单文件自动构建支持自定义 HTML 文件名', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-custom-entry-'));
  try {
    const source = path.join(root, 'workspace', 'src');
    await mkdir(source, { recursive: true });
    await mkdir(path.join(root, 'workspace', 'dist'), { recursive: true });
    await writeFile(
      path.join(source, 'traffic-parking-guide.html'),
      '<!doctype html><title>交通与停车指引</title>',
      'utf8',
    );
    const config = {
      task_id: '41162035',
      build: { type: 'single-html', entry: 'traffic-parking-guide.html' },
    };
    const entry = await performBuild(root, config);
    assert.equal(entry, path.join(root, 'workspace', 'dist', 'traffic-parking-guide.html'));
    assert.equal(await readFile(entry, 'utf8'), '<!doctype html><title>交通与停车指引</title>');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
