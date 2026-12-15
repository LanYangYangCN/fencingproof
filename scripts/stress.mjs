#!/usr/bin/env node
// 门禁⑤：确定性压测。同一条命令跑 3 轮，stdout + stderr + 退出码必须逐字节相同。
//
// 为什么这条门禁值得存在：
//   本工具的输出里没有时间戳、没有临时路径、没有哈希顺序 —— 这是设计出来的，不是碰巧的。
//   一旦有人在报告里加一个 `new Date()`、或者把 Map 的迭代顺序当排序用，逐字节比对会立刻红，
//   而不是等到某天 CI 里「偶发不一致」。
//
// 同时压库级 API：auditPolicy / validatePolicy / provePolicy / collectWitnesses / renderText /
// renderJson / renderMarkdown / renderRules / renderExplain 各跑两遍，投影必须相同。
// CLI 只是外壳，真正的确定性在库里；只测外壳会漏掉 Map 顺序这类问题。

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RULES, RULES_BY_CODE } from '../src/rules.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const BIN = join(ROOT, 'bin', 'fencingproof.mjs');
const FIX = join(ROOT, 'examples', 'fixtures');
const ROUNDS = 3;

const EX = (p) => join(FIX, p);
const ALL = readdirSync(FIX).filter((n) => n.endsWith('.json')).sort();
const INVALID = ALL.filter((n) => n.startsWith('invalid-'));
const VALID = ALL.filter((n) => !n.startsWith('invalid-'));
const CODES = RULES.map((r) => r.code);

// 哪些夹具走哪些格式：覆盖面优先，不必每个夹具都 × 每个格式。
const FORMAT_FIXTURES = [
  'multi-unsafe.json', 'fp101-no-fencing-check.json', 'sound-strict.json', 'fp104-nonexclusive-grant.json',
  'fp108-masked-margin-zero.json', 'opaque-fencing-check.json', 'unsafe-plus-opaque.json',
  'sound-long-work-renew.json', 'fp105-renew-after-expiry.json', 'fp106-lease-too-short.json',
  'fp107-token-not-presented.json', 'fp102-token-reuse-nonstrict.json',
];
const MD_FIXTURES = [
  'multi-unsafe.json', 'fp101-no-fencing-check.json', 'sound-strict.json', 'fp108-masked-margin-zero.json',
  'opaque-renewal.json', 'unsafe-plus-opaque.json', 'sound-nonstrict-increasing.json',
  'fp106-lease-too-short.json',
];
const VERBOSE_FIXTURES = [
  'multi-unsafe.json', 'fp101-no-fencing-check.json', 'fp102-token-reuse-nonstrict.json',
  'fp103-client-chosen-token.json', 'fp104-nonexclusive-grant.json', 'fp105-renew-after-expiry.json',
  'fp106-lease-too-short.json', 'fp107-token-not-presented.json', 'fp108-renew-margin-below-skew.json',
  'fp108-masked-margin-zero.json', 'opaque-token-presentation.json', 'unsafe-plus-opaque.json',
];
const QUIET_FIXTURES = [
  'minimal.json', 'sound-strict.json', 'sound-long-work-renew.json', 'multi-unsafe.json',
  'opaque-fencing-check.json', 'unsafe-plus-opaque.json',
];

