import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MIN_ROUNDS } from './constants.js';
import { countConfirmedRoundScreenshots } from './rounds.js';
import { findInstalledBrowsers } from './env.js';
import {
  applicationRoot,
  automaticTaskInvocation,
  readApplicationText,
} from './runtime.js';
import { pathExists, readJson, writeJson } from './utils.js';

const toolRoot = applicationRoot;
const jobsRoot = path.join(toolRoot, 'jobs');
const legacyConfigPath = path.join(toolRoot, 'task-config.json');
const legacyPromptPath = path.join(toolRoot, 'original-prompt.md');
const REWORK_STATE_FILE = 'rework-state.json';
const activeTasks = new Map();
const creatingProfiles = new Map();

const ACTIONS = Object.freeze({
  entry_file: { label: '填写实际 HTML 入口', input: null },
  prompt_sent: { label: '确认 Prompt 已发送', input: '\n' },
  claude_done: { label: '确认 Claude 已执行完成', input: '\n' },
  screenshot_confirmed: { label: '确认截图已保存', input: '\n' },
  page_viewed: { label: '确认页面已查看', input: '\n' },
  rounds_complete: { label: '确认是否完成全部轮次', input: null },
  claude_closed: { label: '确认 Claude 窗口已关闭', input: '\n' },
  final_screenshot: { label: '确认最终程序截图', input: '\n' },
});

export function dashboardActionFromOutput(output) {
  const patterns = [
    ['entry_file', /请输入相对于当前构建目录的 HTML 入口文件名/gu],
    ['final_screenshot', /确认最终程序截图内容正确后/gu],
    ['claude_closed', /全部轮次已确认，请关闭 Claude 独立窗口/gu],
    ['rounds_complete', /是否全部轮次已经完成[\s\S]*?请输入 Y 或 N/gu],
    ['page_viewed', /请确认第 \d+ 轮页面效果已经查看完成/gu],
    ['screenshot_confirmed', /确认第 \d+ 轮 Claude 窗口截图内容正确后/gu],
    ['claude_done', /请确认第 \d+ 轮 Claude 已经执行完成/gu],
    ['prompt_sent', /请确认第 \d+ 轮 Prompt 已经在 Claude 窗口中发送/gu],
  ];
  let selected = null;
  for (const [action, regex] of patterns) {
    const matches = [...output.matchAll(regex)];
    const latest = matches.at(-1);
    if (latest && (!selected || latest.index > selected.index)) {
      selected = { action, index: latest.index };
    }
  }
  return selected?.action ?? null;
}

async function importLegacyProfile() {
  if (!await pathExists(legacyConfigPath)) return null;
  const config = await readJson(legacyConfigPath);
  const taskId = String(config.task_id ?? '');
  if (!/^\d+$/u.test(taskId)) return null;
  const profileDirectory = path.join(jobsRoot, taskId);
  if (await pathExists(profileDirectory)) return taskId;

  await mkdir(profileDirectory, { recursive: false });
  if (!path.isAbsolute(String(config.task_root ?? ''))) {
    config.task_root = path.resolve(toolRoot, String(config.task_root ?? '.'));
  }
  if (String(config.assets_directory ?? '').trim() !== ''
    && !path.isAbsolute(String(config.assets_directory))) {
    config.assets_directory = path.resolve(toolRoot, String(config.assets_directory));
  }
  config.prompt_file = 'original-prompt.md';
  if (config.automation && typeof config.automation === 'object') {
    delete config.automation.capture_claude_window;
  }
  await writeJson(path.join(profileDirectory, 'task-config.json'), config);
  const prompt = await pathExists(legacyPromptPath)
    ? await readFile(legacyPromptPath, 'utf8')
    : await readApplicationText('original-prompt.example.md');
  await writeFile(path.join(profileDirectory, 'original-prompt.md'), prompt, 'utf8');
  return taskId;
}

