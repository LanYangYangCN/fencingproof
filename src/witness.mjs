// L2：见证搜索 —— 构造**具体场景**，真的跑求值器（engine.simulate），只在违规真的成立时才出见证。
//
// ── 每条规则码配一个专用探针（铁律 24/83/160/161）────────────────
//   探针只在相关 dial 不是 opaque 时构造场景；跑完后由 check() 直接看**求值器的观测结果**，
//   不看策略字段本身。必要性受控实验：只把根因 dial 改回默认（安全）值，该见证必须消失
//   → necessity='controlled'；若原策略上被别的 dial 遮蔽，则隔离其它偏离 dial 后仍能独立复现，
//   且再改回该 dial 后消失 → necessity='masked'。
//
// ── 8 种见证形态与规则码一一对应（KIND_OF_CODE）──────────────────
//   形态表由 sync 门禁与规则表双向核对。

import { simulate } from './engine.mjs';
import { DEFAULTS, DIAL_NAMES, clonePolicy } from './policy.mjs';

export const KIND_OF_CODE = {
  FP101: 'no-fencing-check',
  FP102: 'token-reuse-nonstrict',
  FP103: 'client-chosen-token',
  FP104: 'nonexclusive-grant',
  FP105: 'renew-after-expiry',
  FP106: 'lease-too-short',
  FP107: 'token-not-presented',
  FP108: 'renew-margin-below-skew',
};

export const ALL_DIALS = DIAL_NAMES;

export function isDeviant(policy, name) {
  const [section, key] = name.split('.');
  const v = policy?.[section]?.[key];
  return v !== undefined && v !== 'opaque' && v !== DEFAULTS[name];
}

// 默认值落回该策略的合法域：数值默认值（ttlMs=30000 / renewMarginMs=5000）在极小租约下可能违反
// 「renewMarginMs < ttlMs」的跨字段约束（例如 ttlMs=10、renewMarginMs=0 的策略），直接写默认值会
// 让求值器抛「场景数值不合法」—— 复位后的值必须仍是该策略能求值的场景（取域内最接近默认的合法值）。
function defaultFor(policy, name) {
  let v = DEFAULTS[name];
  if (name === 'lease.renewMarginMs' && v >= policy.lease.ttlMs) v = policy.lease.ttlMs - 1;
  if (name === 'lease.ttlMs' && v <= policy.lease.renewMarginMs) v = policy.lease.renewMarginMs + 1;
  return v;
}

// 把某个 dial 改回默认（安全基线）值，其余 dial 原样复制。
export function resetDial(policy, name) {
  if (!DIAL_NAMES.includes(name)) throw new Error(`未知 dial：${name}`);
  const [section, key] = name.split('.');
  const c = clonePolicy(policy);
  c[section][key] = defaultFor(policy, name);
  return c;
}

// 隔离一个 dial：把它**以外**的所有行为 dial 都改回默认值。
// 例外：lease.ttlMs / lease.workMs 是场景参数（租约多长、操作多久），不是被归因的缺陷，
// 隔离时原样保留 —— 否则「操作时长超过租约、需要续期」这一前提会被隔离本身抹掉，
// 导致 FP108 这类「两个偏离各自都足以触发」的场景永远得不到 masked 归因。
const SCENARIO_DIALS = new Set(['lease.ttlMs', 'lease.workMs']);

export function isolateDial(policy, name) {
  if (!DIAL_NAMES.includes(name)) throw new Error(`未知 dial：${name}`);
  const c = clonePolicy(policy);
  for (const d of DIAL_NAMES) {
    if (d === name || SCENARIO_DIALS.has(d)) continue;
    const [section, key] = d.split('.');
    c[section][key] = defaultFor(policy, d);
  }
  return c;
}

// 必要性归因：holds(policy) 为真时，找一条「只把根因 dial 改回默认值见证就消失」的受控路径；
// 找不到再看隔离其它偏离后能否独立复现（masked）。返回 { root, necessity } 或 null。
export function necessityOf(policy, holds, candidates) {
  if (!holds(policy)) return null;
  for (const name of candidates) {
    if (!isDeviant(policy, name)) continue;
    if (!holds(resetDial(policy, name))) return { root: name, necessity: 'controlled' };
  }
  for (const name of candidates) {
    if (!isDeviant(policy, name)) continue;
    const iso = isolateDial(policy, name);
    if (isDeviant(iso, name) && holds(iso) && !holds(resetDial(iso, name))) {
      return { root: name, necessity: 'masked' };
    }
  }
  return null;
}

// 场景由策略的数值 dial 生成；重置数值 dial 会同时改变场景（例如 skewMs → 0 让续期准时）。
export function buildScenario(policy, kind) {
  return {
    kind,
    ttlMs: policy.lease.ttlMs,
    workMs: policy.lease.workMs,
    renewMarginMs: policy.lease.renewMarginMs,
    skewMs: policy.clock.skewMs,
  };
}

const tokenText = (t) => (t === null || t === undefined ? '未携带' : String(t));

