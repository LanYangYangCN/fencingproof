// 纯叶子模块：规则表 + 发现构造函数。零内部 import。
//
// ── 收录纪律（铁律 24/83/160/161）──────────────────────────────
//   ① 每条带见证形态的规则码必须配一个**能把它单独隔离出来**的夹具
//      （examples/fixtures 里各有一条），且该夹具的发现集合里只有这一条。
//   ② 严重度只有两档会改变结论：`error` / `critical`。`warning` 是**提示**，
//      不改变结论（FP106 租约不覆盖操作、FP108 续期提前量不足只说明可用性缺口，
//      在 fencing 严格时陈旧写入仍会被拒绝）。
//   ③ 故意**不收**的观察：
//      · 纯性能 / 可用性问题（租约过长导致故障切换慢、续期频率过高）；
//      · 网络分区、重试抖动、GC 暂停时长分布 —— 它们是环境输入，由场景见证里的暂停窗口代表；
//      · 资源侧 nonstrict 校验单独存在（token 严格递增时不会出现相等 token，不构成缺陷）。

export const LAYERS = ['resource', 'issuer', 'holder', 'clock', 'meta'];

export const LAYER_LABELS = {
  resource: '资源层 —— 受保护资源侧的 fencing token 校验（拒绝陈旧写入的最后一道闸）',
  issuer: '发放层 —— 锁服务的租约发放、token 分配与过期续期',
  holder: '持有层 —— 持有者的续期、租约覆盖与 token 携带',
  clock: '时钟层 —— 时钟偏差与续期提前量（提示，不改变结论）',
  meta: '元层 —— 超出模型或两层证据矛盾时弃权',
};

export const SEVERITIES = ['critical', 'error', 'warning', 'unproven'];
export const DECIDING_SEVERITIES = ['critical', 'error', 'unproven'];

// witness: 'fixture' = 必须被夹具矩阵真实触发；'mutation' = 只在变异 / 注入测试里触发。
// breach: true 表示这条规则本身说明「安全性质被破坏」（结论 unsafe）。
// witnessKind: 该规则码的发现必须伴随的见证形态（交叉核对会验形态）。
export const RULES = [
  // ── 资源层 ────────────────────────────────────────────────────
  { code: 'FP101', layer: 'resource', severity: 'critical', title: 'no-fencing-check', summary: '资源侧 fencingCheck=none：写入不校验 token，陈旧持有者（租约已过期、新持有者已写入）的写入被直接接受', witness: 'fixture', breach: true, witnessKind: 'no-fencing-check' },
  { code: 'FP102', layer: 'resource', severity: 'critical', title: 'token-reuse-nonstrict', summary: '锁服务复用旧 token（tokenMode=reused）且资源侧放行相等 token（fencingCheck=nonstrict）：新持有者写入后，陈旧持有者以同一 token 写入被接受', witness: 'fixture', breach: true, witnessKind: 'token-reuse-nonstrict' },

  // ── 发放层 ────────────────────────────────────────────────────
  { code: 'FP103', layer: 'issuer', severity: 'critical', title: 'client-chosen-token', summary: 'token 由客户端自选（tokenMode=client-chosen）：陈旧持有者的 token 可以大于新持有者，资源侧严格校验也会接受其陈旧写入', witness: 'fixture', breach: true, witnessKind: 'client-chosen-token' },
  { code: 'FP104', layer: 'issuer', severity: 'critical', title: 'nonexclusive-grant', summary: '锁服务在旧租约仍然有效时发放新租约（acquire=nonexclusive）：两个持有者同时持锁，互斥被破坏', witness: 'fixture', breach: true, witnessKind: 'nonexclusive-grant' },
  { code: 'FP105', layer: 'issuer', severity: 'critical', title: 'renew-after-expiry', summary: '过期租约可被续期复活（renewAfterExpiry=revive）：陈旧持有者恢复有效租约，与新持有者的租约并存', witness: 'fixture', breach: true, witnessKind: 'renew-after-expiry' },

  // ── 持有层 ────────────────────────────────────────────────────
  { code: 'FP106', layer: 'holder', severity: 'warning', title: 'lease-too-short', summary: '持有者不续期且操作时长不短于租约时长（renewal=none 且 workMs >= ttlMs）：租约在操作完成前（或恰好完成时）到期，期间出现无租约窗口（若写入未被 fencing 拦住则可能被接受；本次操作也会失败）——提示，不改变结论', witness: 'fixture', breach: false, witnessKind: 'lease-too-short' },
  { code: 'FP107', layer: 'holder', severity: 'critical', title: 'token-not-presented', summary: '持有者只在加锁时拿 token、写入时不携带（tokenPresentation=acquire-only）：资源侧无从按 token 拒绝，陈旧写入被接受', witness: 'fixture', breach: true, witnessKind: 'token-not-presented' },

  // ── 时钟层（提示）────────────────────────────────────────────
  { code: 'FP108', layer: 'clock', severity: 'warning', title: 'renew-margin-below-skew', summary: '续期提前量不足以吸收时钟偏差（skewMs >= renewMarginMs，且操作需要续期）：续期定时器可能晚于租约到期，租约在续期前失效——提示，不改变结论', witness: 'fixture', breach: false, witnessKind: 'renew-margin-below-skew' },

  // ── 元层 ──────────────────────────────────────────────────────
  { code: 'FP110', layer: 'meta', severity: 'unproven', title: 'opaque-dial', summary: '某个 dial 被声明为 opaque：该处行为不在模型内，相关义务无法证明，结论弃权', witness: 'fixture', breach: false, witnessKind: null },
  { code: 'FP111', layer: 'meta', severity: 'unproven', title: 'proof-witness-contradiction', summary: '结构证明与见证搜索互相矛盾（证明说不成立但造不出见证 / 发现缺少对应形态的见证 / 见证复现了违规但证明说 sound 或义务不成立）', witness: 'mutation', breach: false, witnessKind: null },
];

export const RULES_BY_CODE = new Map(RULES.map((r) => [r.code, r]));
export const RULE_ORDER = new Map(RULES.map((r, i) => [r.code, i]));

// 说明「安全性质被破坏」的规则码。
// 只含会改变结论且 breach=true 的码：这些码出现时必须伴随一条已复现的见证，否则两层证据矛盾（FP111）。
export const BREACH_CODES = new Set(
  RULES.filter((r) => r.breach && (r.severity === 'critical' || r.severity === 'error')).map((r) => r.code),
);

// 全部见证形态。witness.mjs 的 KIND_OF_CODE 必须与此一致（sync 门禁核对）。
export const WITNESS_KINDS = [
  'no-fencing-check', 'token-reuse-nonstrict', 'client-chosen-token', 'nonexclusive-grant',
  'renew-after-expiry', 'lease-too-short', 'token-not-presented', 'renew-margin-below-skew',
];

export function finding(code, subject, message, witness = null) {
  const rule = RULES_BY_CODE.get(code);
  if (!rule) throw new Error(`未登记的规则码：${code}`);
  return {
    code,
    layer: rule.layer,
    severity: rule.severity,
    title: rule.title,
    subject,
    message,
    ...(witness ? { witness } : {}),
  };
}
