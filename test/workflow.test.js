import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { importTrajectory, registerSession } from '../src/workflow.js';

const SESSION_ID = '11111111-2222-3333-4444-555555555555';

test('禁止同一 session 跨任务登记', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-session-'));
  try {
    const first = path.join(root, '30001');
    const second = path.join(root, '30002');
    await mkdir(first, { recursive: true });
    await mkdir(second, { recursive: true });
    await registerSession(first, SESSION_ID);
    await assert.rejects(
      registerSession(second, SESSION_ID),
      /禁止跨题复用/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('导入轨迹时保持原始字节并自动登记 session', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-import-'));
  try {
    const task = path.join(root, '30003');
    const source = path.join(root, 'source.jsonl');
    await mkdir(task, { recursive: true });
    const content = `${JSON.stringify({
      type: 'user',
      sessionId: SESSION_ID,
      message: { role: 'user', content: '请实现一项完整且可以验收的新功能' },
    })}\n`;
    await writeFile(source, content, 'utf8');
    const result = await importTrajectory(task, [source]);
    const destination = path.join(task, 'trajectory', 'source.jsonl');
    assert.equal(await readFile(destination, 'utf8'), content);
    assert.equal(await readFile(path.join(task, 'session_id.txt'), 'utf8'), `${SESSION_ID}\n`);
    assert.equal(result.analysis.human_prompt_count, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
