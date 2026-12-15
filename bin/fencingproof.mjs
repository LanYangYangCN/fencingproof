#!/usr/bin/env node
// CLI 入口：只负责把 run() 的结果写出去，并把用法 / 策略错误映射到退出码 2。
import { run } from '../src/cli.mjs';
import { UsageError, PolicyError } from '../src/errors.mjs';

try {
  const { stdout, exitCode } = run(process.argv.slice(2));
  process.stdout.write(`${stdout}\n`);
  process.exitCode = exitCode;
} catch (e) {
  if (e instanceof UsageError || e instanceof PolicyError) {
    process.stderr.write(`错误：${e.message}\n退出码：2\n`);
    process.exitCode = 2;
  } else {
    throw e;
  }
}
