import path from 'node:path';
import { runAutomaticTask } from './auto.js';
import { verifyBrowser } from './browser.js';
import { collectEnvironmentSnapshot, writeEnvironmentSnapshot } from './env.js';
import { initializeTask } from './init.js';
import { cleanQcDirectory, runQc, writeQcReport } from './qc.js';
import { analyzeTaskTrajectory } from './trajectory.js';
import {
  parseOptions,
  printIssues,
  requireOption,
  writeJson,
} from './utils.js';
import { createTaskZip } from './zip.js';
import { startDashboard } from './dashboard.js';
import {
  importTrajectory,
  inspectClaudeEnvironment,
  registerSession,
  startClaude,
} from './workflow.js';

const HELP = `label-job：3D/2D Web 轨迹标注交付自动化工具

用法：
  label-job doctor
  label-job dashboard [--port <端口>] [--no-open]
  label-job auto <任务配置JSON>
  label-job init --task-id <ID> --track <2d|3d> --level <L1|L2|L3> --author <姓名> [选项]
  label-job env <任务目录>
  label-job start <任务目录> [--model <模型标识>] [--dry-run]
  label-job session <任务目录> --id <session-id>
  label-job import-trajectory <任务目录> <轨迹文件...>
  label-job trajectory <任务目录> [--output <JSON文件>] [--json]
  label-job qc <任务目录> [--write] [--json]
  label-job browser <任务目录> [--output <截图相对路径>] [--browser <名称>]
  label-job package <任务目录> [--output <ZIP文件>] [--force]

init 选项：
  --root <目录>          新任务父目录，默认当前目录
  --prompt-file <文件>   平台原始题目文件
  --req-type <类型>      平台需求类型
  --scene <场景>         平台细分场景

说明：
  qc 发现 ERROR 时返回非零状态码。
  package 默认在质检无 ERROR 时才允许打包，--force 可跳过阻断。
`;

function resolveTask(positional) {
  const value = positional[0];
  if (!value) throw new Error('缺少任务目录参数');
  return path.resolve(value);
}

async function commandDoctor() {
  const [environment, claude] = await Promise.all([
    collectEnvironmentSnapshot(),
    inspectClaudeEnvironment(),
  ]);
  console.log(JSON.stringify({ environment, claude }, null, 2));
  if (environment.browser.length === 0
    || !claude.installed
    || !claude.settings_readable
    || !claude.local_proxy_configured) {
    process.exitCode = 2;
  }
}

async function commandDashboard(args) {
  const { options } = parseOptions(args);
  const result = await startDashboard({
    port: options.port ? Number(options.port) : undefined,
    open: !options['no-open'],
  });
  console.log(`可视化控制台已启动：${result.url}`);
  console.log('关闭本窗口会停止控制台，但不会强制关闭已经启动的 Claude 独立窗口。');
}

async function commandAuto(args) {
  const { positional, options } = parseOptions(args);
  const configPath = positional[0];
  if (!configPath) throw new Error('缺少任务配置 JSON 路径');
  const result = await runAutomaticTask(path.resolve(configPath), {
    rework: Boolean(options.rework),
  });
  console.log(`自动作业结束：${result.task_directory}`);
  if (result.zip) console.log(`交付包：${result.zip}`);
  if (result.report.summary.error > 0) process.exitCode = 2;
}

async function commandInit(args) {
  const { options } = parseOptions(args);
  const result = await initializeTask({
    taskId: requireOption(options, 'task-id'),
    track: requireOption(options, 'track').toLocaleLowerCase(),
    level: requireOption(options, 'level').toLocaleUpperCase(),
    author: requireOption(options, 'author'),
    rootDirectory: path.resolve(String(options.root ?? process.cwd())),
    promptFile: options['prompt-file'] ? String(options['prompt-file']) : null,
    reqType: options['req-type'] ? String(options['req-type']) : '',
    scene: options.scene ? String(options.scene) : '',
  });
  console.log(`任务目录创建完成：${result.taskDirectory}`);
  console.log('下一步：填写平台原始需求、manifest 标签和 qc_by，然后启动本题独立 session。');
}

async function commandEnv(args) {
  const { positional } = parseOptions(args);
  const task = resolveTask(positional);
  const result = await writeEnvironmentSnapshot(task);
  console.log(`环境快照已写入：${result.output}`);
}

