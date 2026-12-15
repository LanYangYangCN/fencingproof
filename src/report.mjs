// L4：报告渲染 —— 把审计结果变成屏幕文本 / JSON / Markdown。
// 与生产者（audit.mjs）之间靠**字段名契约**连接，测试里有渲染级断言（铁律 25/84）。
//
// 三态折叠（铁律 107/108）：
//   · 结论行永远第一屏可见；
//   · findings 按严重度分组，warning 明确标注「不改变结论」；
//   · 每条见证都打印场景数值与可复现的事件时间线。

import { LAYER_LABELS } from './rules.mjs';
import { VERDICTS, EXIT_CODES, exitCodeForVerdict } from './verdict.mjs';

const VERDICT_MARK = { sound: '✔', unsafe: '✘', unproven: '？' };

function severityTag(sev) {
  return { critical: '严重', error: '错误', warning: '提示', unproven: '未决' }[sev] ?? sev;
}

export function layerShort(layer) {
  return LAYER_LABELS[layer]?.split(' ')[0] ?? `${layer}`;
}

export function scenarioLabel(s) {
  return `租约 ${s.ttlMs}ms，工作 ${s.workMs}ms，续期提前量 ${s.renewMarginMs}ms，时钟偏差 ${s.skewMs}ms`;
}

// 单个事件的一行描述。
export function eventLabel(e) {
  if (e.type === 'grant') {
    if (!e.granted) return `t=${e.at} ${e.holder} 申请租约被拒（${e.reason}）`;
    return `t=${e.at} ${e.holder} 获授租约 token=${e.token}（到期 ${e.expiry}）`;
  }
  if (e.type === 'renew') {
    if (!e.granted) return `t=${e.at} ${e.holder} 续期被拒（${e.reason}）`;
    if (e.acceptedAfterExpiry) return `t=${e.at} ${e.holder} 续期被接受（租约已过期，复活至 ${e.expiry}，保留 token=${e.token}）`;
    return `t=${e.at} ${e.holder} 续期成功 token=${e.token}（到期 ${e.expiry}）`;
  }
  if (e.type === 'write') {
    const tok = e.tokenPresented ? `token=${e.token}` : '未携带 token';
    const state = e.accepted ? '被接受' : '被拒绝';
    return `t=${e.at} ${e.holder} 写入 ${tok} ${state}（${e.decision}；高水位 ${e.highWaterBefore}→${e.highWaterAfter}${e.leaseActive ? '' : '；租约已过期'}）`;
  }
  return JSON.stringify(e);
}

export function traceLine(trace) {
  return trace.map(eventLabel).join(' → ');
}

function renderFinding(f, verbose) {
  const out = [];
  out.push(`  [${severityTag(f.severity)}] ${f.code} ${f.title}（${layerShort(f.layer)}）`);
  out.push(`      ${f.message}`);
  const w = f.witness;
  if (w) {
    out.push(`      场景：${scenarioLabel(w.scenario)}`);
    out.push(`      时间线：${traceLine(w.trace)}`);
    out.push(`      归因：${w.necessity === 'masked'
      ? '原策略上被其他 dial 遮蔽；隔离该 dial 后独立复现'
      : '只把该 dial 改回默认值，该见证消失（受控）'}`);
    if (verbose) {
      out.push(`      见证类型：${w.kind}`);
      out.push(`      根因 dial：${w.rootDial ?? '（补充证据）'}`);
    }
  }
  return out;
}

