export const MIN_ROUNDS = Object.freeze({
  '2d': Object.freeze({ L1: 3, L2: 5, L3: 8 }),
  '3d': Object.freeze({ L1: 3, L2: 5, L3: 8 }),
});

export const REQUIRED_DIRECTORIES = Object.freeze([
  'task/assets',
  'screenshots',
  'trajectory',
  'workspace/src',
  'workspace/dist',
  'env',
  'qc',
]);

export const REQUIRED_FILES = Object.freeze([
  'manifest.json',
  'task/prompt.md',
  'session_id.txt',
  'env/env_snapshot.json',
  'env/build.md',
  'qc/self_check.md',
  'qc/qc_report.json',
]);

export const LOCKFILE_NAMES = Object.freeze([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
]);

export const MUTATION_TOOL_NAMES = new Set([
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'apply_patch',
]);

export const SHELL_TOOL_NAMES = new Set([
  'Bash',
  'PowerShell',
  'shell_command',
]);

export const TRIVIAL_PROMPT_PATTERNS = Object.freeze([
  /^继续[。！!？?]*$/u,
  /^再优化(?:一下)?[。！!？?]*$/u,
  /^修改一下[。！!？?]*$/u,
  /^重新来[。！!？?]*$/u,
  /^好的?[。！!？?]*$/u,
]);

export const SECRET_PATTERNS = Object.freeze([
  { name: 'Anthropic API Key', regex: /sk-ant-[a-zA-Z0-9_-]{16,}/g },
  { name: 'OpenAI API Key', regex: /sk-(?:proj-)?[a-zA-Z0-9_-]{20,}/g },
  { name: '环境变量密钥', regex: /(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|API_TOKEN|ACCESS_TOKEN)\s*[=:]\s*["']?[^\s"']{8,}/gi },
  { name: '私钥', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
]);
