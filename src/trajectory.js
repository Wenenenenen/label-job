import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import {
  MUTATION_TOOL_NAMES,
  SHELL_TOOL_NAMES,
  TRIVIAL_PROMPT_PATTERNS,
} from './constants.js';
import { normalizeText } from './utils.js';

function createRound(number, eventNumber, event) {
  const prompt = normalizeText(event.message.content);
  return {
    round: number,
    start_event: eventNumber,
    timestamp: event.timestamp ?? null,
    prompt,
    prompt_chars: [...prompt].length,
    thinking_blocks: 0,
    signed_thinking_blocks: 0,
    assistant_text_blocks: 0,
    tool_results: 0,
    tool_uses: {},
    attachments: 0,
    file_snapshots: 0,
    file_deltas: 0,
    direct_mutation: false,
    possible_shell_mutation: false,
    browser_launch: false,
    image_read: false,
    valid_candidate: false,
    warnings: [],
  };
}

function commandFromToolInput(input) {
  if (!input || typeof input !== 'object') return '';
  return normalizeText(input.command ?? input.cmd ?? input.script ?? '');
}

function inspectTool(round, content) {
  const name = String(content.name ?? '未知工具');
  round.tool_uses[name] = (round.tool_uses[name] ?? 0) + 1;

  if (MUTATION_TOOL_NAMES.has(name)) {
    round.direct_mutation = true;
  }

  const command = commandFromToolInput(content.input);
  if (SHELL_TOOL_NAMES.has(name) && command) {
    if (/(?:Set-Content|Add-Content|Copy-Item|Move-Item|New-Item|apply_patch|\btee\b|\bsed\s+-i\b|\bcp\b|\bmv\b|(?:^|\s)(?:>|>>))/iu.test(command)) {
      round.possible_shell_mutation = true;
    }
    if (/(?:chrome|msedge|playwright|Start-Process|open\s+.*\.html|xdg-open)/iu.test(command)) {
      round.browser_launch = true;
    }
  }

  if (name === 'Read') {
    const filePath = String(content.input?.file_path ?? content.input?.path ?? '');
    if (/\.(?:png|jpe?g|webp|gif)$/iu.test(filePath)) {
      round.image_read = true;
    }
  }
}

function inspectMessage(round, event) {
  const contentList = Array.isArray(event.message?.content)
    ? event.message.content
    : [];
  for (const content of contentList) {
    if (!content || typeof content !== 'object') continue;
    if (content.type === 'thinking') {
      round.thinking_blocks += 1;
      if (typeof content.signature === 'string' && content.signature.length > 0) {
        round.signed_thinking_blocks += 1;
      }
    }
    if (content.type === 'text' && event.message?.role === 'assistant') {
      round.assistant_text_blocks += 1;
    }
    if (content.type === 'tool_result') {
      round.tool_results += 1;
    }
    if (content.type === 'tool_use') {
      inspectTool(round, content);
    }
  }
}

function finalizeRound(round, seenPrompts) {
  if (!round) return;
  const normalizedPrompt = round.prompt.toLocaleLowerCase('zh-CN');
  if (round.prompt_chars < 10) {
    round.warnings.push('人工提示少于 10 个字符');
  }
  if (TRIVIAL_PROMPT_PATTERNS.some((pattern) => pattern.test(round.prompt))) {
    round.warnings.push('人工提示疑似属于无实质内容的短句');
  }
  if (seenPrompts.has(normalizedPrompt)) {
    round.warnings.push('人工提示与前序轮次完全重复');
  }
  seenPrompts.add(normalizedPrompt);

  const hasPlanAndTools = round.signed_thinking_blocks > 0
    && Object.keys(round.tool_uses).length > 0;
  const hasMaterialEvidence = round.direct_mutation
    || round.possible_shell_mutation
    || (round.browser_launch && round.image_read);
  round.valid_candidate = round.prompt_chars >= 10
    && round.assistant_text_blocks > 0
    && hasPlanAndTools
    && hasMaterialEvidence
    && round.warnings.length === 0;

  if (!hasPlanAndTools) {
    round.warnings.push('缺少带签名规划或工具调用');
  }
  if (!hasMaterialEvidence) {
    round.warnings.push('未识别到代码修改或完整运行截图证据');
  }
}