async function commandTrajectory(args) {
  const { positional, options } = parseOptions(args);
  const task = resolveTask(positional);
  const report = await analyzeTaskTrajectory(task);
  if (options.output) {
    const output = path.resolve(String(options.output));
    await writeJson(output, report);
    console.log(`轨迹报告已写入：${output}`);
  }
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`轨迹文件：${report.files.length}`);
  console.log(`JSONL 事件：${report.line_count}`);
  console.log(`人工提示：${report.human_prompt_count}`);
  console.log(`有效候选轮次：${report.valid_candidate_rounds}`);
  console.log(`session：${report.sessions.join(', ') || '未识别'}`);
  console.log(`thinking/signature：${report.thinking_blocks_with_signature}/${report.thinking_blocks}`);
  for (const round of report.rounds) {
    const mark = round.valid_candidate ? 'PASS' : 'REVIEW';
    console.log(`${mark.padEnd(6, ' ')} 第 ${round.round} 轮：${round.prompt.slice(0, 70)}`);
    for (const warning of round.warnings) {
      console.log(`       - ${warning}`);
    }
  }
}

async function commandStart(args) {
  const { positional, options } = parseOptions(args);
  const task = resolveTask(positional);
  const result = await startClaude(task, {
    model: options.model ? String(options.model) : undefined,
    dryRun: Boolean(options['dry-run']),
  });
  if (result.dry_run) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Claude Code 已退出，状态码：${result.exit_code}`);
  console.log('请导入日志插件产生的真实轨迹；程序将自动登记其中的 session ID。');
  if (result.exit_code !== 0) process.exitCode = result.exit_code ?? 1;
}

async function commandSession(args) {
  const { positional, options } = parseOptions(args);
  const task = resolveTask(positional);
  const result = await registerSession(task, requireOption(options, 'id'));
  console.log(`session 已登记：${result.sessions.join(', ')}`);
}

async function commandImportTrajectory(args) {
  const { positional } = parseOptions(args);
  const task = resolveTask(positional);
  const sources = positional.slice(1);
  const result = await importTrajectory(task, sources);
  for (const item of result.imported) {
    console.log(`${item.status}：${item.destination}`);
  }
  console.log(`识别到 ${result.analysis.sessions.length} 个 session、${result.analysis.human_prompt_count} 条人工提示。`);
}

async function commandQc(args) {
  const { positional, options } = parseOptions(args);
  const task = resolveTask(positional);
  if (options.write) {
    await cleanQcDirectory(task);
    await writeQcReport(task);
  }
  const report = await runQc(task);
  if (options.write) {
    const output = await writeQcReport(task);
    console.log(`质检报告：${output.jsonPath}`);
  }
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printIssues(report.issues);
    console.log(`汇总：${report.summary.error} 个错误，${report.summary.warning} 个警告，${report.summary.pass} 个通过项`);
  }
  if (report.summary.error > 0) {
    process.exitCode = 2;
  }
}

async function commandBrowser(args) {
  const { positional, options } = parseOptions(args);
  const task = resolveTask(positional);
  const result = await verifyBrowser(task, {
    output: options.output ? String(options.output) : undefined,
    browser: options.browser ? String(options.browser) : undefined,
    viewport: options.viewport ? String(options.viewport) : undefined,
    timeout: options.timeout ? Number(options.timeout) : undefined,
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) process.exitCode = 2;
}

async function commandPackage(args) {
  const { positional, options } = parseOptions(args);
  const task = resolveTask(positional);
  if (!options.force) {
    const report = await runQc(task);
    if (report.summary.error > 0) {
      printIssues(report.issues.filter((issue) => issue.level === 'ERROR'));
      throw new Error(`质检存在 ${report.summary.error} 个错误，禁止打包`);
    }
  }
  const output = options.output
    ? path.resolve(String(options.output))
    : `${task}.zip`;
  const zip = await createTaskZip(task, output, { force: Boolean(options.force) });
  console.log(`压缩包生成完成：${zip}`);
}

export async function runCli(args) {
  const [command, ...rest] = args;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return;
  }
  if (command === 'doctor') return await commandDoctor(rest);
  if (command === 'dashboard') return await commandDashboard(rest);
  if (command === 'auto') return await commandAuto(rest);
  if (command === 'init') return await commandInit(rest);
  if (command === 'env') return await commandEnv(rest);
  if (command === 'start') return await commandStart(rest);
  if (command === 'session') return await commandSession(rest);
  if (command === 'import-trajectory') return await commandImportTrajectory(rest);
  if (command === 'trajectory') return await commandTrajectory(rest);
  if (command === 'qc') return await commandQc(rest);
  if (command === 'browser') return await commandBrowser(rest);
  if (command === 'package') return await commandPackage(rest);
  throw new Error(`未知命令：${command}\n\n${HELP}`);
}
