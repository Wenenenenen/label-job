import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeTaskTrajectory } from '../src/trajectory.js';

function line(value) {
  return JSON.stringify(value);
}

test('能够排除工具返回并识别两条人工提示', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-trajectory-'));
  try {
    const directory = path.join(root, '10001', 'trajectory');
    await mkdir(directory, { recursive: true });
    const events = [
      { type: 'user', sessionId: 's1', message: { role: 'user', content: '请创建一个可以直接打开的交互页面' } },
      { type: 'assistant', sessionId: 's1', message: { role: 'assistant', content: [
        { type: 'thinking', thinking: '先规划页面', signature: 'sig-1' },
        { type: 'tool_use', name: 'Write', input: { file_path: 'index.html' } },
      ] } },
      { type: 'user', sessionId: 's1', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 't1', content: '写入完成' },
      ] } },
      { type: 'assistant', sessionId: 's1', message: { role: 'assistant', content: [
        { type: 'text', text: '页面已经完成' },
      ] } },
      { type: 'user', sessionId: 's1', message: { role: 'user', content: '请验证页面并保存一张最终效果截图' } },
      { type: 'assistant', sessionId: 's1', message: { role: 'assistant', content: [
        { type: 'thinking', thinking: '启动浏览器验证', signature: 'sig-2' },
        { type: 'tool_use', name: 'PowerShell', input: { command: 'chrome --screenshot=final.png index.html' } },
        { type: 'tool_use', name: 'Read', input: { file_path: 'final.png' } },
        { type: 'text', text: '验证完成' },
      ] } },
    ];
    await writeFile(path.join(directory, 's1.jsonl'), `${events.map(line).join('\n')}\n`, 'utf8');

    const report = await analyzeTaskTrajectory(path.join(root, '10001'));
    assert.equal(report.line_count, 6);
    assert.equal(report.human_prompt_count, 2);
    assert.equal(report.valid_candidate_rounds, 2);
    assert.deepEqual(report.sessions, ['s1']);
    assert.equal(report.thinking_blocks_with_signature, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('重复短句不能被认定为有效候选轮次', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'label-job-trajectory-'));
  try {
    const directory = path.join(root, '10002', 'trajectory');
    await mkdir(directory, { recursive: true });
    const events = [
      { type: 'user', sessionId: 's2', message: { role: 'user', content: '继续' } },
      { type: 'assistant', sessionId: 's2', message: { role: 'assistant', content: [
        { type: 'thinking', thinking: '继续修改', signature: 'sig' },
        { type: 'tool_use', name: 'Edit', input: {} },
        { type: 'text', text: '完成' },
      ] } },
    ];
    await writeFile(path.join(directory, 's2.jsonl'), `${events.map(line).join('\n')}\n`, 'utf8');
    const report = await analyzeTaskTrajectory(path.join(root, '10002'));
    assert.equal(report.human_prompt_count, 1);
    assert.equal(report.valid_candidate_rounds, 0);
    assert.ok(report.rounds[0].warnings.length > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