export function renderText(result, options = {}) {
  const { verbose = false } = options;
  const L = [];
  const mark = VERDICT_MARK[result.verdict] ?? '?';
  const exit = exitCodeForVerdict(result.verdict);

  L.push(`策略：${result.policy}`);
  L.push(`结论：${mark} ${result.verdict}（结构证明 ${result.proof.status}｜见证 ${result.witnesses.length} 条｜发现 ${result.findings.length} 条）`);
  L.push('');

  if (result.findings.length === 0) {
    L.push('未发现任何会改变结论的发现。');
    L.push('结构证明的每条义务都成立，见证搜索也未能复现陈旧写入被接受或租约重叠。');
  } else {
    const deciding = result.findings.filter((f) => f.severity === 'critical' || f.severity === 'error');
    const hints = result.findings.filter((f) => f.severity === 'warning');
    const unproven = result.findings.filter((f) => f.severity === 'unproven');
    if (deciding.length > 0) {
      L.push(`── 会改变结论的发现（${deciding.length}）${'─'.repeat(30)}`);
      for (const f of deciding) L.push(...renderFinding(f, verbose));
      L.push('');
    }
    if (hints.length > 0) {
      L.push(`── 提示（${hints.length}）· 不改变结论，仅供排查 ${'─'.repeat(16)}`);
      for (const f of hints) L.push(...renderFinding(f, verbose));
      L.push('');
    }
    if (unproven.length > 0) {
      L.push(`── 模型外行为与弃权（${unproven.length}）${'─'.repeat(28)}`);
      for (const f of unproven) L.push(...renderFinding(f, verbose));
      L.push('');
    }
  }

  if (result.opaqueDials.length > 0) {
    L.push(`  声明为 opaque 的 dial：${result.opaqueDials.join('、')}`);
    L.push('  这些地方的行为无法从策略文本判读；结论为 unproven —— 本工具不把「不知道」当成「没问题」。');
    L.push('');
  }

  L.push(`退出码：${exit}`);
  return L.join('\n');
}

export function renderJson(result) {
  return JSON.stringify({
    schema: 'fencingproof.report.v1',
    policy: result.policy,
    verdict: result.verdict,
    exitCode: exitCodeForVerdict(result.verdict),
    proof: result.proof,
    witnessCount: result.witnesses.length,
    opaqueDials: result.opaqueDials,
    findings: result.findings.map((f) => ({
      code: f.code, layer: f.layer, severity: f.severity, title: f.title,
      subject: f.subject, message: f.message,
      ...(f.witness ? { witness: f.witness } : {}),
    })),
  }, null, 2);
}

export function renderMarkdown(result) {
  const L = [];
  L.push(`# 分布式锁租约 / fencing token 策略审计 — ${result.policy}`);
  L.push('');
  L.push(`**结论：${result.verdict}**（结构证明 ${result.proof.status}，见证 ${result.witnesses.length} 条，发现 ${result.findings.length} 条）`);
  L.push('');
  L.push('## 结构证明义务');
  L.push('');
  L.push('| 义务 | 主张 | 状态 | 说明 |');
  L.push('|---|---|---|---|');
  for (const o of result.proof.obligations) {
    L.push(`| \`${o.id}\` | ${o.claim} | ${o.status} | ${o.detail} |`);
  }
  L.push('');
  L.push('## 发现');
  L.push('');
  if (result.findings.length === 0) {
    L.push('无。');
  } else {
    L.push('| 规则 | 严重度 | 层级 | 标题 | 说明 |');
    L.push('|---|---|---|---|---|');
    for (const f of result.findings) {
      L.push(`| \`${f.code}\` | ${f.severity} | ${f.layer} | ${f.title} | ${f.message} |`);
    }
  }
  L.push('');
  if (result.witnesses.length > 0) {
    L.push('## 可复现场景');
    L.push('');
    for (const w of result.witnesses) {
      L.push(`- \`${w.code}\` — ${scenarioLabel(w.witness.scenario)}；${w.message}`);
      L.push(`  - 时间线：${traceLine(w.witness.trace)}`);
      L.push(`  - 根因 dial：\`${w.witness.rootDial}\`（${w.witness.necessity}）`);
    }
    L.push('');
  }
  return L.join('\n');
}

export function render(result, format, options = {}) {
  if (format === 'json') return renderJson(result);
  if (format === 'markdown' || format === 'md') return renderMarkdown(result);
  return renderText(result, options);
}

export { VERDICT_MARK, severityTag, VERDICTS, EXIT_CODES };
