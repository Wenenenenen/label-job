import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  applicationRoot,
  automaticTaskInvocation,
  isPackagedExecutable,
  readApplicationText,
} from '../src/runtime.js';

test('源码模式能够定位程序根目录并读取内嵌候选模板', async () => {
  assert.equal(isPackagedExecutable, false);
  assert.equal(path.basename(applicationRoot), 'label-job');
  const config = JSON.parse(await readApplicationText('task-config.example.json'));
  assert.ok(config.task_id !== undefined);
  const prompt = await readApplicationText('original-prompt.example.md');
  assert.ok(prompt.trim().length > 20);
});

test('源码模式后台任务继续使用 Node CLI 入口', () => {
  const configPath = path.join(applicationRoot, 'jobs', '10001', 'task-config.json');
  const invocation = automaticTaskInvocation(configPath);
  assert.equal(invocation.command, process.execPath);
  assert.deepEqual(invocation.args, [
    path.join(applicationRoot, 'bin', 'label-job.js'),
    'auto',
    configPath,
  ]);
});