// ── 专用探针表 ────────────────────────────────────────────────
function probes() {
  const P = (code, kind, relevant, check, candidates, message) => ({ code, kind, relevant, check, candidates, message });
  return [
    P('FP101', 'stale-after-newer',
      [['resource', 'fencingCheck'], ['holder', 'tokenPresentation']],
      (res) => res.lateWrite.accepted === true && res.lateWrite.tokenPresented === true && res.lateWrite.fencingCheck === 'none',
      ['resource.fencingCheck'],
      (res) => {
        const lw = res.lateWrite;
        return `A 的陈旧写入（t=${lw.at}，token=${tokenText(lw.token)}，高水位 ${lw.highWaterBefore}）被接受：资源侧 fencingCheck=none，不校验任何 token`;
      }),

    P('FP102', 'stale-after-newer',
      [['resource', 'fencingCheck'], ['service', 'tokenMode'], ['holder', 'tokenPresentation']],
      (res) => res.lateWrite.accepted === true && res.lateWrite.tokenPresented === true
        && res.lateWrite.fencingCheck === 'nonstrict' && res.lateWrite.decision === 'accepted-equal',
      ['service.tokenMode', 'resource.fencingCheck'],
      (res) => {
        const lw = res.lateWrite;
        return `B 以复用 token=${tokenText(res.bWrite?.token)} 写入后，A 在 t=${lw.at} 以同一 token=${tokenText(lw.token)} 写入被接受：nonstrict 放行相等 token（高水位 ${lw.highWaterBefore}）`;
      }),

    P('FP103', 'stale-after-newer',
      [['service', 'tokenMode'], ['resource', 'fencingCheck'], ['holder', 'tokenPresentation'], ['service', 'renewAfterExpiry']],
      (res) => res.lateWrite.accepted === true && res.lateWrite.tokenPresented === true
        && res.lateWrite.fencingCheck !== 'none' && res.lateWrite.decision === 'accepted-higher'
        && res.lateWrite.leaseActive === false && res.renewal.acceptedAfterExpiry === false,
      ['service.tokenMode'],
      (res) => {
        const lw = res.lateWrite;
        return `B 的 token=${tokenText(res.bWrite?.token)}，陈旧持有者 A 的 token=${tokenText(lw.token)} 更大，A 在 t=${lw.at} 的写入被接受：客户端自选 token 不保证跨持有者单调`;
      }),

    P('FP104', 'concurrent-grant',
      [['service', 'acquire']],
      (res) => res.bGrantedWhileAActive === true,
      ['service.acquire'],
      (res) => `B 在 t=${res.grantB.at} 获得租约（token=${tokenText(res.grantB.token)}），此时 A 的租约仍未到期（到期 ${res.grantA.expiry}）：两个持有者同时持锁`),

    P('FP105', 'stale-after-newer',
      [['service', 'renewAfterExpiry']],
      (res) => res.renewal.acceptedAfterExpiry === true,
      ['service.renewAfterExpiry'],
      (res) => `A 的租约在 t=${res.grantA.expiry} 到期，t=${res.renewal.at} 的续期请求被接受（复活至到期 ${res.renewal.expiry}，保留 token=${tokenText(res.renewal.token)}）：过期租约复活，与新持有者 B 的租约并存`),

    P('FP106', 'normal-work',
      [['holder', 'renewal']],
      (res) => res.leaseEndedReason === 'expired-no-renewal',
      ['holder.renewal'],
      (res, scenario) => `A 的租约在 t=${res.grantA.expiry} 到期，写入发生在 t=${res.write.at}（到期后 ${res.write.at - res.grantA.expiry}ms）：renewal=none 且 workMs=${scenario.workMs} >= ttlMs=${scenario.ttlMs}，租约未覆盖操作`),

    P('FP107', 'stale-after-newer',
      [['holder', 'tokenPresentation']],
      (res) => res.lateWrite.accepted === true && res.lateWrite.tokenPresented === false,
      ['holder.tokenPresentation'],
      (res) => {
        const lw = res.lateWrite;
        return `A 的陈旧写入（t=${lw.at}，未携带 token）被接受：tokenPresentation=acquire-only，资源侧无从按 token 拒绝`;
      }),

    P('FP108', 'late-renewal',
      [['holder', 'renewal']],
      (res) => res.autoRenew === true && res.needsRenewal === true && res.renewal.expiredAtRenew === true,
      ['clock.skewMs', 'lease.renewMarginMs', 'holder.renewal'],
      (res, scenario) => `续期定时器在 t=${res.renewal.at} 触发，租约已在 t=${res.grantA.expiry} 到期（晚 ${res.renewal.at - res.grantA.expiry}ms）：skewMs=${scenario.skewMs} >= renewMarginMs=${scenario.renewMarginMs}`),
  ];
}

export function collectWitnesses(policy) {
  const out = [];
  for (const probe of probes()) {
    if (probe.relevant.some(([s, d]) => policy[s][d] === 'opaque')) continue;
    const holds = (p) => probe.check(simulate(p, buildScenario(p, probe.kind)));
    if (!holds(policy)) continue;
    const nec = necessityOf(policy, holds, probe.candidates);
    if (!nec) continue;
    const evalPolicy = nec.necessity === 'masked' ? isolateDial(policy, nec.root) : policy;
    const scenario = buildScenario(evalPolicy, probe.kind);
    const res = simulate(evalPolicy, scenario);
    if (!probe.check(res)) continue;
    const { events, ...observation } = res;
    out.push({
      code: probe.code,
      message: probe.message(res, scenario),
      witness: {
        kind: KIND_OF_CODE[probe.code],
        rootDial: nec.root,
        necessity: nec.necessity,
        scenario,
        trace: events,
        observation,
      },
    });
  }
  return out;
}
