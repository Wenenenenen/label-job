import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MIN_ROUNDS, REQUIRED_DIRECTORIES } from './constants.js';
import { writeEnvironmentSnapshot } from './env.js';
import { ensureDirectory, pathExists, writeJson, writeManifestJson } from './utils.js';

function validateInitInput(input) {
  if (!/^\d+$/u.test(input.taskId)) {
    throw new Error('task_id 必须由数字组成');
  }
  if (!Object.hasOwn(MIN_ROUNDS, input.track)) {
    throw new Error('track 只能是 2d 或 3d');
  }
  if (!Object.hasOwn(MIN_ROUNDS[input.track], input.level)) {
    throw new Error('level 只能是 L1、L2 或 L3');
  }
}

function initialSelfCheck(rounds) {
  const roundItems = Array.from({ length: rounds }, (_, index) => `- [ ] screenshots/round_${index + 1}_screenshot`).join('\n');
  return `# 自检清单

- [ ] 代码可运行，dist 入口已通过 file:// 验证
- [ ] 原始需求 Prompt 与轨迹首轮一致
- [ ] 真实轨迹完整归档，signature 已检查
- [ ] 有效轮次达到任务等级要求
- [ ] 页面功能效果已检查
- [ ] 最终程序效果截图
- [ ] 环境、锁文件和构建说明齐全
- [ ] 未发现常见密钥和私钥泄露

- [ ] manifest.json
- [ ] session_id.txt
- [ ] task/prompt.md
- [ ] task/assets/
- [ ] trajectory/
- [ ] workspace/src/
- [ ] workspace/dist/
- [ ] env/env_snapshot.json
- [ ] env/build.md
${roundItems}
- [ ] screenshots/final_screenshot
- [ ] qc/qc_report.json
- [ ] qc/self_check.md
`;
}

function initialBuildDocument() {
  return `# 构建与运行说明

## 项目说明

请在开发完成后，由制作人填写实际技术栈、依赖版本和构建方式。

## 安装依赖

请填写全新环境中的依赖安装命令；无依赖项目请明确写明“不适用”。

## 构建命令

请填写从 workspace/src 生成 workspace/dist 的完整命令。

## 运行入口

默认入口为：

\`\`\`text
workspace/dist/index.html
\`\`\`

实际入口可以由自动任务配置覆盖，必须验证配置入口可以通过 file:// 直接打开。
`;
}

export async function initializeTask(input) {
  validateInitInput(input);
  const taskDirectory = path.resolve(input.rootDirectory, input.taskId);
  if (await pathExists(taskDirectory)) {
    const entries = await readdir(taskDirectory);
    if (entries.length > 0) {
      throw new Error(`目标目录已存在且不为空：${taskDirectory}`);
    }
  }
  await ensureDirectory(taskDirectory);
  for (const relativeDirectory of REQUIRED_DIRECTORIES) {
    await ensureDirectory(path.join(taskDirectory, relativeDirectory));
  }

  const prompt = input.promptFile
    ? await readFile(path.resolve(input.promptFile), 'utf8')
    : '# 原始需求\n\n请在开始会话前粘贴平台原始题目，禁止使用 AI 改写版本。\n';
  await writeFile(path.join(taskDirectory, 'task', 'prompt.md'), prompt, 'utf8');
  await writeFile(path.join(taskDirectory, 'session_id.txt'), '', 'utf8');
  await writeFile(path.join(taskDirectory, 'env', 'build.md'), initialBuildDocument(), 'utf8');
  await writeFile(
    path.join(taskDirectory, 'qc', 'self_check.md'),
    initialSelfCheck(MIN_ROUNDS[input.track][input.level]),
    'utf8',
  );
  await writeJson(path.join(taskDirectory, 'qc', 'qc_report.json'), {
    task_id: input.taskId,
    result: '',
    qc_by: input.qcBy ?? '',
    qc_at: '',
    summary: '',
    issues: [],
  });

  const manifest = {
    task_id: input.taskId,
    track: input.track,
    req_type: input.reqType ?? '',
    scene: input.scene ?? '',
    level: input.level,
    tech: [],
    rounds: MIN_ROUNDS[input.track][input.level],
    ai_model: 'Claude Opus 5 + Claude Code',
    has_ref_image: false,
    run_entry: 'workspace/dist/index.html',
    repro_cmd: '详见env/build.md',
    author: input.author,
    qc_by: input.qcBy ?? '',
    created_at: new Date().toISOString(),
  };
  await writeManifestJson(path.join(taskDirectory, 'manifest.json'), manifest);
  await writeEnvironmentSnapshot(taskDirectory);
  return { taskDirectory, manifest };
}
