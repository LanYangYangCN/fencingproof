// L5：CLI —— 参数解析、策略载入、审计、渲染、退出码。
//
// 退出码语义（铁律 12/58/128/132/140）：
//   0  sound      —— 未发现可复现的陈旧写入被接受或租约重叠
//   1  unsafe     —— 至少一个具体场景里，陈旧持有者的写入被接受，或两个持有者同时持锁
//   3  unproven   —— 存在 opaque dial 或两层证据矛盾（**不冒充 sound**）
//   2  用法错误   —— 参数 / 策略结构不合法（绝不静默回落）
//   退出码行由 report.mjs / 本模块统一追加到最后一行，且必须在屏幕上可见。

import { readFileSync } from 'node:fs';
import { validatePolicy, SCHEMA } from './policy.mjs';
import { auditPolicy } from './audit.mjs';
import { render } from './report.mjs';
import { EXIT_CODES, exitCodeForVerdict } from './verdict.mjs';
import { UsageError, PolicyError } from './errors.mjs';
import { VERSION } from './version.mjs';
import { RULES, RULES_BY_CODE } from './rules.mjs';

const USAGE = `fencingproof — 审一份「分布式锁租约 / fencing token 策略」

用法：
  fencingproof audit <policy.json> [--format text|json|markdown] [--verbose] [--quiet]
  fencingproof explain <规则码>          # 解释某条规则码的含义与判据
  fencingproof rules [--format text|json|markdown]
  fencingproof --version | --help

退出码：
  0  健全（sound）      未发现可复现的陈旧写入被接受或租约重叠
  1  不安全（unsafe）   至少一个具体场景里，陈旧持有者的写入被接受或两个持有者同时持锁
  3  未决（unproven）   存在 opaque dial 或两层证据矛盾
  2  用法错误           参数 / 策略结构不合法

策略 schema（${SCHEMA}）：
  {
    "schema": "${SCHEMA}",
    "name": "redis-lock",
    "service": {
      "acquire": "exclusive|nonexclusive|opaque",
      "renewAfterExpiry": "reject|revive|opaque",
      "tokenMode": "strictly-increasing|reused|client-chosen|opaque"
    },
    "holder": {
      "renewal": "before-expiry|none|opaque",
      "tokenPresentation": "every-write|acquire-only|opaque"
    },
    "resource": {
      "fencingCheck": "strict|nonstrict|none|opaque"
    },
    "lease": { "ttlMs": 30000, "workMs": 10000, "renewMarginMs": 5000 },
    "clock": { "skewMs": 0 }
  }

任一枚举值都可写成 "opaque" —— 表示该处行为不在模型内，策略将被判 unproven。
默认值是一份严格策略（exclusive / reject / strictly-increasing / before-expiry /
every-write / strict；ttlMs=30000、workMs=10000、renewMarginMs=5000、skewMs=0）。`;

export function parseArgs(argv) {
  const out = { command: null, file: null, format: 'text', verbose: false, quiet: false, code: null, help: false, version: false };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--version') out.version = true;
    else if (a === '--verbose') out.verbose = true;
    else if (a === '--quiet' || a === '-q') out.quiet = true;
    else if (a === '--format' || a.startsWith('--format=')) {
      const v = a === '--format' ? argv[i + 1] : a.slice('--format='.length);
      if (v === undefined) throw new UsageError('--format 需要一个值（text / json / markdown）');
      if (!['text', 'json', 'markdown', 'md'].includes(v)) throw new UsageError(`--format 不支持 ${JSON.stringify(v)}`);
      out.format = v;
      if (a === '--format') i += 1;
    } else if (a.startsWith('-')) {
      throw new UsageError(`不认识的选项：${a}`);
    } else {
      rest.push(a);
    }
  }
  out.command = rest[0] ?? null;
  if (out.command === 'audit') out.file = rest[1] ?? null;
  if (out.command === 'explain') out.code = rest[1] ?? null;
  return out;
}

export function loadPolicy(path) {
  if (!path) throw new UsageError('缺少策略文件路径：fencingproof audit <policy.json>');
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw new UsageError(`读不到策略文件 ${path}：${e.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new PolicyError(`策略文件不是合法 JSON：${e.message}`);
  }
  return validatePolicy(raw);
}

// 返回 { stdout, exitCode }，不直接打印 —— 便于测试断言（铁律 133：结论逻辑必须在可 import 的模块里）。
export function run(argv) {
  const args = parseArgs(argv);

  if (args.version) return { stdout: `fencingproof ${VERSION}`, exitCode: EXIT_CODES.SOUND };
  if (args.help) return { stdout: USAGE, exitCode: EXIT_CODES.SOUND };
  if (args.command === null) return { stdout: USAGE, exitCode: EXIT_CODES.USAGE };

  if (args.command === 'audit') {
    const policy = loadPolicy(args.file);
    const result = auditPolicy(policy);
    if (args.quiet) {
      // 退出码行必须在屏幕上可见（铁律 128）：--quiet 只折叠发现列表，不折叠退出码。
      const code = exitCodeForVerdict(result.verdict);
      return { stdout: `结论：${result.verdict}\n退出码：${code}`, exitCode: code };
    }
    return { stdout: render(result, args.format, { verbose: args.verbose }), exitCode: exitCodeForVerdict(result.verdict) };
  }

  if (args.command === 'rules') {
    return { stdout: renderRules(RULES, args.format), exitCode: EXIT_CODES.SOUND };
  }

  if (args.command === 'explain') {
    if (!args.code) throw new UsageError('缺少规则码：fencingproof explain FP101');
    const rule = RULES_BY_CODE.get(args.code.toUpperCase());
    if (!rule) throw new UsageError(`未登记的规则码：${args.code}（可用 fencingproof rules 查看全部）`);
    return { stdout: renderExplain(rule), exitCode: EXIT_CODES.SOUND };
  }

  throw new UsageError(`不认识的子命令：${args.command}`);
}

export function renderRules(rules, format) {
  if (format === 'json' || format === 'markdown' || format === 'md') {
    return JSON.stringify(rules.map((r) => ({
      code: r.code, layer: r.layer, severity: r.severity, title: r.title, summary: r.summary, breach: r.breach, witnessKind: r.witnessKind,
    })), null, 2);
  }
  const L = ['规则码总表（按层级）', ''];
  const byLayer = new Map();
  for (const r of rules) {
    if (!byLayer.has(r.layer)) byLayer.set(r.layer, []);
    byLayer.get(r.layer).push(r);
  }
  for (const [layer, list] of byLayer) {
    L.push(`── ${layer} ──`);
    for (const r of list) {
      L.push(`  ${r.code} [${r.severity}] ${r.title}`);
      L.push(`      ${r.summary}`);
    }
    L.push('');
  }
  L.push(`共 ${rules.length} 条规则码。`);
  return L.join('\n');
}

export function renderExplain(rule) {
  return [
    `${rule.code} — ${rule.title}`,
    '',
    `层级：${rule.layer}`,
    `严重度：${rule.severity}${rule.severity === 'warning' ? '（提示，不改变结论）' : ''}`,
    `是否说明「安全性质被破坏」：${rule.breach ? '是' : '否'}`,
    '',
    '含义：',
    `  ${rule.summary}`,
    '',
    '判据：',
    rule.witnessKind
      ? `  必须构造出 ${rule.witnessKind} 形态的见证（一个具体场景真跑租约求值器），且「只把根因 dial 改回默认值」后该见证消失（受控实验归因）。`
      : '  该规则码由结构证明与见证搜索的交叉核对触发，不需要单独的可复现场景。',
  ].join('\n');
}

export { USAGE };
