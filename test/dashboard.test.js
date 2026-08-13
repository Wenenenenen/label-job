import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dashboardActionFromOutput, startDashboard } from '../src/dashboard.js';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const jobsDirectory = path.resolve(testDirectory, '..', 'jobs');

test('网页控制台能够识别最新的人工确认动作', () => {
  const output = [
    '请确认第 1 轮 Prompt 已经在 Claude 窗口中发送',
    '请确认第 1 轮 Claude 已经执行完成',
    '确认第 1 轮 Claude 窗口截图内容正确后',
  ].join('\n');
  assert.equal(dashboardActionFromOutput(output), 'screenshot_confirmed');
});

test('全部轮次确认直接识别为网页 Y/N 按钮', () => {
  const output = '当前已人工确认 5 轮，是否全部轮次已经完成\n请输入 Y 或 N 后按回车 > ';
  assert.equal(dashboardActionFromOutput(output), 'rounds_complete');
});

test('无法自动确定入口时识别为网页填写动作', () => {
  const output = '请输入相对于当前构建目录的 HTML 入口文件名 > ';
  assert.equal(dashboardActionFromOutput(output), 'entry_file');
});

test('网页控制台能够启动、返回任务列表且前端脚本语法有效', async () => {
  const { server, url } = await startDashboard({ port: 0, open: false });
  const taskId = String(Date.now());
  const profileDirectory = path.join(jobsDirectory, taskId);
  try {
    const html = await (await fetch(url)).text();
    const script = /<script>([\s\S]*?)<\/script>/u.exec(html)?.[1];
    assert.ok(script);
    assert.doesNotThrow(() => new Function(script));
    assert.match(html, /grid-template-columns:minmax\(0,1fr\)/u);
    assert.match(html, /<details class="logs-panel"'\+logOpen/u);
    assert.match(html, /delivery_complete\|\|task\.zip_exists/u);
    const data = await (await fetch(`${url}/api/tasks`)).json();
    assert.ok(Array.isArray(data.tasks));

    const createRequest = fetch(`${url}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task_id: taskId }),
    });
    const concurrentLists = Array.from({ length: 20 }, () => fetch(`${url}/api/tasks`));
    const [created, ...listed] = await Promise.all([createRequest, ...concurrentLists]);
    assert.equal(created.status, 201);
    assert.ok(listed.every((response) => response.status === 200));
    const detail = await (await fetch(`${url}/api/tasks/${taskId}/detail`)).json();
    assert.equal(String(detail.config.task_id), taskId);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await rm(profileDirectory, { recursive: true, force: true });
  }
});
