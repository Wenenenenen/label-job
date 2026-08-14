#!/usr/bin/env node

import { runCli } from '../src/cli.js';
import {
  isPackagedExecutable,
  recordStartupError,
  showPackagedError,
} from '../src/runtime.js';

const args = process.argv.slice(2);
if (isPackagedExecutable && args.length === 0) args.push('dashboard');

runCli(args).catch(async (error) => {
  console.error(`执行失败：${error.message}`);
  if (process.env.LABEL_JOB_DEBUG === '1') {
    console.error(error.stack);
  }
  const logPath = await recordStartupError(error);
  if (process.env.LABEL_JOB_WEB_CONTROL !== '1') {
    showPackagedError(error.message, logPath);
  }
  process.exitCode = 1;
});
