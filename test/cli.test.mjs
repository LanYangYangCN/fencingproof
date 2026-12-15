import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  run, parseArgs, loadPolicy, USAGE, UsageError, PolicyError, VERSION, renderRules, renderExplain, RULES, RULES_BY_CODE,
} from '../src/index.mjs';
import { ROOT, FIX_DIR } from './helpers.mjs';

const fix = (name) => join(FIX_DIR, name);
const BIN = join(ROOT, 'bin', 'fencingproof.mjs');

test('run：--version 与 --help，无参数退出码 2', () => {
  const v = run(['--version']);
  assert.equal(v.stdout, `fencingproof ${VERSION}`);
  assert.equal(v.exitCode, 0);
  assert.equal(VERSION, '0.1.0');
  const h = run(['--help']);
  assert.equal(h.stdout, USAGE);
  assert.equal(h.exitCode, 0);
  assert.ok(h.stdout.startsWith('fencingproof — 审一份「分布式锁租约 / fencing token 策略」'));
  assert.equal(run(['-h']).stdout, USAGE);
  const none = run([]);
  assert.equal(none.stdout, USAGE);
  assert.equal(none.exitCode, 2);
  assert.deepEqual(parseArgs(['audit', 'a.json', '--format', 'json', '--verbose', '--quiet']), {
    command: 'audit', file: 'a.json', format: 'json', verbose: true, quiet: true, code: null, help: false, version: false,
  });
  assert.equal(parseArgs(['explain', 'FP101']).code, 'FP101');
  assert.equal(parseArgs(['audit', 'x.json', '--format=md']).format, 'md');
});

test('run：audit 输出 text 并返回正确退出码（sound=0 / unsafe=1 / unproven=3）', () => {
  const sound = run(['audit', fix('minimal.json')]);
  assert.equal(sound.exitCode, 0);
  assert.ok(sound.stdout.includes('结论：✔ sound'));
  assert.equal(sound.stdout.split('\n').pop(), '退出码：0');

  const unsafe = run(['audit', fix('fp101-no-fencing-check.json')]);
  assert.equal(unsafe.exitCode, 1);
  assert.ok(unsafe.stdout.includes('结论：✘ unsafe'));
  assert.ok(unsafe.stdout.includes('[严重] FP101 no-fencing-check（资源层）'));
  assert.equal(unsafe.stdout.split('\n').pop(), '退出码：1');

  const unproven = run(['audit', fix('opaque-fencing-check.json')]);
  assert.equal(unproven.exitCode, 3);
  assert.ok(unproven.stdout.includes('结论：？ unproven'));
  assert.equal(unproven.stdout.split('\n').pop(), '退出码：3');
});

test('run：--format json / markdown / md 与 --verbose 组合', () => {
  const j = run(['audit', fix('fp104-nonexclusive-grant.json'), '--format', 'json']);
  assert.equal(j.exitCode, 1);
  const parsed = JSON.parse(j.stdout);
  assert.equal(parsed.verdict, 'unsafe');
  assert.equal(parsed.exitCode, 1);
  assert.equal(parsed.findings[0].code, 'FP104');

  const j2 = run(['audit', fix('fp104-nonexclusive-grant.json'), '--format=json']);
  assert.equal(j2.stdout, j.stdout);

  const md = run(['audit', fix('fp104-nonexclusive-grant.json'), '--format', 'markdown']);
  assert.equal(md.exitCode, 1);
  assert.ok(md.stdout.includes('**结论：unsafe**'));
  assert.ok(md.stdout.includes('## 可复现场景'));
  const md2 = run(['audit', fix('fp104-nonexclusive-grant.json'), '--format', 'md']);
  assert.equal(md2.stdout, md.stdout);

  const verbose = run(['audit', fix('fp104-nonexclusive-grant.json'), '--verbose']);
  assert.ok(verbose.stdout.includes('见证类型：nonexclusive-grant'));
  assert.ok(verbose.stdout.includes('根因 dial：service.acquire'));
  const plain = run(['audit', fix('fp104-nonexclusive-grant.json')]);
  assert.equal(plain.stdout.includes('见证类型：'), false);
});

test('run：--quiet 只输出结论与退出码两行，退出码仍正确', () => {
  const q = run(['audit', fix('fp101-no-fencing-check.json'), '--quiet']);
  assert.equal(q.stdout, '结论：unsafe\n退出码：1');
  assert.equal(q.exitCode, 1);
  const q2 = run(['audit', fix('fp106-lease-too-short.json'), '-q']);
  assert.equal(q2.stdout, '结论：sound\n退出码：0');
  assert.equal(q2.exitCode, 0);
  const q3 = run(['audit', fix('opaque-fencing-check.json'), '--quiet']);
  assert.equal(q3.stdout, '结论：unproven\n退出码：3');
  assert.equal(q3.exitCode, 3);
});