function publicRuntime(runtime) {
  if (!runtime) return null;
  return {
    running: runtime.running,
    pid: runtime.child?.pid ?? null,
    action: runtime.action,
    action_label: runtime.action ? ACTIONS[runtime.action]?.label : null,
    phase: runtime.phase,
    exit_code: runtime.exitCode,
    error: runtime.error,
    logs: runtime.logs.slice(-30000),
    instruction: runtime.instruction,
    delivery_complete: runtime.deliveryComplete,
    rework: runtime.rework,
    started_at: runtime.startedAt,
  };
}

async function listProfileIds() {
  await mkdir(jobsRoot, { recursive: true });
  const entries = await readdir(jobsRoot, { withFileTypes: true });
  const ids = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/u.test(entry.name)) continue;
    const profileDirectory = path.join(jobsRoot, entry.name);
    if (await pathExists(path.join(profileDirectory, 'task-config.json'))
      && await pathExists(path.join(profileDirectory, 'original-prompt.md'))) {
      ids.push(entry.name);
    }
  }
  return ids.sort();
}

async function taskSummary(taskId) {
  const profileDirectory = path.join(jobsRoot, taskId);
  const configPath = path.join(profileDirectory, 'task-config.json');
  const promptPath = path.join(profileDirectory, 'original-prompt.md');
  const reworkStatePath = path.join(profileDirectory, REWORK_STATE_FILE);
  const config = await readJson(configPath);
  const configMetadata = await stat(configPath);
  const createdAtMilliseconds = configMetadata.birthtimeMs || configMetadata.ctimeMs || configMetadata.mtimeMs;
  const taskRoot = path.isAbsolute(config.task_root)
    ? config.task_root
    : path.resolve(profileDirectory, config.task_root);
  const taskDirectory = path.join(taskRoot, String(config.task_id));
  const rounds = await pathExists(taskDirectory)
    ? await countConfirmedRoundScreenshots(taskDirectory)
    : 0;
  const minimum = MIN_ROUNDS[config.track]?.[config.level] ?? null;
  return {
    task_id: taskId,
    track: config.track,
    level: config.level,
    scene: config.scene,
    author: config.author,
    created_at: new Date(createdAtMilliseconds).toISOString(),
    rounds,
    minimum_rounds: minimum,
    task_directory: taskDirectory,
    task_exists: await pathExists(taskDirectory),
    zip_exists: await pathExists(`${taskDirectory}.zip`),
    rework_pending: await pathExists(reworkStatePath),
    prompt_ready: await pathExists(promptPath),
    runtime: publicRuntime(activeTasks.get(taskId)),
  };
}

export async function listDashboardTasks() {
  const ids = await listProfileIds();
  const tasks = await Promise.all(ids.map((id) => taskSummary(id)));
  return tasks.sort((first, second) => {
    const timeDifference = Date.parse(second.created_at) - Date.parse(first.created_at);
    if (timeDifference !== 0) return timeDifference;
    return second.task_id.localeCompare(first.task_id, 'zh-CN', { numeric: true });
  });
}

async function createDashboardTaskCore(taskId) {
  if (!/^\d+$/u.test(String(taskId))) throw new Error('任务 ID 必须全部由数字组成');
  const profileDirectory = path.join(jobsRoot, String(taskId));
  const configPath = path.join(profileDirectory, 'task-config.json');
  const promptPath = path.join(profileDirectory, 'original-prompt.md');
  if (await pathExists(profileDirectory)) {
    if (await pathExists(configPath) && await pathExists(promptPath)) {
      throw new Error(`任务配置已经存在：${taskId}`);
    }
    const config = JSON.parse(await readApplicationText('task-config.example.json'));
    config.task_id = String(taskId);
    config.prompt_file = 'original-prompt.md';
    config.build = { type: 'auto', entry: '', seed: null };
    config.automation = { open_page_after_round: true, package_when_passed: true };
    if (!await pathExists(promptPath)) {
      await writeFile(promptPath, await readApplicationText('original-prompt.example.md'), 'utf8');
    }
    if (!await pathExists(configPath)) await writeJson(configPath, config);
    return await taskSummary(String(taskId));
  }

  const temporaryDirectory = path.join(jobsRoot, `.creating-${taskId}-${randomUUID()}`);
  await mkdir(temporaryDirectory, { recursive: false });
  try {
    const config = JSON.parse(await readApplicationText('task-config.example.json'));
    config.task_id = String(taskId);
    config.prompt_file = 'original-prompt.md';
    config.build = { type: 'auto', entry: '', seed: null };
    config.automation = { open_page_after_round: true, package_when_passed: true };
    await writeJson(path.join(temporaryDirectory, 'task-config.json'), config);
    await writeFile(
      path.join(temporaryDirectory, 'original-prompt.md'),
      await readApplicationText('original-prompt.example.md'),
      'utf8',
    );
    await rename(temporaryDirectory, profileDirectory);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {});
  }
  return await taskSummary(String(taskId));
}

