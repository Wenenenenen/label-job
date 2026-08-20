import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cleanQcDirectory, runQc, writeQcReport } from '../src/qc.js';

test('能够报告任务 ID 错配和缺失交付文件', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-qc-'));
  const task = path.join(root, '20001');
  try {
    await mkdir(task, { recursive: true });
    await writeFile(path.join(task, 'manifest.json'), JSON.stringify({
      task_id: '99999',
      track: '2d',
      level: 'L1',
      rounds: 4,
      tech: [],
      req_type: '',
      scene: '',
      author: '',
      qc_by: '',
      run_entry: 'workspace/dist/index.html',
      created_at: new Date().toISOString(),
    }), 'utf8');

    const report = await runQc(task);
    const codes = new Set(report.issues.map((issue) => issue.code));
    assert.ok(codes.has('TASK_ID_DIRECTORY_MISMATCH'));
    assert.ok(codes.has('DIRECTORY_MISSING'));
    assert.ok(codes.has('FILE_MISSING'));
    assert.ok(report.summary.error > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('完整的客观交付证据可以通过质检', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-qc-pass-'));
  const taskId = '20002';
  const task = path.join(root, taskId);
  const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  try {
    const directories = [
      'task/assets', 'screenshots', 'trajectory', 'workspace/src',
      'workspace/dist', 'env', 'qc',
    ];
    for (const directory of directories) {
      await mkdir(path.join(task, directory), { recursive: true });
    }
    const firstPrompt = '请实现一个完整、真实并且可以直接在浏览器打开的页面';
    await writeFile(path.join(task, 'manifest.json'), JSON.stringify({
      task_id: taskId,
      track: '2d',
      req_type: '2D Visualization',
      scene: 'Web 页面',
      level: 'L1',
      tech: ['HTML5', 'CSS3', 'JavaScript'],
      rounds: 4,
      ai_model: 'Claude Opus 5 + Claude Code',
      has_ref_image: false,
      run_entry: 'workspace/dist/hotel-guide.html',
      repro_cmd: '详见env/build.md',
      author: '测试人员',
      qc_by: '质检人员',
      created_at: new Date().toISOString(),
    }), 'utf8');
    await writeFile(path.join(task, 'task', 'prompt.md'), firstPrompt, 'utf8');
    await writeFile(path.join(task, 'session_id.txt'), `${sessionId}\n`, 'utf8');
    await writeFile(path.join(task, 'workspace', 'src', 'hotel-guide.html'), '<!doctype html><title>测试</title>', 'utf8');
    await writeFile(path.join(task, 'workspace', 'dist', 'hotel-guide.html'), '<!doctype html><title>测试</title>', 'utf8');
    await writeFile(
      path.join(task, 'env', 'build.md'),
      '# 构建命令\n\n单文件项目，无需构建，入口为 workspace/dist/hotel-guide.html。\n',
      'utf8',
    );
    await writeFile(path.join(task, 'env', 'package-lock.json'), '{}\n', 'utf8');
    await writeFile(path.join(task, 'env', 'env_snapshot.json'), JSON.stringify({
      node: { version: 'v22.0.0' },
      package_manager: { name: 'npm', version: '10.0.0' },
      build_tool: null,
      browser: [{ name: 'Chrome', version: '151.0.0.0' }],
      gpu: ['测试显卡'],
      os: { platform: 'win32', release: '10.0.0', arch: 'x64' },
      seed: null,
      timestamp: new Date().toISOString(),
    }), 'utf8');
    await writeFile(
      path.join(task, 'qc', 'self_check.md'),
      '# 自检\n\n- [x] 代码可运行\n- [x] 轨迹完整\n- [x] 有效轮次\n- [x] 原始需求 Prompt\n- [x] 页面功能效果完整\n',
      'utf8',
    );
    await writeFile(path.join(task, 'qc', 'qc_report.json'), JSON.stringify({
      task_id: taskId,
      result: '',
      qc_by: '质检人员',
      qc_at: '',
      summary: '',
      issues: [],
    }), 'utf8');

    const trajectory = [];
    for (let round = 1; round <= 5; round += 1) {
      trajectory.push({
        type: 'user',
        sessionId,
        cwd: `C:\\tasks\\${taskId}\\workspace\\src`,
        timestamp: new Date(1_700_000_000_000 + round * 1000).toISOString(),
        message: {
          role: 'user',
          content: round === 1 ? firstPrompt : `请完成第 ${round} 项明确、独立并且可以验收的增量功能`,
        },
      });
      trajectory.push({
        type: 'assistant',
        sessionId,
        cwd: `C:\\tasks\\${taskId}\\workspace\\src`,
        version: '2.1.220',
        timestamp: new Date(1_700_000_000_500 + round * 1000).toISOString(),
        message: {
          role: 'assistant',
          model: 'claude-opus-5',
          content: [
            { type: 'thinking', thinking: '规划并实现需求' },
            { type: 'tool_use', name: 'Edit', input: { file_path: 'hotel-guide.html' } },
            { type: 'text', text: '本轮功能已经实现并验证' },
          ],
        },
      });
    }
    await writeFile(
      path.join(task, 'trajectory', `${sessionId}.jsonl`),
      `${trajectory.map((event) => JSON.stringify(event)).join('\n')}\n`,
      'utf8',
    );

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    for (let round = 1; round <= 5; round += 1) {
      await writeFile(path.join(task, 'screenshots', `round_${round}_screenshot.png`), png);
    }
    await writeFile(path.join(task, 'screenshots', 'final_screenshot.png'), png);

    const report = await runQc(task);
    assert.equal(
      report.summary.error,
      0,
      JSON.stringify(report.issues.filter((issue) => issue.level === 'ERROR'), null, 2),
    );
    assert.equal(report.confirmed_rounds, 5);
    assert.equal(report.trajectory.thinking_blocks_with_signature, 0);
    assert.equal(report.trajectory.valid_candidate_rounds, 5);
    assert.ok(!report.issues.some((issue) => issue.code.startsWith('SIGNATURE_')));
    assert.ok(report.issues.some((issue) => issue.code === 'ROUND_COUNT_SYNC_REQUIRED'));
    assert.ok(report.issues.some((issue) => issue.code === 'OBJECTIVE_QC_PASSED'));
    await writeFile(path.join(task, 'qc', 'auto_qc_report.md'), '旧报告', 'utf8');
    await cleanQcDirectory(task);
    await writeQcReport(task, report);
    const qcNames = (await import('node:fs/promises')).readdir(path.join(task, 'qc'));
    assert.deepEqual((await qcNames).sort(), ['qc_report.json', 'self_check.md']);
    assert.deepEqual(
      JSON.parse(await readFile(path.join(task, 'qc', 'qc_report.json'), 'utf8')),
      {
        task_id: taskId,
        result: '',
        qc_by: '质检人员',
        qc_at: '',
        summary: '',
        issues: [],
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
