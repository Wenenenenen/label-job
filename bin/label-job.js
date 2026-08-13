#!/usr/bin/env node

import { runCli } from '../src/cli.js';

runCli(process.argv.slice(2)).catch((error) => {
  console.error(`执行失败：${error.message}`);
  if (process.env.LABEL_JOB_DEBUG === '1') {
    console.error(error.stack);
  }
  process.exitCode = 1;
});