// 每条命令都是一次真实调用；参数里不带任何随机/时间量。
const COMMANDS = [
  { args: ['--version'] },
  { args: ['--help'] },
  { args: ['-h'] },
  { args: ['rules'] },
  { args: ['rules', '--format', 'json'] },
  { args: ['rules', '--format=markdown'] },
  { args: ['rules', '--format', 'md'] },
  // 全部合法夹具走默认 text 报告
  ...VALID.map((f) => ({ args: ['audit', EX(f)] })),
  // json：两种写法都要认（--format json / --format=json）
  ...FORMAT_FIXTURES.map((f) => ({ args: ['audit', EX(f), '--format', 'json'] })),
  ...FORMAT_FIXTURES.map((f) => ({ args: ['audit', EX(f), '--format=json'] })),
  // markdown / md
  ...MD_FIXTURES.map((f) => ({ args: ['audit', EX(f), '--format', 'markdown'] })),
  ...MD_FIXTURES.slice(0, 4).map((f) => ({ args: ['audit', EX(f), '--format', 'md'] })),
  // --verbose：见证细节展开
  ...VERBOSE_FIXTURES.map((f) => ({ args: ['audit', EX(f), '--verbose'] })),
  // --quiet / -q：只有结论行 + 退出码行
  ...QUIET_FIXTURES.map((f) => ({ args: ['audit', EX(f), '--quiet'] })),
  ...QUIET_FIXTURES.slice(0, 3).map((f) => ({ args: ['audit', EX(f), '-q'] })),
  // 全部规则码的 explain（含小写输入）
  ...CODES.map((c) => ({ args: ['explain', c] })),
  { args: ['explain', 'fp101'] },
  { args: ['explain', 'Fp108'] },
  // 失败路径也要稳定：未知子命令、缺参数、读不到文件、未知选项、非法格式、非法 JSON、非法策略
  { args: [] },
  { args: ['frobnicate'] },
  { args: ['audit'] },
  { args: ['audit', EX('no-such-file.json')] },
  { args: ['audit', EX('minimal.json'), '--bogus'] },
  { args: ['audit', EX('minimal.json'), '--format', 'xml'] },
  { args: ['audit', EX('minimal.json'), '--format'] },
  { args: ['audit', '-'] },
  ...INVALID.map((f) => ({ args: ['audit', EX(f)] })),
  { args: ['explain'] },
  { args: ['explain', 'FP999'] },
  { args: ['rules', '--bogus'] },
  { args: ['--format', 'json'] },
];

