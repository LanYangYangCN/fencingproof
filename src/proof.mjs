// L2：结构证明 —— 只读策略 dial，不构造场景、不 import 求值器（engine）与见证搜索（witness）。
//
// 它只从 dial 之间的结构性关系推导：这份「锁服务 / 持有者 / 资源」策略有没有结构性缺口。
// 输出 { status: 'sound' | 'unsound' | 'unproven', obligations[], opaqueDials[] }。
// 与 witness.mjs（构造具体场景真跑求值器）是两条独立证据；audit.crossCheck 要求两层同向，否则 FP111 弃权。
//
// 义务状态有四种：
//   sound     该向量被关闭（某处拒绝 / 处置一致 / 缺陷被别的义务覆盖而在此处无独立见证）；
//   unsound   结构性缺口：必有反例场景（见证层应能复现）；
//   warning   提示级偏离：不改变安全结论（不改变 verdict）；
//   unproven  相关 dial 被声明为 opaque，该义务无法证明。
import { opaqueDials } from './policy.mjs';
import { combineProofStatuses } from './verdict.mjs';

const op = (v) => v === 'opaque';

export function provePolicy(policy) {
  const S = policy.service;
  const H = policy.holder;
  const R = policy.resource;
  const L = policy.lease;
  const C = policy.clock;
  const obligations = [];
  const add = (id, claim, status, detail) => obligations.push({ id, claim, status, detail });
  const opaque = opaqueDials(policy);

  // ── OPAQUE 义务 ───────────────────────────────────────────────
  for (const name of opaque) {
    add(`OPAQUE-${name}`, `${name} 的行为已声明`, 'unproven', `${name} 标为 opaque：该处行为未声明，无法证明`);
  }

  const blocked = (id, claim, pairs) => {
    const list = pairs.filter(([s, d]) => op(policy[s]?.[d])).map(([s, d]) => `${s}.${d}`);
    if (list.length === 0) return false;
    add(id, claim, 'unproven', `${list.join('、')} 标为 opaque：该义务无法证明`);
    return true;
  };

  // ── P-FENCING → FP101：资源侧校验 token ───────────────────────
  const C101 = '资源侧在每次写入时校验 fencing token（token 随写入传递且校验不是 none）';
  if (!blocked('P-FENCING', C101, [['resource', 'fencingCheck'], ['holder', 'tokenPresentation']])) {
    if (H.tokenPresentation === 'acquire-only') {
      add('P-FENCING', C101, 'sound', '写入不携带 token（holder.tokenPresentation=acquire-only）：资源侧校验无从生效，该缺陷由 P-TOKEN-PRESENT 单独说明');
    } else if (R.fencingCheck === 'none') {
      add('P-FENCING', C101, 'unsound', 'resource.fencingCheck=none：资源侧不校验 fencing token，陈旧持有者的写入会被接受');
    } else if (R.fencingCheck === 'nonstrict') {
      add('P-FENCING', C101, 'sound', 'resource.fencingCheck=nonstrict：拒绝小于高水位的 token；相等 token 的风险由 P-TOKEN-UNIQUE 说明');
    } else {
      add('P-FENCING', C101, 'sound', 'resource.fencingCheck=strict：拒绝小于或等于高水位的 token');
    }
  }

  // ── P-TOKEN-UNIQUE → FP102：nonstrict 放行相等 token 时不得复用 token ──
  const C102 = '资源侧放行相等 token（nonstrict）时，锁服务不会复用旧 token';
  if (!blocked('P-TOKEN-UNIQUE', C102, [['resource', 'fencingCheck'], ['service', 'tokenMode'], ['holder', 'tokenPresentation']])) {
    if (H.tokenPresentation === 'acquire-only') {
      add('P-TOKEN-UNIQUE', C102, 'sound', '写入不携带 token（见 P-TOKEN-PRESENT）：token 是否复用无从被资源侧校验');
    } else if (R.fencingCheck === 'none') {
      add('P-TOKEN-UNIQUE', C102, 'sound', '资源侧不校验 token（见 P-FENCING）：相等 token 的放行已无意义');
    } else if (R.fencingCheck === 'nonstrict' && S.tokenMode === 'reused') {
      add('P-TOKEN-UNIQUE', C102, 'unsound', 'resource.fencingCheck=nonstrict 且 service.tokenMode=reused：新租约复用旧 token，资源侧放行相等 token，陈旧持有者以同一 token 写入被接受');
    } else if (R.fencingCheck === 'strict') {
      add('P-TOKEN-UNIQUE', C102, 'sound', 'resource.fencingCheck=strict：相等 token 被拒绝，即使 token 被复用也无法写入');
    } else {
      add('P-TOKEN-UNIQUE', C102, 'sound', 'service.tokenMode=strictly-increasing：不同租约的 token 不会相等，nonstrict 的相等放行不会被触发');
    }
  }

  // ── P-TOKEN-ORDER → FP103：token 不得由客户端自选 ─────────────
  const C103 = 'fencing token 由锁服务按全局顺序发放，陈旧持有者不会持有比新持有者更大的 token';
  if (!blocked('P-TOKEN-ORDER', C103, [['service', 'tokenMode'], ['resource', 'fencingCheck'], ['holder', 'tokenPresentation'], ['service', 'renewAfterExpiry']])) {
    if (S.tokenMode !== 'client-chosen') {
      add('P-TOKEN-ORDER', C103, 'sound', `service.tokenMode=${S.tokenMode}：token 不是由客户端自选（复用风险见 P-TOKEN-UNIQUE）`);
    } else if (H.tokenPresentation === 'acquire-only') {
      add('P-TOKEN-ORDER', C103, 'sound', '写入不携带 token（见 P-TOKEN-PRESENT）：token 大小顺序无从被资源侧看到');
    } else if (R.fencingCheck === 'none') {
      add('P-TOKEN-ORDER', C103, 'sound', '资源侧不校验 token（见 P-FENCING）：token 大小顺序不起作用');
    } else if (S.renewAfterExpiry === 'revive') {
      add('P-TOKEN-ORDER', C103, 'sound', '过期租约可被续期复活（见 P-RENEW-AFTER-EXPIRY）：陈旧持有者在复活后不再陈旧，其越序写入由续期复活说明');
    } else {
      add('P-TOKEN-ORDER', C103, 'unsound', 'service.tokenMode=client-chosen：陈旧持有者 A 的 token（1000）大于新持有者 B（500），资源侧仍接受了 A 的陈旧写入');
    }
  }

  // ── P-EXCLUSIVE → FP104：旧租约有效时不得发放新租约 ───────────
  const C104 = '锁服务不会在旧租约仍然有效时发放新租约';
  if (!blocked('P-EXCLUSIVE', C104, [['service', 'acquire']])) {
    if (S.acquire === 'exclusive') {
      add('P-EXCLUSIVE', C104, 'sound', 'service.acquire=exclusive：旧租约有效时拒绝新租约请求');
    } else {
      add('P-EXCLUSIVE', C104, 'unsound', 'service.acquire=nonexclusive：锁服务在 A 的租约仍然有效时向 B 发放了新租约，两个持有者同时持锁');
    }
  }

  // ── P-RENEW-AFTER-EXPIRY → FP105：过期租约不得复活 ────────────
  const C105 = '过期租约不能被续期复活';
  if (!blocked('P-RENEW-AFTER-EXPIRY', C105, [['service', 'renewAfterExpiry']])) {
    if (S.renewAfterExpiry === 'reject') {
      add('P-RENEW-AFTER-EXPIRY', C105, 'sound', 'service.renewAfterExpiry=reject：过期后的续期请求被拒绝');
    } else {
      add('P-RENEW-AFTER-EXPIRY', C105, 'unsound', 'service.renewAfterExpiry=revive：过期租约被续期复活（保留原 token、延长到期时间），与新持有者的租约并存');
    }
  }

  // ── P-LEASE-COVER → FP106（提示）：租约覆盖整个操作 ───────────
  const C106 = '租约覆盖整个操作（自动续期，或 workMs < ttlMs）';
  if (!blocked('P-LEASE-COVER', C106, [['holder', 'renewal']])) {
    if (H.renewal === 'before-expiry') {
      add('P-LEASE-COVER', C106, 'sound', 'holder.renewal=before-expiry：操作期间会自动续期');
    } else if (L.workMs < L.ttlMs) {
      add('P-LEASE-COVER', C106, 'sound', `lease.workMs=${L.workMs} < lease.ttlMs=${L.ttlMs}：单次操作在首个租约内完成，无需续期`);
    } else {
      add('P-LEASE-COVER', C106, 'warning', `holder.renewal=none 且 lease.workMs=${L.workMs} >= lease.ttlMs=${L.ttlMs}：租约在操作完成前（或恰好完成时）到期，操作期间出现无租约窗口（若写入未被 fencing 拦住则可能被接受；本次操作也会失败）`);
    }
  }

  // ── P-TOKEN-PRESENT → FP107：每次写入携带 token ───────────────
  const C107 = '持有者在每次写入时都携带 fencing token';
  if (!blocked('P-TOKEN-PRESENT', C107, [['holder', 'tokenPresentation']])) {
    if (H.tokenPresentation === 'every-write') {
      add('P-TOKEN-PRESENT', C107, 'sound', 'holder.tokenPresentation=every-write：每次写入都携带当前租约的 token');
    } else {
      add('P-TOKEN-PRESENT', C107, 'unsound', 'holder.tokenPresentation=acquire-only：写入不携带 token，资源侧无法按 token 拒绝陈旧持有者，陈旧写入被接受');
    }
  }

  // ── P-CLOCK-MARGIN → FP108（提示）：续期提前量吸收时钟偏差 ────
  const C108 = '续期提前量足以吸收时钟偏差（skewMs < renewMarginMs）';
  if (!blocked('P-CLOCK-MARGIN', C108, [['holder', 'renewal']])) {
    if (H.renewal !== 'before-expiry') {
      add('P-CLOCK-MARGIN', C108, 'sound', 'holder.renewal 不是 before-expiry：不会自动续期，不存在续期晚到');
    } else if (L.workMs < L.ttlMs) {
      add('P-CLOCK-MARGIN', C108, 'sound', `lease.workMs=${L.workMs} < lease.ttlMs=${L.ttlMs}：单次操作在首个租约内完成，不需要续期`);
    } else if (C.skewMs < L.renewMarginMs) {
      add('P-CLOCK-MARGIN', C108, 'sound', `clock.skewMs=${C.skewMs} < lease.renewMarginMs=${L.renewMarginMs}：续期时刻最晚在到期前 ${L.renewMarginMs - C.skewMs}ms 到达`);
    } else {
      add('P-CLOCK-MARGIN', C108, 'warning', `clock.skewMs=${C.skewMs} >= lease.renewMarginMs=${L.renewMarginMs}：续期定时器最多晚到 ${C.skewMs}ms，会晚于到期时刻（到期后 ${C.skewMs - L.renewMarginMs}ms 才发起），租约在续期前失效`);
    }
  }

  return {
    status: combineProofStatuses(obligations.map((o) => o.status)),
    obligations,
    opaqueDials: opaque,
  };
}
