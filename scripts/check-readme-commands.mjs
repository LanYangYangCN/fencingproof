// 门禁③：README 与实现的对账。
//
// 三件事，缺一不可：
//   1. 每个 ```console 块真跑，输出逐字节比对，最后一行必须是「退出码 N」且与真实退出码一致；
//   2. 跑前跑后项目树 sha256 必须一致 —— 证明检查脚本没有改变被检查对象（铁律 126/134）；
//   3. README 里声明的用例数是三向对齐：文档 = 静态 `test(` 计数 = 实跑 `# tests`（铁律 11/127/130）。
//
// 只在 mkdtemp 副本里跑会掩盖「示例依赖工作区状态」的问题，所以这里**在原树里跑**，
// 用 sha256 前后比对来证明没有副作用。

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SKIP = new Set(['.git', 'node_modules', '.DS_Store']);

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, acc);
    else acc.push(p);
  }
  return acc;
}

function treeHash(root) {
  const h = createHash('sha256');
  for (const p of walk(root).sort()) {
    const rel = relative(root, p).split(sep).join('/');
    h.update(rel);
    h.update('\0');
    h.update(readFileSync(p));
    h.update('\0');
  }
  return h.digest('hex');
}

function parseBlocks(text) {
  const blocks = [];
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length) {
    if (lines[i].trim() === '```console') {
      const start = i + 1;
      let j = start;
      while (j < lines.length && lines[j].trim() !== '```') j += 1;
      blocks.push({ startLine: start + 1, lines: lines.slice(start, j) });
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return blocks;
}

function runCmd(cmd) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync('/bin/sh', ['-c', cmd], { cwd: ROOT, encoding: 'utf8', env, maxBuffer: 32 * 1024 * 1024 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function staticTestCount() {
  let n = 0;
  for (const p of walk(join(ROOT, 'test'))) {
    if (!p.endsWith('.mjs')) continue;
    const src = readFileSync(p, 'utf8');
    n += (src.match(/^test\(/gm) || []).length;
  }
  return n;
}

function main() {
  const problems = [];
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const before = treeHash(ROOT);

  const blocks = parseBlocks(readme);
  if (blocks.length === 0) problems.push('README.md 里没有任何 ```console 块');

  let checked = 0;
  for (const b of blocks) {
    const first = b.lines[0] || '';
    if (!first.startsWith('$ ')) {
      problems.push(`第 ${b.startLine} 行的 console 块第一行不是 "$ <命令>"`);
      continue;
    }
    const cmd = first.slice(2).trim();
    const expected = b.lines.slice(1).join('\n').replace(/\s+$/, '');
    const { code, out } = runCmd(cmd);
    const actual = out.replace(/\s+$/, '');
    if (actual !== expected) {
      const exp = expected.split('\n');
      const act = actual.split('\n');
      let k = 0;
      while (k < exp.length && k < act.length && exp[k] === act[k]) k += 1;
      problems.push(
        `命令输出不一致：${cmd}\n    首个不同在第 ${k + 1} 行\n    期望：${JSON.stringify(exp[k] ?? '(缺行)')}\n    实际：${JSON.stringify(act[k] ?? '(缺行)')}`,
      );
      continue;
    }
    const last = expected.split('\n').filter((l) => l.trim() !== '').pop() || '';
    const m = last.match(/^退出码[:：]\s*(\d+)$/);
    if (!m) {
      problems.push(`命令 ${cmd} 的最后一行不是「退出码 N」，而是 ${JSON.stringify(last)}`);
      continue;
    }
    if (Number(m[1]) !== code) {
      problems.push(`命令 ${cmd} 声明的退出码是 ${m[1]}，实际是 ${code}`);
      continue;
    }
    checked += 1;
  }

  // npm 脚本必须真的存在
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  for (const name of ['test', 'sync', 'check:readme', 'mutate', 'stress', 'crosscheck', 'demo']) {
    if (!pkg.scripts[name]) problems.push(`package.json 缺少脚本 ${name}`);
  }

  // 三向对齐：文档 = 静态计数 = 实跑
  const declared = readme.match(/(\d+)\s*个用例/);
  const staticN = staticTestCount();
  const testRun = runCmd('npm test --silent');
  const runN = Number((testRun.out.match(/^# tests (\d+)$/m) || [])[1] || -1);
  const failN = Number((testRun.out.match(/^# fail (\d+)$/m) || [])[1] || -1);
  if (!declared) problems.push('README 没有声明「N 个用例」');
  else if (Number(declared[1]) !== staticN) problems.push(`README 声明 ${declared[1]} 个用例，静态计数是 ${staticN}`);
  if (staticN !== runN) problems.push(`静态计数 ${staticN} 与实跑 # tests ${runN} 不一致`);
  if (failN !== 0) problems.push(`实跑有 ${failN} 条失败`);

  const after = treeHash(ROOT);
  if (before !== after) problems.push('检查脚本改变了项目树（sha256 前后不一致）');

  if (problems.length === 0) {
    console.log(`README 命令 ${checked} 段逐字节一致 · 用例三向对齐 ${staticN} = ${runN} = 文档 · 项目树 sha256 ${before.slice(0, 12)} 前后一致`);
    console.log('退出码 0');
    return 0;
  }
  for (const p of problems) console.log(`问题 ${p}`);
  console.log(`问题 ${problems.length} 条`);
  console.log('退出码 1');
  return 1;
}

process.exitCode = main();