export async function createDashboardTask(taskId) {
  const normalized = String(taskId);
  if (creatingProfiles.has(normalized)) return await creatingProfiles.get(normalized);
  const promise = createDashboardTaskCore(normalized);
  creatingProfiles.set(normalized, promise);
  try {
    return await promise;
  } finally {
    creatingProfiles.delete(normalized);
  }
}

async function taskDetail(taskId) {
  const profileDirectory = path.join(jobsRoot, taskId);
  if (!await pathExists(profileDirectory)) throw new Error(`任务配置不存在：${taskId}`);
  return {
    config: await readJson(path.join(profileDirectory, 'task-config.json')),
    prompt: await readFile(path.join(profileDirectory, 'original-prompt.md'), 'utf8'),
  };
}

async function saveTaskDetail(taskId, body) {
  const runtime = activeTasks.get(taskId);
  if (runtime?.running) throw new Error('任务运行期间不能修改配置和原始 Prompt');
  if (!body.config || String(body.config.task_id) !== taskId) {
    throw new Error('配置中的 task_id 必须与当前任务一致');
  }
  const profileDirectory = path.join(jobsRoot, taskId);
  body.config.prompt_file = 'original-prompt.md';
  body.config.build ??= { type: 'auto', entry: '', seed: null };
  await writeJson(path.join(profileDirectory, 'task-config.json'), body.config);
  await writeFile(path.join(profileDirectory, 'original-prompt.md'), String(body.prompt ?? ''), 'utf8');
  return await taskDetail(taskId);
}