function once(args, opts = {}) {
  const env = { ...process.env, ...(opts.env || {}) };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: opts.cwd || ROOT,
    encoding: 'utf8',
    env,
    maxBuffer: 32 * 1024 * 1024,
  });
  // 退出码单独编码，避免「输出相同但退出码不同」被判成一致
  return `exit=${r.status}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
}

function firstDiff(a, b) {
  const la = a.split('\n');
  const lb = b.split('\n');
  for (let i = 0; i < Math.max(la.length, lb.length); i += 1) {
    if (la[i] !== lb[i]) {
      return { line: i + 1, a: la[i] ?? '(缺行)', b: lb[i] ?? '(缺行)' };
    }
  }
  return null;
}

function main() {
  const problems = [];
  let compared = 0;

  for (const { args } of COMMANDS) {
    const label = `fencingproof ${args.join(' ')}`;
    const runs = [];
    for (let i = 0; i < ROUNDS; i += 1) runs.push(once(args));
    for (let i = 1; i < ROUNDS; i += 1) {
      compared += 1;
      if (runs[i] !== runs[0]) {
        const d = firstDiff(runs[0], runs[i]);
        problems.push(
          `${label}\n    第 1 轮与第 ${i + 1} 轮不同（第 ${d ? d.line : '?'} 行）\n    第 1 轮：${JSON.stringify(d ? d.a : '')}\n    第 ${i + 1} 轮：${JSON.stringify(d ? d.b : '')}`,
        );
      }
    }
    if (runs[0].startsWith('exit=null')) problems.push(`${label} 没有正常退出（进程被信号终止）`);
  }

  return { problems, compared, commands: COMMANDS.length };
}

async function libraryChecks() {
  const problems = [];
  let checks = 0;
  const {
    auditPolicy, validatePolicy, provePolicy, collectWitnesses, render, renderText, renderJson,
    renderMarkdown, renderRules, renderExplain,
  } = await import(join(ROOT, 'src', 'index.mjs'));

  const load = (name) => JSON.parse(readFileSync(join(FIX, name), 'utf8'));

  // 投影：把一次审计的全部可观测输出拍平成一个字符串，两次调用必须完全一致。
  const project = (r) => JSON.stringify({
    policy: r.policy,
    verdict: r.verdict,
    proof: r.proof,
    witnesses: r.witnesses,
    findings: r.findings,
    opaqueDials: r.opaqueDials,
    text: renderText(r),
    textVerbose: renderText(r, { verbose: true }),
    json: renderJson(r),
    markdown: renderMarkdown(r),
    md: render(r, 'md'),
  });

  for (const name of VALID) {
    checks += 1;
    const raw = load(name);
    const a = auditPolicy(validatePolicy(raw));
    const b = auditPolicy(validatePolicy(raw));
    if (project(a) !== project(b)) problems.push(`auditPolicy(${name}) 两次调用给出不同的投影`);
  }

  // 渲染器自身的确定性（同一份结果对象反复渲染）
  checks += 1;
  const r = auditPolicy(validatePolicy(load('multi-unsafe.json')));
  if (renderText(r, { verbose: true }) !== renderText(r, { verbose: true })) problems.push('renderText(verbose) 两次调用给出不同的文本');
  checks += 1;
  if (renderRules(RULES) !== renderRules(RULES)) problems.push('renderRules() 两次调用给出不同的文本');
  checks += 1;
  if (renderRules(RULES, 'json') !== renderRules(RULES, 'json')) problems.push('renderRules(json) 两次调用给出不同的文本');
  checks += 1;
  if (renderExplain(RULES_BY_CODE.get('FP102')) !== renderExplain(RULES_BY_CODE.get('FP102'))) problems.push('renderExplain() 两次调用给出不同的文本');
  checks += 1;
  const raw = load('opaque-fencing-check.json');
  if (JSON.stringify(validatePolicy(raw)) !== JSON.stringify(validatePolicy(raw))) problems.push('validatePolicy() 两次调用给出不同的归一结果');
  checks += 1;
  const p = validatePolicy(raw);
  if (JSON.stringify(provePolicy(p)) !== JSON.stringify(provePolicy(p))) problems.push('provePolicy() 两次调用给出不同的结果');
  checks += 1;
  if (JSON.stringify(collectWitnesses(validatePolicy(load('multi-unsafe.json')))) !== JSON.stringify(collectWitnesses(validatePolicy(load('multi-unsafe.json'))))) {
    problems.push('collectWitnesses() 两次调用给出不同的见证');
  }

  return { problems, checks };
}

// 受控实验：证明这道门禁不是「只会亮绿灯的机器」。
//   1) 比对器自测 —— 只差 stdout 一行 / 只差退出码 / 只差 stderr / 完全相同，四种合成对必须给出正确判决；
//   2) 环境扰动 —— 同一条命令换 cwd 与 TMPDIR，输出必须一字不差
//      （否则说明报告里混进了临时路径或当前目录，而那正是「换台机器就不一样」的根源）。
function controlledExperiment() {
  const problems = [];
  const base = 'exit=0\n--- stdout ---\nA\n--- stderr ---\n';
  const synthetic = [
    { name: '只差 stdout 一行', text: 'exit=0\n--- stdout ---\nB\n--- stderr ---\n', differ: true },
    { name: '只差退出码', text: 'exit=1\n--- stdout ---\nA\n--- stderr ---\n', differ: true },
    { name: '只差 stderr 一行', text: 'exit=0\n--- stdout ---\nA\n--- stderr ---\nB\n', differ: true },
    { name: '完全相同', text: base, differ: false },
  ];
  for (const c of synthetic) {
    const differ = c.text !== base;
    if (differ !== c.differ) problems.push(`比对器自测失败（${c.name}）：期望判为不同=${c.differ}，实得 ${differ}`);
    if (differ && firstDiff(base, c.text) === null) problems.push(`比对器自测失败（${c.name}）：判为不同却说不出第一个不同行`);
  }

  const args = ['audit', EX('multi-unsafe.json')];
  const tmp = mkdtempSync(join(tmpdir(), 'fencingproof-stress-'));
  try {
    const here = once(args);
    const elsewhere = once(args, { cwd: tmp, env: { TMPDIR: tmp } });
    if (here !== elsewhere) {
      const d = firstDiff(here, elsewhere);
      problems.push(`换 cwd/TMPDIR 后输出变了（第 ${d ? d.line : '?'} 行）：${JSON.stringify(d ? d.a : '')} → ${JSON.stringify(d ? d.b : '')}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { problems, checks: synthetic.length + 1 };
}

const cli = main();
const lib = await libraryChecks();
const ctrl = controlledExperiment();
const problems = [...cli.problems, ...lib.problems, ...ctrl.problems];

if (problems.length === 0) {
  console.log(
    `${cli.commands} 条命令 × ${ROUNDS} 轮逐字节相同（比对 ${cli.compared} 次）· 库级重跑 ${lib.checks} 项一致 · 受控实验 ${ctrl.checks} 项通过（比对器会红，换 cwd/TMPDIR 不变）`,
  );
  console.log('退出码 0');
  process.exitCode = 0;
} else {
  for (const p of problems) console.log(`问题 ${p}`);
  console.log(`问题 ${problems.length} 条`);
  console.log('退出码 1');
  process.exitCode = 1;
}