test('run：rules 与 explain 输出规则总表与单条解释，规则码大小写不敏感', () => {
  const r = run(['rules']);
  assert.equal(r.exitCode, 0);
  assert.ok(r.stdout.includes('规则码总表（按层级）'));
  assert.ok(r.stdout.includes('── resource ──'));
  assert.ok(r.stdout.includes('FP101 [critical] no-fencing-check'));
  assert.ok(r.stdout.includes('FP106 [warning] lease-too-short'));
  assert.ok(r.stdout.includes('FP110 [unproven] opaque-dial'));
  assert.ok(r.stdout.endsWith('共 10 条规则码。'));
  const rj = JSON.parse(run(['rules', '--format', 'json']).stdout);
  assert.equal(rj.length, 10);
  assert.deepEqual(rj[0], {
    code: 'FP101', layer: 'resource', severity: 'critical', title: 'no-fencing-check',
    summary: RULES[0].summary, breach: true, witnessKind: 'no-fencing-check',
  });
  assert.equal(run(['rules', '--format', 'markdown']).stdout, run(['rules', '--format', 'json']).stdout);
  assert.equal(run(['rules', '--format', 'md']).stdout, run(['rules', '--format', 'json']).stdout);
  assert.equal(renderRules(RULES).split('\n').pop(), '共 10 条规则码。');

  const e = run(['explain', 'FP101']);
  assert.equal(e.exitCode, 0);
  assert.ok(e.stdout.includes('FP101 — no-fencing-check'));
  assert.ok(e.stdout.includes('层级：resource'));
  assert.ok(e.stdout.includes('严重度：critical'));
  assert.ok(e.stdout.includes('是否说明「安全性质被破坏」：是'));
  assert.ok(e.stdout.includes('判据：'));
  assert.ok(e.stdout.includes('必须构造出 no-fencing-check 形态的见证（一个具体场景真跑租约求值器），且「只把根因 dial 改回默认值」后该见证消失（受控实验归因）。'));
  const e2 = run(['explain', 'fp108']);
  assert.ok(e2.stdout.includes('FP108 — renew-margin-below-skew'));
  assert.ok(e2.stdout.includes('严重度：warning（提示，不改变结论）'));
  assert.ok(e2.stdout.includes('是否说明「安全性质被破坏」：否'));
  const e3 = run(['explain', 'FP110']);
  assert.ok(e3.stdout.includes('该规则码由结构证明与见证搜索的交叉核对触发，不需要单独的可复现场景。'));
  assert.ok(run(['explain', 'FP111']).stdout.includes('该规则码由结构证明与见证搜索的交叉核对触发，不需要单独的可复现场景。'));
  assert.equal(renderExplain(RULES_BY_CODE.get('FP102')).includes('必须构造出 token-reuse-nonstrict 形态的见证'), true);
});

test('run：用法错误（未知子命令 / 未知选项 / 非法格式 / 缺参数）抛 UsageError', () => {
  const cases = [
    [['frobnicate'], /不认识的子命令：frobnicate/],
    [['audit', fix('minimal.json'), '--bogus'], /不认识的选项：--bogus/],
    [['audit', fix('minimal.json'), '--format', 'xml'], /--format 不支持 "xml"/],
    [['audit', fix('minimal.json'), '--format'], /--format 需要一个值/],
    [['audit'], /缺少策略文件路径/],
    [['audit', '-'], /不认识的选项：-/],
    [['explain'], /缺少规则码：fencingproof explain FP101/],
    [['explain', 'FP999'], /未登记的规则码：FP999/],
    [['rules', '--bogus'], /不认识的选项：--bogus/],
    [['--format='], /--format 不支持 ""/],
  ];
  for (const [argv, re] of cases) {
    assert.throws(() => run(argv), (e) => e instanceof UsageError && re.test(e.message), JSON.stringify(argv));
  }
  assert.throws(() => parseArgs(['--format', 'json', '--bogus']), UsageError);
  const noCmd = run(['--format', 'json']);
  assert.equal(noCmd.exitCode, 2);
  assert.ok(noCmd.stdout.includes('用法：'));
});

test('loadPolicy：读不到文件 / 非法 JSON / 非法策略分别抛 UsageError / PolicyError', () => {
  assert.throws(() => loadPolicy(null), (e) => e instanceof UsageError && /缺少策略文件路径/.test(e.message));
  assert.throws(() => loadPolicy(fix('no-such-file.json')), (e) => e instanceof UsageError && /读不到策略文件/.test(e.message));
  assert.throws(() => loadPolicy(fix('invalid-schema.json')), (e) => e instanceof PolicyError && /schema 必须是/.test(e.message));
  assert.throws(() => loadPolicy(fix('invalid-enum.json')), (e) => e instanceof PolicyError && /service\.acquire 必须是/.test(e.message));
  const tmp = mkdtempSync(join(tmpdir(), 'fencingproof-test-'));
  try {
    const p = join(tmp, 'bad.json');
    writeFileSync(p, '{ not json');
    assert.throws(() => loadPolicy(p), (e) => e instanceof PolicyError && /策略文件不是合法 JSON/.test(e.message));
    const ok = join(tmp, 'ok.json');
    writeFileSync(ok, JSON.stringify({ schema: 'fencingproof.policy.v1', name: 'tmp-ok' }));
    const loaded = loadPolicy(ok);
    assert.equal(loaded.name, 'tmp-ok');
    assert.equal(loaded.resource.fencingCheck, 'strict');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('bin：非法策略退出码 2 且 stderr 含退出码行', () => {
  const runBin = (args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  const bad = runBin(['audit', fix('invalid-schema.json')]);
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.ok(bad.stderr.startsWith('错误：'));
  assert.ok(bad.stderr.includes('schema 必须是'));
  assert.ok(bad.stderr.trimEnd().endsWith('退出码：2'));

  const usage = runBin(['audit', fix('minimal.json'), '--bogus']);
  assert.equal(usage.status, 2);
  assert.ok(usage.stderr.includes('不认识的选项：--bogus'));
  assert.ok(usage.stderr.trimEnd().endsWith('退出码：2'));

  const unsafe = runBin(['audit', fix('fp101-no-fencing-check.json')]);
  assert.equal(unsafe.status, 1);
  assert.ok(unsafe.stdout.trimEnd().endsWith('退出码：1'));

  const ver = runBin(['--version']);
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout, `fencingproof ${VERSION}\n`);
});