export async function findTrajectoryFiles(taskDirectory) {
  const trajectoryDirectory = path.join(taskDirectory, 'trajectory');
  let entries;
  try {
    entries = await readdir(trajectoryDirectory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && /\.jsonl?$/iu.test(entry.name))
    .map((entry) => path.join(trajectoryDirectory, entry.name))
    .sort((left, right) => left.localeCompare(right, 'zh-CN'));
}

export async function analyzeTrajectoryFiles(files) {
  const report = {
    files: files.map((file) => path.resolve(file)),
    line_count: 0,
    parse_errors: [],
    event_types: {},
    sessions: [],
    cwd: [],
    models: [],
    claude_code_versions: [],
    first_timestamp: null,
    last_timestamp: null,
    thinking_blocks: 0,
    thinking_blocks_with_signature: 0,
    content_blocks_with_signature: 0,
    rounds: [],
  };
  const sessions = new Set();
  const cwdSet = new Set();
  const modelSet = new Set();
  const versionSet = new Set();
  const seenPrompts = new Set();
  let currentRound = null;

  for (const file of files) {
    const input = createReadStream(file, { encoding: 'utf8' });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    let fileLine = 0;
    for await (const rawLine of lines) {
      fileLine += 1;
      if (rawLine.trim() === '') continue;
      report.line_count += 1;
      let event;
      try {
        event = JSON.parse(rawLine.replace(/^\uFEFF/u, ''));
      } catch (error) {
        report.parse_errors.push({ file, line: fileLine, message: error.message });
        continue;
      }

      const eventType = String(event.type ?? 'unknown');
      report.event_types[eventType] = (report.event_types[eventType] ?? 0) + 1;
      if (event.sessionId) sessions.add(String(event.sessionId));
      if (event.session_id) sessions.add(String(event.session_id));
      if (event.cwd) cwdSet.add(String(event.cwd));
      if (event.version) versionSet.add(String(event.version));
      if (event.message?.model) modelSet.add(String(event.message.model));
      if (event.timestamp) {
        if (report.first_timestamp === null) report.first_timestamp = event.timestamp;
        report.last_timestamp = event.timestamp;
      }

      const isHumanPrompt = event.type === 'user'
        && event.message
        && typeof event.message.content === 'string';
      if (isHumanPrompt) {
        finalizeRound(currentRound, seenPrompts);
        currentRound = createRound(
          report.rounds.length + 1,
          report.line_count,
          event,
        );
        report.rounds.push(currentRound);
      }

      if (currentRound) {
        if (event.type === 'attachment') currentRound.attachments += 1;
        if (event.type === 'file-history-snapshot') currentRound.file_snapshots += 1;
        if (event.type === 'file-history-delta') currentRound.file_deltas += 1;
        inspectMessage(currentRound, event);
      }

      const blocks = Array.isArray(event.message?.content)
        ? event.message.content
        : [];
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'thinking') {
          report.thinking_blocks += 1;
          if (typeof block.signature === 'string' && block.signature.length > 0) {
            report.thinking_blocks_with_signature += 1;
          }
        }
        if (typeof block.signature === 'string' && block.signature.length > 0) {
          report.content_blocks_with_signature += 1;
        }
      }
    }
  }

  finalizeRound(currentRound, seenPrompts);
  report.sessions = [...sessions].sort();
  report.cwd = [...cwdSet].sort();
  report.models = [...modelSet].sort();
  report.claude_code_versions = [...versionSet].sort();
  report.human_prompt_count = report.rounds.length;
  report.valid_candidate_rounds = report.rounds.filter((round) => round.valid_candidate).length;
  return report;
}

export async function analyzeTaskTrajectory(taskDirectory) {
  const files = await findTrajectoryFiles(taskDirectory);
  return await analyzeTrajectoryFiles(files);
}