async function startTask(taskId, options = {}) {
  const existing = activeTasks.get(taskId);
  if (existing?.running) throw new Error('该任务已经在运行');
  const profileDirectory = path.join(jobsRoot, taskId);
  const configPath = path.join(profileDirectory, 'task-config.json');
  const reworkStatePath = path.join(profileDirectory, REWORK_STATE_FILE);
  const pendingRework = await pathExists(reworkStatePath);
  const rework = options.rework === true || pendingRework;
  if (options.rework === true) {
    const summary = await taskSummary(taskId);
    if (!summary.zip_exists || summary.rework_pending) {
      throw new Error(summary.rework_pending ? '该任务已经处于返修状态' : '只有已生成交付包的任务才能返修');
    }
    await writeJson(reworkStatePath, {
      task_id: taskId,
      started_at: new Date().toISOString(),
      previous_zip: `${summary.task_directory}.zip`,
    });
  }
  const invocation = automaticTaskInvocation(configPath);
  if (rework) invocation.args.push('--rework');
  const child = spawn(invocation.command, invocation.args, {
    cwd: toolRoot,
    env: { ...process.env, LABEL_JOB_WEB_CONTROL: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const runtime = {
    child,
    running: true,
    action: null,
    phase: rework ? '正在启动返修' : '正在启动任务',
    exitCode: null,
    error: null,
    logs: '',
    actionBuffer: '',
    instruction: '',
    deliveryComplete: false,
    rework,
    startedAt: new Date().toISOString(),
  };
  activeTasks.set(taskId, runtime);
  const collect = (chunk) => {
    const text = chunk.toString('utf8');
    runtime.logs = `${runtime.logs}${text}`.slice(-100000);
    runtime.actionBuffer = `${runtime.actionBuffer}${text}`.slice(-30000);
    const recentOutput = runtime.actionBuffer;
    const deliveryComplete = /正式 ZIP 已生成/u.test(text);
    const action = dashboardActionFromOutput(recentOutput);
    if (deliveryComplete) {
      runtime.deliveryComplete = true;
      runtime.action = null;
      runtime.instruction = '';
      runtime.phase = '交付包已生成';
    } else if (action) {
      runtime.action = action;
      runtime.phase = ACTIONS[action].label;
    } else if (/开始最终收尾/u.test(text)) {
      runtime.phase = '正在执行最终收尾';
    }
    const screenshotPath = [...recentOutput.matchAll(/截图请保存为：([^\r\n]+)/gu)].at(-1)?.[1];
    if (screenshotPath) runtime.instruction = `请保存截图：${screenshotPath.trim()}`;
    if (/页面已自动打开/u.test(text)) runtime.instruction = '请在自动打开的程序窗口中检查实际效果';
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('error', (error) => {
    runtime.running = false;
    runtime.error = error.message;
    runtime.phase = '启动失败';
  });
  child.on('exit', (code) => {
    runtime.running = false;
    runtime.action = null;
    runtime.exitCode = code;
    runtime.phase = code === 0
      ? (runtime.rework ? '返修已完成' : '任务已完成')
      : (runtime.rework ? '返修未完成' : '任务未完成');
  });
  return publicRuntime(runtime);
}

function submitAction(taskId, action, value) {
  const runtime = activeTasks.get(taskId);
  if (!runtime?.running) throw new Error('任务当前没有运行');
  if (runtime.action !== action) {
    throw new Error(`当前等待的是：${runtime.action ? ACTIONS[runtime.action].label : '后台处理'}`);
  }
  let input = ACTIONS[action]?.input;
  if (action === 'entry_file') {
    const entry = String(value ?? '').trim();
    if (entry === '') throw new Error('请填写 HTML 入口文件名');
    input = `${entry}\n`;
  }
  if (action === 'rounds_complete') {
    const normalized = String(value ?? '').trim().toLocaleUpperCase();
    if (!['Y', 'N'].includes(normalized)) throw new Error('请选择 Y 或 N');
    input = `${normalized}\n`;
  }
  runtime.action = null;
  runtime.phase = '后台处理中';
  runtime.instruction = '';
  runtime.actionBuffer = '';
  runtime.child.stdin.write(input);
  return publicRuntime(runtime);
}

async function readRequestJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? {} : JSON.parse(text);
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(value));
}

async function apiRouter(request, response, url) {
  if (request.method === 'GET' && url.pathname === '/api/tasks') {
    return sendJson(response, 200, { tasks: await listDashboardTasks() });
  }
  if (request.method === 'POST' && url.pathname === '/api/tasks') {
    const body = await readRequestJson(request);
    return sendJson(response, 201, await createDashboardTask(String(body.task_id ?? '')));
  }
  const match = /^\/api\/tasks\/(\d+)(?:\/(detail|start|action))?$/u.exec(url.pathname);
  if (!match) return false;
  const [, taskId, operation] = match;
  if (request.method === 'GET' && operation === 'detail') {
    return sendJson(response, 200, await taskDetail(taskId));
  }
  if (request.method === 'PUT' && operation === 'detail') {
    return sendJson(response, 200, await saveTaskDetail(taskId, await readRequestJson(request)));
  }
  if (request.method === 'POST' && operation === 'start') {
    const body = await readRequestJson(request);
    return sendJson(response, 200, await startTask(taskId, {
      rework: body.mode === 'rework',
    }));
  }
  if (request.method === 'POST' && operation === 'action') {
    const body = await readRequestJson(request);
    return sendJson(response, 200, submitAction(taskId, String(body.action ?? ''), body.value));
  }
  return false;
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>2D/3D 标注任务控制台</title>
  <style>
    :root{color-scheme:light;--bg:#f3f7fc;--panel:#ffffff;--line:#d8e2ef;--text:#1e293b;--muted:#64748b;--blue:#2563eb;--blue-soft:#eaf2ff;--green:#16a34a;--green-soft:#eaf8ef;--amber:#f59e0b;--shadow:0 12px 36px #4f6f9517}*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 10% 0,#dcecff 0,transparent 34%),linear-gradient(180deg,#f8fbff,var(--bg));color:var(--text);font:14px/1.5 "Microsoft YaHei",sans-serif;min-height:100vh}header{position:sticky;top:0;z-index:5;display:flex;align-items:center;justify-content:space-between;padding:18px 28px;border-bottom:1px solid #dbe5f1;background:#ffffffdc;backdrop-filter:blur(16px);box-shadow:0 4px 18px #64748b12}h1{font-size:20px;margin:0;color:#183153}button{border:1px solid var(--line);background:#fff;color:var(--text);border-radius:9px;padding:9px 14px;cursor:pointer;box-shadow:0 2px 8px #64748b10}button:hover{border-color:var(--blue);color:var(--blue)}button:disabled{cursor:default;opacity:.82}button.primary{background:var(--blue);color:#fff;border-color:var(--blue);font-weight:700}button.good{background:var(--green-soft);color:#14743a;border-color:#b9e7c8}button.warn{background:#fff7df;color:#8a5a00;border-color:#f8d98d}.layout{padding:24px 28px}.toolbar{display:flex;gap:10px;margin-bottom:18px}.delivered-shelf{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:16px}.delivered-shelf:empty{display:none}.compact-task{width:auto;min-width:92px;height:72px;padding:8px 16px;border-radius:14px;border:1px solid #bcd5fb;background:linear-gradient(145deg,#fff,#eaf3ff);color:#174ea6;font-size:15px;font-weight:800;white-space:nowrap;overflow:visible;text-overflow:clip;box-shadow:var(--shadow)}.compact-task:hover{transform:translateY(-1px);color:#174ea6}.grid{display:grid;grid-template-columns:minmax(0,1fr);gap:16px}.card{width:100%;background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:18px;box-shadow:var(--shadow)}.title{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}.id{font-size:22px;font-weight:800;color:#17375e}.badge{padding:3px 9px;border-radius:99px;background:var(--blue-soft);color:var(--blue)}.meta{color:var(--muted);margin:8px 0 14px}.progress{height:7px;background:#e8eef6;border-radius:99px;overflow:hidden}.progress i{display:block;height:100%;background:linear-gradient(90deg,#3b82f6,#22c55e)}.phase{margin:14px 0;padding:11px 12px;border-left:3px solid var(--blue);background:#f5f9ff;color:#334155}.actions{display:flex;flex-wrap:wrap;gap:8px}.logs-panel{margin-top:12px}.logs-panel summary{cursor:pointer;color:var(--blue);font-weight:600}.logs{margin-top:12px;padding:10px;max-height:240px;overflow:auto;white-space:pre-wrap;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;color:#475569;font:12px/1.5 Consolas,monospace}dialog{width:min(820px,92vw);border:1px solid var(--line);border-radius:15px;background:var(--panel);color:var(--text);padding:20px;box-shadow:0 24px 70px #33415535}dialog::backdrop{background:#64748b4d;backdrop-filter:blur(2px)}label{display:block;color:var(--muted);margin:12px 0 5px}input,textarea{width:100%;background:#fbfdff;color:var(--text);border:1px solid var(--line);border-radius:8px;padding:10px}input:focus,textarea:focus{outline:2px solid #93c5fd;border-color:var(--blue)}textarea{min-height:180px;font-family:Consolas,monospace}.modal-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}.empty{padding:60px;text-align:center;color:var(--muted)}
  </style>
</head>
<body>
<header><h1>2D/3D 标注任务控制台</h1><span id="clock"></span></header>
<main class="layout"><div class="toolbar"><button class="primary" onclick="newTask()">新建任务</button><button onclick="loadTasks()">刷新状态</button></div><section id="deliveredShelf" class="delivered-shelf"></section><section id="grid" class="grid"></section></main>
<dialog id="editor"><h2 id="editorTitle">任务配置</h2><label>task-config.json</label><textarea id="configText"></textarea><label>平台原始 Prompt</label><textarea id="promptText"></textarea><div class="modal-actions"><button onclick="editor.close()">取消</button><button class="primary" onclick="saveEditor()">保存</button></div></dialog>
<script>
let tasks=[];let editingId=null;let renderSignature='';const collapsedLogs=new Set();const collapsedTasks=new Set(JSON.parse(localStorage.getItem('label-job-collapsed-delivered')||'[]').map(String));const deliveredShelf=document.querySelector('#deliveredShelf');const grid=document.querySelector('#grid');const editor=document.querySelector('#editor');
async function api(url,options={}){const response=await fetch(url,{headers:{'Content-Type':'application/json'},...options});const data=await response.json();if(!response.ok)throw new Error(data.error||'请求失败');return data}
function escapeHtml(value){return String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]))}
function actionButtons(task){const runtime=task.runtime;let buttons;if(isDelivered(task))buttons='<button class="good" disabled>交付包已生成</button><button class="warn" onclick="reworkTask('+task.task_id+')">返修</button>';else if(!runtime?.running)buttons='<button class="good" onclick="startTask('+task.task_id+')">'+(task.rework_pending?'启动 / 恢复返修':'启动 / 恢复任务')+'</button><button onclick="editTask('+task.task_id+')">编辑配置与 Prompt</button>';else if(!runtime.action)buttons='<button disabled>后台处理中…</button>';else if(runtime.action==='entry_file')buttons='<input id="entry-'+task.task_id+'" placeholder="例如 pages/main.html" style="flex:1;min-width:190px"><button class="primary" onclick="submitEntry('+task.task_id+')">确认入口</button>';else if(runtime.action==='rounds_complete')buttons='<button class="good" onclick="act('+task.task_id+',&quot;rounds_complete&quot;,&quot;Y&quot;)">Y，全部完成</button><button class="warn" onclick="act('+task.task_id+',&quot;rounds_complete&quot;,&quot;N&quot;)">N，继续下一轮</button>';else buttons='<button class="primary" onclick="act('+task.task_id+',&quot;'+runtime.action+'&quot;)">'+escapeHtml(runtime.action_label)+'</button>';return buttons+'<button onclick="collapseTask('+task.task_id+')">收起</button>'}
function rememberLogState(event,id){if(event.target.open)collapsedLogs.delete(String(id));else collapsedLogs.add(String(id))}
function saveCollapsedTasks(){localStorage.setItem('label-job-collapsed-delivered',JSON.stringify([...collapsedTasks]))}
function collapseTask(id){collapsedTasks.add(String(id));saveCollapsedTasks();render()}
function expandTask(id){collapsedTasks.delete(String(id));saveCollapsedTasks();render()}
function isDelivered(task){return Boolean(task.runtime?.delivery_complete||(!task.rework_pending&&!task.runtime?.running&&task.zip_exists))}
function render(){if(!tasks.length){deliveredShelf.innerHTML='';grid.innerHTML='<div class="empty">暂无任务，点击“新建任务”开始。</div>';return}const compactTasks=tasks.filter(task=>collapsedTasks.has(String(task.task_id)));deliveredShelf.innerHTML=compactTasks.map(task=>'<button class="compact-task" onclick="expandTask('+task.task_id+')" title="点击展开任务 '+escapeHtml(task.task_id)+'">'+escapeHtml(task.task_id)+'</button>').join('');const visibleTasks=tasks.filter(task=>!compactTasks.includes(task));grid.innerHTML=visibleTasks.map(task=>{const runtime=task.runtime;const percent=task.minimum_rounds?Math.min(100,task.rounds/task.minimum_rounds*100):0;const logs=runtime?.logs||'暂无运行日志';const logOpen=collapsedLogs.has(String(task.task_id))?'':' open';const delivered=isDelivered(task);const reworking=task.rework_pending||runtime?.rework;return '<article class="card"><div class="title"><div><div class="id">'+escapeHtml(task.task_id)+'</div><div class="meta">'+escapeHtml((task.track||'').toUpperCase())+' · '+escapeHtml(task.level)+' · '+escapeHtml(task.scene||'未填写场景')+'</div></div><span class="badge">'+(delivered?'已交付':reworking?'返修中':runtime?.running?'运行中':'待启动')+'</span></div><div>轮次 '+task.rounds+' / '+(task.minimum_rounds??'-')+'</div><div class="progress"><i style="width:'+percent+'%"></i></div><div class="phase">'+escapeHtml(delivered?'交付包已生成':runtime?.phase||(reworking?'等待恢复返修':'等待启动'))+(runtime?.instruction&&!delivered?'<br><small>'+escapeHtml(runtime.instruction)+'</small>':'')+'</div><div class="actions">'+actionButtons(task)+'</div><details class="logs-panel"'+logOpen+' ontoggle="rememberLogState(event,'+task.task_id+')"><summary>运行日志</summary><div class="logs">'+escapeHtml(logs)+'</div></details></article>'}).join('')}
async function loadTasks(){try{const next=(await api('/api/tasks')).tasks;tasks=next;const signature=JSON.stringify(next);if(signature!==renderSignature&&!editor.open&&!document.querySelector('.actions input:focus')){render();renderSignature=signature}}catch(error){alert(error.message)}}
async function startTask(id,mode){try{await api('/api/tasks/'+id+'/start',{method:'POST',body:JSON.stringify(mode?{mode}:{})});await loadTasks()}catch(error){alert(error.message)}}
async function reworkTask(id){if(!confirm('确认对任务 '+id+' 发起返修？程序会恢复原 Claude session，并在新质检通过后更新正式 ZIP。'))return;collapsedTasks.delete(String(id));saveCollapsedTasks();await startTask(id,'rework')}
async function act(id,action,value){try{await api('/api/tasks/'+id+'/action',{method:'POST',body:JSON.stringify({action,value})});await loadTasks()}catch(error){alert(error.message)}}
async function submitEntry(id){const input=document.querySelector('#entry-'+id);await act(id,'entry_file',input?.value)}
async function newTask(){const id=prompt('请输入平台分包 ID');if(!id)return;try{await api('/api/tasks',{method:'POST',body:JSON.stringify({task_id:id.trim()})});await loadTasks();await editTask(id.trim())}catch(error){alert(error.message)}}
async function editTask(id){try{const detail=await api('/api/tasks/'+id+'/detail');editingId=id;document.querySelector('#editorTitle').textContent='任务 '+id+' 配置';document.querySelector('#configText').value=JSON.stringify(detail.config,null,2);document.querySelector('#promptText').value=detail.prompt;editor.showModal()}catch(error){alert(error.message)}}
async function saveEditor(){try{const config=JSON.parse(document.querySelector('#configText').value);const prompt=document.querySelector('#promptText').value;await api('/api/tasks/'+editingId+'/detail',{method:'PUT',body:JSON.stringify({config,prompt})});editor.close();await loadTasks()}catch(error){alert(error.message)}}
setInterval(loadTasks,1500);setInterval(()=>document.querySelector('#clock').textContent=new Date().toLocaleTimeString('zh-CN'),1000);loadTasks();
</script>
</body></html>`;

export async function startDashboard(options = {}) {
  await mkdir(jobsRoot, { recursive: true });
  await importLegacyProfile();
  const host = options.host ?? '127.0.0.1';
  const port = Number(options.port ?? 41739);
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, `http://${request.headers.host ?? `${host}:${port}`}`);
      if (url.pathname.startsWith('/api/')) {
        const handled = await apiRouter(request, response, url);
        if (handled !== false) return;
        return sendJson(response, 404, { error: '接口不存在' });
      }
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(DASHBOARD_HTML);
    } catch (error) {
      sendJson(response, 400, { error: error.message });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `http://${host}:${actualPort}`;
  if (options.open !== false) {
    const browser = (await findInstalledBrowsers())[0];
    if (browser) {
      const child = spawn(browser.executable, [`--app=${url}`, '--no-first-run'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
    }
  }
  return { server, url };
}
