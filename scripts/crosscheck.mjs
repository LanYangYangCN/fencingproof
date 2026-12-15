// 门禁⑥：与独立重实现交叉验证。
//
// 本工具的核心主张是「求值器按半开区间租约语义与策略声明的 dial 运行、每条见证真的复现了它声称的
// 违规、结论由发现独立决定」。这些主张不能由实现自己证明，所以这里用 **不经过 proof.mjs /
// witness.mjs** 的独立路径逐点对账：
//
//   A. 租约 / fencing token 语义向量表：手写期望（接受 / 拒绝 / 高水位 / 续期时刻）↔ 独立参考求值器 ↔ engine.simulate；
//   B. engine.simulate vs 独立重写的参考求值器：策略网格 × 场景网格逐字段比对；
//   C. 见证复核：每条见证的场景用参考求值器重跑 + 独立语义谓词确认它真的构成它声称的违规，
//      必要性归因（controlled / masked 及根因 dial 的选取顺序）由参考实现完整重算；
//   D. 结论 / 退出码 / opaque dial 列表 / 发现顺序 / 见证集合由发现与策略独立重算；
//   E. 策略网格不变量：枚举全组合 × 边界数值（15552 份策略）不抛错、不出现两层矛盾 FP111、结论与发现一致；
//   F. 受控实验：把被对账的对象改坏，对账器必须报红（不是只会打印「一致」的机器）。

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  simulate, validatePolicy, auditPolicy, RULES_BY_CODE, exitCodeForVerdict,
} from '../src/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const FIX = join(ROOT, 'examples', 'fixtures');

// ── 独立参照实现（不 import proof.mjs / witness.mjs；自己的默认值表、自己的求值循环）──

const REF_DEFAULTS = {
  'service.acquire': 'exclusive',
  'service.renewAfterExpiry': 'reject',
  'service.tokenMode': 'strictly-increasing',
  'holder.renewal': 'before-expiry',
  'holder.tokenPresentation': 'every-write',
  'resource.fencingCheck': 'strict',
  'lease.ttlMs': 30000,
  'lease.workMs': 10000,
  'lease.renewMarginMs': 5000,
  'clock.skewMs': 0,
};
const REF_ENUM_DIALS = [
  'service.acquire', 'service.renewAfterExpiry', 'service.tokenMode',
  'holder.renewal', 'holder.tokenPresentation', 'resource.fencingCheck',
];
const REF_NUMERIC_DIALS = ['lease.ttlMs', 'lease.workMs', 'lease.renewMarginMs', 'clock.skewMs'];
const REF_DIALS = [...REF_ENUM_DIALS, ...REF_NUMERIC_DIALS];
const REF_SCENARIO_DIALS = new Set(['lease.ttlMs', 'lease.workMs']);
const REF_KINDS = ['stale-after-newer', 'concurrent-grant', 'normal-work', 'late-renewal'];

function refEffective(policy) {
  const out = {};
  for (const d of REF_DIALS) {
    const [section, key] = d.split('.');
    let v = policy?.[section]?.[key];
    if (REF_ENUM_DIALS.includes(d)) {
      if (v === undefined || v === 'opaque') v = REF_DEFAULTS[d];
    } else if (v === undefined) {
      v = REF_DEFAULTS[d];
    }
    out[d] = v;
  }
  return out;
}

function refGet(policy, name) {
  const [section, key] = name.split('.');
  return policy?.[section]?.[key];
}

// 默认值落回合法域（与 witness.mjs 的 defaultFor 同规则，但独立写出）：
// renewMarginMs 默认 5000 在极小租约下会 >= ttlMs；ttlMs 默认 30000 可能 <= renewMarginMs。
function refDefaultFor(policy, name) {
  let v = REF_DEFAULTS[name];
  if (name === 'lease.renewMarginMs' && v >= policy.lease.ttlMs) v = policy.lease.ttlMs - 1;
  if (name === 'lease.ttlMs' && v <= policy.lease.renewMarginMs) v = policy.lease.renewMarginMs + 1;
  return v;
}

function refDeviant(policy, name) {
  const v = refGet(policy, name);
  return v !== undefined && v !== 'opaque' && v !== REF_DEFAULTS[name];
}

function refSet(policy, name, value) {
  const [section, key] = name.split('.');
  return { ...policy, [section]: { ...policy[section], [key]: value } };
}

function refResetDial(policy, name) {
  if (!REF_DIALS.includes(name)) throw new Error(`未知 dial：${name}`);
  return refSet(policy, name, refDefaultFor(policy, name));
}

function refIsolateDial(policy, name) {
  if (!REF_DIALS.includes(name)) throw new Error(`未知 dial：${name}`);
  let out = policy;
  for (const d of REF_DIALS) {
    if (d === name || REF_SCENARIO_DIALS.has(d)) continue;
    out = refSet(out, d, refDefaultFor(policy, d));
  }
  return out;
}

function refScenarioFromPolicy(policy, kind) {
  return {
    kind,
    ttlMs: policy.lease.ttlMs,
    workMs: policy.lease.workMs,
    renewMarginMs: policy.lease.renewMarginMs,
    skewMs: policy.clock.skewMs,
  };
}

function refSimulate(policy, scenario) {
  if (scenario === null || typeof scenario !== 'object' || Array.isArray(scenario)) {
    throw new Error('场景必须是对象');
  }
  const eff = refEffective(policy);
  const sc = {
    kind: scenario.kind,
    ttlMs: scenario.ttlMs ?? eff['lease.ttlMs'],
    workMs: scenario.workMs ?? eff['lease.workMs'],
    renewMarginMs: scenario.renewMarginMs ?? eff['lease.renewMarginMs'],
    skewMs: scenario.skewMs ?? eff['clock.skewMs'],
  };
  if (!REF_KINDS.includes(sc.kind)) throw new Error(`未知场景类型：${sc.kind}`);
  if (sc.ttlMs <= 0 || sc.workMs <= 0 || sc.renewMarginMs < 0 || sc.renewMarginMs >= sc.ttlMs || sc.skewMs < 0) {
    throw new Error('场景数值不合法');
  }

  const st = { leases: {}, highWater: 0, nextToken: 0, events: [] };
  const isActive = (h, at) => !!st.leases[h] && at < st.leases[h].expiry;
  const anyActive = (at) => Object.keys(st.leases).some((h) => at < st.leases[h].expiry);
  const otherActive = (h, at) => Object.keys(st.leases).some((k) => k !== h && at < st.leases[k].expiry);
  const mint = (h) => {
    const m = eff['service.tokenMode'];
    if (m === 'strictly-increasing') { st.nextToken += 1; return st.nextToken; }
    if (m === 'reused') return 1;
    return h === 'A' ? 1000 : 500;
  };
  const doGrant = (h, at, ttl) => {
    if (eff['service.acquire'] === 'exclusive' && anyActive(at)) {
      const ev = { at, type: 'grant', holder: h, granted: false, reason: 'lease-active' };
      st.events.push(ev);
      return ev;
    }
    const token = mint(h);
    const expiry = at + ttl;
    st.leases[h] = { token, expiry, start: at };
    const ev = { at, type: 'grant', holder: h, granted: true, token, expiry };
    st.events.push(ev);
    return ev;
  };
  const doRenew = (h, at, ttl) => {
    const lease = st.leases[h];
    if (!lease || at >= lease.expiry) {
      if (eff['service.renewAfterExpiry'] === 'revive' && lease) {
        lease.expiry = at + ttl;
        const ev = {
          at, type: 'renew', holder: h, granted: true, expiredAtRenew: true, acceptedAfterExpiry: true,
          token: lease.token, expiry: lease.expiry, concurrentWithOther: otherActive(h, at),
        };
        st.events.push(ev);
        return ev;
      }
      const ev = { at, type: 'renew', holder: h, granted: false, expiredAtRenew: true, acceptedAfterExpiry: false, reason: 'lease-expired' };
      st.events.push(ev);
      return ev;
    }
    lease.expiry = at + ttl;
    const ev = {
      at, type: 'renew', holder: h, granted: true, expiredAtRenew: false, acceptedAfterExpiry: false,
      token: lease.token, expiry: lease.expiry,
    };
    st.events.push(ev);
    return ev;
  };
  const doWrite = (h, at) => {
    const lease = st.leases[h];
    const leaseActive = !!lease && at < lease.expiry;
    const presented = eff['holder.tokenPresentation'] === 'every-write' && !!lease;
    const token = presented ? lease.token : null;
    const check = eff['resource.fencingCheck'];
    const hwBefore = st.highWater;
    let accepted = false;
    let decision = 'no-lease';
    if (!lease) decision = 'no-lease';
    else if (!presented) {
      accepted = true;
      decision = check === 'none' ? 'accepted-no-check' : 'accepted-missing-token';
    } else if (check === 'none') {
      accepted = true;
      decision = 'accepted-no-check';
    } else if (check === 'strict') {
      if (token > hwBefore) { accepted = true; decision = 'accepted-higher'; st.highWater = token; }
      else if (token === hwBefore) decision = 'rejected-equal';
      else decision = 'rejected-lower';
    } else if (token > hwBefore) {
      accepted = true; decision = 'accepted-higher'; st.highWater = token;
    } else if (token === hwBefore) {
      accepted = true; decision = 'accepted-equal';
    } else {
      decision = 'rejected-lower';
    }
    const ev = {
      at, type: 'write', holder: h, token, tokenPresented: presented, fencingCheck: check, leaseActive,
      accepted, decision, highWaterBefore: hwBefore, highWaterAfter: st.highWater,
    };
    st.events.push(ev);
    return ev;
  };

  const { ttlMs, workMs, renewMarginMs, skewMs } = sc;

  if (sc.kind === 'stale-after-newer') {
    const grantA = doGrant('A', 0, ttlMs);
    const pauseStart = Math.min(Math.max(0, workMs - 1), ttlMs - renewMarginMs);
    const resumeAt = ttlMs + 3;
    const aWriteAt = resumeAt + Math.max(1, workMs - pauseStart);
    const grantB = doGrant('B', ttlMs + 1, ttlMs);
    const bWrite = grantB.granted ? doWrite('B', ttlMs + 2) : null;
    const renewal = doRenew('A', resumeAt, ttlMs);
    const lateWrite = doWrite('A', aWriteAt);
    return {
      kind: 'stale-after-newer',
      scenario: { kind: 'stale-after-newer', ttlMs, workMs, renewMarginMs, skewMs },
      pause: { from: pauseStart, to: resumeAt },
      grantA, grantB, bWrite, renewal, lateWrite, events: st.events,
    };
  }

  if (sc.kind === 'concurrent-grant') {
    const grantA = doGrant('A', 0, ttlMs);
    const bAt = ttlMs >= 4 ? 1 : 0;
    const aActiveAtB = isActive('A', bAt);
    const grantB = doGrant('B', bAt, ttlMs);
    const bGrantedWhileAActive = grantB.granted === true && aActiveAtB === true;
    const wA = ttlMs >= 4 ? 2 : 0;
    const wB = ttlMs >= 4 ? 3 : 0;
    const writeA = doWrite('A', wA);
    const writeB = grantB.granted ? doWrite('B', wB) : null;
    return {
      kind: 'concurrent-grant',
      scenario: { kind: 'concurrent-grant', ttlMs, workMs, renewMarginMs, skewMs },
      grantA, grantB, bGrantedWhileAActive, writeA, writeB, events: st.events,
    };
  }

  if (sc.kind === 'normal-work') {
    const grantA = doGrant('A', 0, ttlMs);
    const step = ttlMs - renewMarginMs;
    let renewalSummary;
    if (eff['holder.renewal'] === 'none') {
      renewalSummary = { mode: 'none', step, firstAt: null, count: 0, onTime: null, late: false, acceptedAfterExpiry: false };
    } else {
      const r1 = step + skewMs;
      const onTime = skewMs < renewMarginMs;
      if (onTime) {
        let count = 0;
        if (r1 < workMs) count = Math.floor((workMs - 1 - skewMs) / step);
        for (let k = 1; k <= count; k += 1) doRenew('A', k * step + skewMs, ttlMs);
        renewalSummary = { mode: 'before-expiry', step, firstAt: r1, count, onTime: true, late: false, acceptedAfterExpiry: false };
      } else if (workMs >= ttlMs && r1 < workMs) {
        const r = doRenew('A', r1, ttlMs);
        renewalSummary = { mode: 'before-expiry', step, firstAt: r1, count: 1, onTime: false, late: true, acceptedAfterExpiry: r.acceptedAfterExpiry };
      } else {
        renewalSummary = { mode: 'before-expiry', step, firstAt: r1, count: 0, onTime: false, late: r1 >= ttlMs, acceptedAfterExpiry: false };
      }
    }
    const writeEv = doWrite('A', workMs);
    let leaseEndedReason;
    if (writeEv.leaseActive) leaseEndedReason = 'active';
    else if (eff['holder.renewal'] === 'none') leaseEndedReason = 'expired-no-renewal';
    else leaseEndedReason = 'renewal-late';
    return {
      kind: 'normal-work',
      scenario: { kind: 'normal-work', ttlMs, workMs, renewMarginMs, skewMs },
      grantA, renewalSummary, write: writeEv, leaseEndedReason, events: st.events,
    };
  }

  const grantA = doGrant('A', 0, ttlMs);
  const autoRenew = eff['holder.renewal'] === 'before-expiry';
  const needsRenewal = workMs >= ttlMs;
  const at = ttlMs - renewMarginMs + skewMs;
  const renewal = doRenew('A', at, ttlMs);
  return {
    kind: 'late-renewal',
    scenario: { kind: 'late-renewal', ttlMs, workMs, renewMarginMs, skewMs },
    grantA, autoRenew, needsRenewal, renewal, events: st.events,
  };
}

// ── 见证谓词 / 必要性归因 / 探针相关 dial 的独立重写 ─────────────────

const REF_SCENARIO_KIND = {
  FP101: 'stale-after-newer',
  FP102: 'stale-after-newer',
  FP103: 'stale-after-newer',
  FP104: 'concurrent-grant',
  FP105: 'stale-after-newer',
  FP106: 'normal-work',
  FP107: 'stale-after-newer',
  FP108: 'late-renewal',
};

const REF_CANDIDATES = {
  FP101: ['resource.fencingCheck'],
  FP102: ['service.tokenMode', 'resource.fencingCheck'],
  FP103: ['service.tokenMode'],
  FP104: ['service.acquire'],
  FP105: ['service.renewAfterExpiry'],
  FP106: ['holder.renewal'],
  FP107: ['holder.tokenPresentation'],
  FP108: ['clock.skewMs', 'lease.renewMarginMs', 'holder.renewal'],
};

const REF_RELEVANT = {
  FP101: [['resource', 'fencingCheck'], ['holder', 'tokenPresentation']],
  FP102: [['resource', 'fencingCheck'], ['service', 'tokenMode'], ['holder', 'tokenPresentation']],
  FP103: [['service', 'tokenMode'], ['resource', 'fencingCheck'], ['holder', 'tokenPresentation'], ['service', 'renewAfterExpiry']],
  FP104: [['service', 'acquire']],
  FP105: [['service', 'renewAfterExpiry']],
  FP106: [['holder', 'renewal']],
  FP107: [['holder', 'tokenPresentation']],
  FP108: [['holder', 'renewal']],
};

const WITNESS_PREDICATES = {
  FP101: (res) => res.lateWrite?.accepted === true && res.lateWrite.tokenPresented === true
    && res.lateWrite.fencingCheck === 'none',
  FP102: (res) => res.lateWrite?.accepted === true && res.lateWrite.tokenPresented === true
    && res.lateWrite.fencingCheck === 'nonstrict' && res.lateWrite.decision === 'accepted-equal'
    && res.bWrite?.token === res.lateWrite.token,
  FP103: (res) => res.lateWrite?.accepted === true && res.lateWrite.tokenPresented === true
    && res.lateWrite.fencingCheck !== 'none' && res.lateWrite.decision === 'accepted-higher'
    && res.lateWrite.leaseActive === false && res.lateWrite.token > res.bWrite?.token,
  FP104: (res) => res.bGrantedWhileAActive === true && res.grantA?.granted === true && res.grantB?.granted === true,
  FP105: (res) => res.renewal?.acceptedAfterExpiry === true && res.renewal.granted === true && res.renewal.expiredAtRenew === true,
  FP106: (res) => res.leaseEndedReason === 'expired-no-renewal' && res.write?.leaseActive === false
    && res.write.at >= res.grantA.expiry,
  FP107: (res) => res.lateWrite?.accepted === true && res.lateWrite.tokenPresented === false,
  FP108: (res) => res.autoRenew === true && res.needsRenewal === true
    && res.renewal?.expiredAtRenew === true && res.renewal.granted === false,
};

const stable = (value) => {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

// ── A. 语义向量表 ──────────────────────────────────────────────────

// 每条向量：[说明, 策略覆盖, 场景, 期望（点路径 → 值）]
const VECTORS = [
  ['默认严格口径 stale：A 的陈旧写入被 strict 拒绝（B 已以 token=2 写入）', {}, { kind: 'stale-after-newer' },
    [['lateWrite.accepted', false], ['lateWrite.decision', 'rejected-lower'], ['lateWrite.leaseActive', false],
      ['lateWrite.token', 1], ['lateWrite.highWaterBefore', 2], ['bWrite.accepted', true], ['bWrite.decision', 'accepted-higher'],
      ['renewal.granted', false], ['renewal.reason', 'lease-expired'], ['renewal.expiredAtRenew', true],
      ['events.1.holder', 'B'], ['events.1.granted', true]]],

  ['fencingCheck=none：资源侧不校验，陈旧写入被接受且高水位始终为 0', { resource: { fencingCheck: 'none' } }, { kind: 'stale-after-newer' },
    [['lateWrite.accepted', true], ['lateWrite.decision', 'accepted-no-check'], ['lateWrite.highWaterBefore', 0],
      ['lateWrite.highWaterAfter', 0], ['bWrite.accepted', true], ['bWrite.decision', 'accepted-no-check'],
      ['bWrite.highWaterAfter', 0]]],

  ['fencingCheck=nonstrict 且 token 严格递增：token=1 < 高水位 2 → 仍被拒', { resource: { fencingCheck: 'nonstrict' } }, { kind: 'stale-after-newer' },
    [['lateWrite.accepted', false], ['lateWrite.decision', 'rejected-lower'], ['bWrite.decision', 'accepted-higher']]],

  ['nonstrict + token 复用：B 写入后高水位 1，A 以同一 token=1 写入被接受（accepted-equal）', { resource: { fencingCheck: 'nonstrict' }, service: { tokenMode: 'reused' } }, { kind: 'stale-after-newer' },
    [['grantA.token', 1], ['grantB.token', 1], ['bWrite.decision', 'accepted-higher'], ['bWrite.highWaterAfter', 1],
      ['lateWrite.accepted', true], ['lateWrite.decision', 'accepted-equal'], ['lateWrite.highWaterBefore', 1], ['lateWrite.highWaterAfter', 1]]],

  ['strict + token 复用：相等 token 被拒（rejected-equal），高水位停在 1', { service: { tokenMode: 'reused' } }, { kind: 'stale-after-newer' },
    [['bWrite.decision', 'accepted-higher'], ['lateWrite.accepted', false], ['lateWrite.decision', 'rejected-equal'], ['lateWrite.highWaterBefore', 1]]],

  ['client-chosen：A 自选 token=1000 > B 的 500，陈旧写入被 strict 接受', { service: { tokenMode: 'client-chosen' } }, { kind: 'stale-after-newer' },
    [['grantA.token', 1000], ['grantB.token', 500], ['bWrite.token', 500], ['bWrite.accepted', true],
      ['lateWrite.token', 1000], ['lateWrite.accepted', true], ['lateWrite.decision', 'accepted-higher'],
      ['lateWrite.highWaterBefore', 500], ['lateWrite.highWaterAfter', 1000]]],

  ['acquire=nonexclusive：A 租约有效时 B 仍获授，两个持有者同时持锁', { service: { acquire: 'nonexclusive' } }, { kind: 'stale-after-newer' },
    [['grantB.granted', true], ['grantB.token', 2], ['bWrite.accepted', true], ['lateWrite.token', 1], ['lateWrite.decision', 'rejected-lower']]],

  ['acquire=exclusive 只在租约有效时拦新租约：stale 场景里 B 在 t=30001（A 已到期）仍获授 token=2', {}, { kind: 'stale-after-newer' },
    [['grantB.granted', true], ['grantB.token', 2], ['bWrite.accepted', true],
      ['lateWrite.accepted', false], ['lateWrite.decision', 'rejected-lower'], ['lateWrite.highWaterBefore', 2]]],

  ['renewAfterExpiry=revive：A 的过期续期被接受、复活到 resumeAt+ttl 并保留 token=1', { service: { renewAfterExpiry: 'revive' } }, { kind: 'stale-after-newer' },
    [['renewal.granted', true], ['renewal.acceptedAfterExpiry', true], ['renewal.expiredAtRenew', true],
      ['renewal.concurrentWithOther', true], ['renewal.expiry', 60003], ['renewal.token', 1],
      ['lateWrite.leaseActive', true], ['lateWrite.accepted', false], ['lateWrite.decision', 'rejected-lower']]],

  ['revive + acquire-only：复活后写入不带 token → accepted-missing-token', { service: { renewAfterExpiry: 'revive' }, holder: { tokenPresentation: 'acquire-only' } }, { kind: 'stale-after-newer' },
    [['renewal.acceptedAfterExpiry', true], ['lateWrite.tokenPresented', false], ['lateWrite.token', null],
      ['lateWrite.accepted', true], ['lateWrite.decision', 'accepted-missing-token']]],

  ['tokenPresentation=acquire-only + strict：写入不携带 token，资源侧无从校验，高水位不被推进', { holder: { tokenPresentation: 'acquire-only' } }, { kind: 'stale-after-newer' },
    [['lateWrite.tokenPresented', false], ['lateWrite.token', null], ['lateWrite.fencingCheck', 'strict'],
      ['lateWrite.accepted', true], ['lateWrite.decision', 'accepted-missing-token'], ['lateWrite.highWaterBefore', 0],
      ['lateWrite.highWaterAfter', 0], ['bWrite.decision', 'accepted-missing-token']]],

  ['acquire-only + fencingCheck=none：记为 accepted-no-check', { holder: { tokenPresentation: 'acquire-only' }, resource: { fencingCheck: 'none' } }, { kind: 'stale-after-newer' },
    [['lateWrite.accepted', true], ['lateWrite.decision', 'accepted-no-check']]],

  ['acquire-only + nonstrict：仍记为 accepted-missing-token', { holder: { tokenPresentation: 'acquire-only' }, resource: { fencingCheck: 'nonstrict' } }, { kind: 'stale-after-newer' },
    [['lateWrite.accepted', true], ['lateWrite.decision', 'accepted-missing-token']]],

  ['normal-work 默认：workMs=10000 在首个租约内完成，不续期', {}, { kind: 'normal-work' },
    [['renewalSummary.count', 0], ['renewalSummary.onTime', true], ['renewalSummary.step', 25000],
      ['events.length', 2], ['leaseEndedReason', 'active'], ['write.at', 10000], ['write.leaseActive', true],
      ['write.accepted', true], ['write.decision', 'accepted-higher']]],

  ['normal-work 长操作：workMs=60000 需要两次到期前续期（25000→55000、50000→80000）', { lease: { ttlMs: 30000, workMs: 60000, renewMarginMs: 5000 } }, { kind: 'normal-work' },
    [['renewalSummary.count', 2], ['events.length', 4], ['events.1.type', 'renew'], ['events.1.at', 25000], ['events.1.expiry', 55000],
      ['events.2.at', 50000], ['events.2.expiry', 80000], ['events.2.granted', true], ['leaseEndedReason', 'active'],
      ['write.at', 60000], ['write.leaseActive', true], ['write.accepted', true]]],

  ['normal-work renewal=none 且 workMs=40000 > ttl：租约到期后写入（未过期窗口）', { holder: { renewal: 'none' }, lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 } }, { kind: 'normal-work' },
    [['renewalSummary.mode', 'none'], ['renewalSummary.count', 0], ['leaseEndedReason', 'expired-no-renewal'],
      ['write.leaseActive', false], ['write.at', 40000], ['write.token', 1], ['write.accepted', true], ['write.decision', 'accepted-higher']]],

  ['normal-work renewal=none 且 workMs=ttl=30000：写入恰在到期时刻（半开区间 → 已过期）', { holder: { renewal: 'none' }, lease: { ttlMs: 30000, workMs: 30000, renewMarginMs: 5000 } }, { kind: 'normal-work' },
    [['leaseEndedReason', 'expired-no-renewal'], ['write.at', 30000], ['write.leaseActive', false]]],

  ['normal-work renewal=none 且 workMs=29999 < ttl：写入在到期前 1ms，租约仍有效', { holder: { renewal: 'none' }, lease: { ttlMs: 30000, workMs: 29999, renewMarginMs: 5000 } }, { kind: 'normal-work' },
    [['leaseEndedReason', 'active'], ['write.at', 29999], ['write.leaseActive', true]]],

  ['normal-work 时钟偏差 6000 > 提前量 5000：续期在 t=31000 触发时租约已过期', { lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 }, clock: { skewMs: 6000 } }, { kind: 'normal-work' },
    [['renewalSummary.count', 1], ['renewalSummary.onTime', false], ['renewalSummary.late', true],
      ['events.1.type', 'renew'], ['events.1.at', 31000], ['events.1.granted', false], ['events.1.expiredAtRenew', true],
      ['leaseEndedReason', 'renewal-late'], ['write.leaseActive', false]]],

  ['normal-work 时钟偏差 == 提前量（边界）：续期在 t=30000 恰好到期 → 晚到', { lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 }, clock: { skewMs: 5000 } }, { kind: 'normal-work' },
    [['renewalSummary.onTime', false], ['renewalSummary.count', 1], ['renewalSummary.late', true],
      ['events.1.at', 30000], ['events.1.granted', false], ['leaseEndedReason', 'renewal-late']]],

  ['normal-work 时钟偏差 4000 < 提前量 5000：两次续期分别落在 29000 / 54000', { lease: { ttlMs: 30000, workMs: 60000, renewMarginMs: 5000 }, clock: { skewMs: 4000 } }, { kind: 'normal-work' },
    [['renewalSummary.count', 2], ['renewalSummary.onTime', true], ['events.length', 4],
      ['events.1.at', 29000], ['events.1.expiry', 59000], ['events.2.at', 54000], ['events.2.expiry', 84000],
      ['leaseEndedReason', 'active'], ['write.leaseActive', true]]],

  ['normal-work 场景数值取策略 dial：ttl=5000 / work=7000 / margin=1000 → 在 t=4000 续期到 9000', { lease: { ttlMs: 5000, workMs: 7000, renewMarginMs: 1000 } }, { kind: 'normal-work' },
    [['renewalSummary.step', 4000], ['renewalSummary.count', 1], ['events.1.at', 4000], ['events.1.expiry', 9000],
      ['leaseEndedReason', 'active'], ['write.at', 7000], ['write.leaseActive', true]]],

  ['normal-work 场景参数显式覆盖策略数值（场景优先）', { lease: { ttlMs: 30000, workMs: 10000, renewMarginMs: 5000 } }, { kind: 'normal-work', ttlMs: 30000, workMs: 60000, renewMarginMs: 5000, skewMs: 0 },
    [['renewalSummary.count', 2], ['events.length', 4], ['write.at', 60000], ['leaseEndedReason', 'active']]],

  ['late-renewal 默认 work=10000 < ttl：不需要续期，但定时器仍在 t=25000 准时触发', {}, { kind: 'late-renewal' },
    [['autoRenew', true], ['needsRenewal', false], ['renewal.at', 25000], ['renewal.granted', true],
      ['renewal.expiredAtRenew', false], ['renewal.expiry', 55000], ['events.length', 2]]],

  ['late-renewal 偏差 6000、work=40000：t=31000 触发，租约 30000 已到期', { lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 }, clock: { skewMs: 6000 } }, { kind: 'late-renewal' },
    [['autoRenew', true], ['needsRenewal', true], ['renewal.at', 31000], ['renewal.granted', false],
      ['renewal.expiredAtRenew', true], ['renewal.reason', 'lease-expired']]],

  ['late-renewal work==ttl（半开区间边界）：仍算需要续期', { lease: { ttlMs: 30000, workMs: 30000, renewMarginMs: 5000 }, clock: { skewMs: 6000 } }, { kind: 'late-renewal' },
    [['needsRenewal', true], ['renewal.at', 31000], ['renewal.expiredAtRenew', true]]],

  ['late-renewal 偏差 == 提前量（边界）：t=30000 恰好到期 → 晚到', { lease: { ttlMs: 30000, workMs: 30000, renewMarginMs: 5000 }, clock: { skewMs: 5000 } }, { kind: 'late-renewal' },
    [['needsRenewal', true], ['renewal.at', 30000], ['renewal.granted', false], ['renewal.expiredAtRenew', true]]],

  ['late-renewal 偏差 0：t=25000 准时续期到 55000', { lease: { ttlMs: 30000, workMs: 30000, renewMarginMs: 5000 }, clock: { skewMs: 0 } }, { kind: 'late-renewal' },
    [['needsRenewal', true], ['renewal.at', 25000], ['renewal.granted', true], ['renewal.expiry', 55000], ['renewal.expiredAtRenew', false]]],

  ['late-renewal renewal=none：autoRenew=false，但场景仍单独观察定时器触发', { holder: { renewal: 'none' }, lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 } }, { kind: 'late-renewal' },
    [['autoRenew', false], ['needsRenewal', true], ['renewal.at', 25000], ['renewal.granted', true]]],

  ['concurrent-grant nonexclusive：B 在 t=1 获授（token 2），A 在 t=2 写入、B 在 t=3 写入', { service: { acquire: 'nonexclusive' } }, { kind: 'concurrent-grant' },
    [['bGrantedWhileAActive', true], ['grantB.at', 1], ['grantB.token', 2], ['writeA.at', 2], ['writeA.accepted', true],
      ['writeA.decision', 'accepted-higher'], ['writeB.at', 3], ['writeB.accepted', true], ['writeB.decision', 'accepted-higher'],
      ['writeA.leaseActive', true], ['writeB.leaseActive', true]]],

  ['concurrent-grant exclusive：B 在 t=1 被拒（A 租约到期 30000），没有 B 的写入', {}, { kind: 'concurrent-grant' },
    [['bGrantedWhileAActive', false], ['grantB.granted', false], ['grantB.reason', 'lease-active'], ['writeB', null],
      ['writeA.accepted', true], ['writeA.highWaterAfter', 1]]],

  ['concurrent-grant ttlMs=3（<4）：所有时刻塌缩到 0', { service: { acquire: 'nonexclusive' }, lease: { ttlMs: 3, workMs: 3, renewMarginMs: 0 } }, { kind: 'concurrent-grant' },
    [['grantB.at', 0], ['grantB.granted', true], ['writeA.at', 0], ['writeB.at', 0], ['bGrantedWhileAActive', true],
      ['writeA.decision', 'accepted-higher'], ['writeB.decision', 'accepted-higher']]],
];

function pick(obj, path) {
  return path.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);
}

function checkVectors(simFn = refSimulate) {
  const problems = [];
  let checks = 0;
  for (const [name, overrides, scenario, expects] of VECTORS) {
    checks += 1;
    const policy = validatePolicy({ schema: 'fencingproof.policy.v1', name: 'vector', ...overrides });
    let refRes;
    let engRes;
    try {
      refRes = simFn(policy, scenario);
    } catch (e) {
      problems.push(`向量「${name}」：参考求值器抛错 ${e.message}`);
      continue;
    }
    try {
      engRes = simulate(policy, scenario);
    } catch (e) {
      problems.push(`向量「${name}」：engine 抛错 ${e.message}`);
      continue;
    }
    for (const [who, got] of [['参考求值器', refRes], ['engine', engRes]]) {
      for (const [path, want] of expects) {
        const actual = pick(got, path);
        if (stable(actual) !== stable(want)) {
          problems.push(`向量「${name}」：${who} 的 ${path} = ${JSON.stringify(actual)}，期望 ${JSON.stringify(want)}`);
        }
      }
    }
  }
  return { problems, checks };
}

// ── B. 求值器网格：engine.simulate vs 参考求值器 ─────────────────────

function buildPolicies() {
  const out = [];
  const add = (tag, overrides = {}) => out.push({
    tag,
    policy: validatePolicy({ schema: 'fencingproof.policy.v1', name: tag, ...overrides }),
  });
  add('default');
  const single = {
    service: {
      acquire: ['nonexclusive', 'opaque'],
      renewAfterExpiry: ['revive', 'opaque'],
      tokenMode: ['reused', 'client-chosen', 'opaque'],
    },
    holder: {
      renewal: ['none', 'opaque'],
      tokenPresentation: ['acquire-only', 'opaque'],
    },
    resource: {
      fencingCheck: ['nonstrict', 'none', 'opaque'],
    },
  };
  for (const [section, dials] of Object.entries(single)) {
    for (const [dial, vals] of Object.entries(dials)) {
      for (const v of vals) add(`${section}.${dial}=${v}`, { [section]: { [dial]: v } });
    }
  }
  const numeric = [
    ['work==ttl', { lease: { ttlMs: 30000, workMs: 30000, renewMarginMs: 5000 } }],
    ['work==ttl+1', { lease: { ttlMs: 30000, workMs: 30001, renewMarginMs: 5000 } }],
    ['work=60000', { lease: { ttlMs: 30000, workMs: 60000, renewMarginMs: 5000 } }],
    ['margin=0', { lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 0 } }],
    ['skew=4000', { clock: { skewMs: 4000 } }],
    ['skew=5000', { clock: { skewMs: 5000 } }],
    ['skew=6000', { clock: { skewMs: 6000 } }],
    ['tiny ttl=10/margin=0', { lease: { ttlMs: 10, workMs: 10, renewMarginMs: 0 } }],
    ['min ttl=2/margin=0', { lease: { ttlMs: 2, workMs: 2, renewMarginMs: 0 } }],
    ['ttl=3/work=7/margin=1', { lease: { ttlMs: 3, workMs: 7, renewMarginMs: 1 } }],
  ];
  for (const [tag, overrides] of numeric) add(`numeric:${tag}`, overrides);
  add('mixed:nonexclusive+nonstrict', { service: { acquire: 'nonexclusive' }, resource: { fencingCheck: 'nonstrict' } });
  add('mixed:reused+nonstrict', { service: { tokenMode: 'reused' }, resource: { fencingCheck: 'nonstrict' } });
  add('mixed:client-chosen+strict', { service: { tokenMode: 'client-chosen' }, resource: { fencingCheck: 'strict' } });
  add('mixed:no-renew+long', { holder: { renewal: 'none' }, lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 } });
  add('mixed:margin0+skew6000', { lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 0 }, clock: { skewMs: 6000 } });
  add('mixed:all-deviant', {
    service: { acquire: 'nonexclusive', renewAfterExpiry: 'revive', tokenMode: 'reused' },
    holder: { renewal: 'none', tokenPresentation: 'acquire-only' },
    resource: { fencingCheck: 'nonstrict' },
    lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 0 },
    clock: { skewMs: 6000 },
  });
  add('mixed:opaque+unsafe', { service: { acquire: 'nonexclusive' }, resource: { fencingCheck: 'opaque' } });
  return out;
}

const SCENARIO_GRID = [
  { kind: 'stale-after-newer' }, { kind: 'concurrent-grant' }, { kind: 'normal-work' }, { kind: 'late-renewal' },
].flatMap(({ kind }) => [
  { kind },
  { kind, ttlMs: 30000, workMs: 60000, renewMarginMs: 5000, skewMs: 0 },
  { kind, ttlMs: 30000, workMs: 30000, renewMarginMs: 5000, skewMs: 0 },
  { kind, ttlMs: 30000, workMs: 30000, renewMarginMs: 0, skewMs: 0 },
  { kind, ttlMs: 30000, workMs: 40000, renewMarginMs: 5000, skewMs: 5000 },
  { kind, ttlMs: 30000, workMs: 40000, renewMarginMs: 5000, skewMs: 6000 },
  { kind, ttlMs: 30000, workMs: 40000, renewMarginMs: 0, skewMs: 0 },
  { kind, ttlMs: 30000, workMs: 10000, renewMarginMs: 5000, skewMs: 6000 },
  { kind, ttlMs: 10, workMs: 10, renewMarginMs: 0, skewMs: 0 },
  { kind, ttlMs: 2, workMs: 2, renewMarginMs: 0, skewMs: 0 },
  { kind, ttlMs: 2, workMs: 3, renewMarginMs: 1, skewMs: 1 },
  { kind, ttlMs: 30000, workMs: 29999, renewMarginMs: 5000, skewMs: 0 },
]);

function checkEvaluator(simFn = refSimulate) {
  const problems = [];
  const policies = buildPolicies();
  let cells = 0;
  for (const { tag, policy } of policies) {
    for (const scenario of SCENARIO_GRID) {
      cells += 1;
      const eng = stable(simulate(policy, scenario));
      const ref = stable(simFn(policy, scenario));
      if (eng !== ref) {
        if (problems.length < 12) {
          problems.push(`策略 ${tag} × 场景 ${JSON.stringify(scenario)}：engine=${eng.slice(0, 220)} ≠ 参考=${ref.slice(0, 220)}`);
        } else {
          problems.push(`策略 ${tag} × 场景 ${JSON.stringify(scenario)} 不一致`);
        }
      }
    }
  }
  return { problems, policies: policies.length, scenarios: SCENARIO_GRID.length, cells };
}

// ── C. 见证复核 + D. 结论重算 ──────────────────────────────────────

function validFixtureNames() {
  return readdirSync(FIX).filter((n) => n.endsWith('.json') && !n.startsWith('invalid-')).sort();
}

// 独立重算必要性归因（与 witness.mjs 的 necessityOf 同定义，但用参考求值器与参考谓词）。
function refNecessity(policy, code) {
  const pred = WITNESS_PREDICATES[code];
  const kind = REF_SCENARIO_KIND[code];
  const candidates = REF_CANDIDATES[code];
  const holds = (p) => pred(refSimulate(p, refScenarioFromPolicy(p, kind)));
  if (!holds(policy)) return null;
  for (const c of candidates) {
    if (!refDeviant(policy, c)) continue;
    if (!holds(refResetDial(policy, c))) return { root: c, necessity: 'controlled' };
  }
  for (const c of candidates) {
    if (!refDeviant(policy, c)) continue;
    const iso = refIsolateDial(policy, c);
    if (refDeviant(iso, c) && holds(iso) && !holds(refResetDial(iso, c))) return { root: c, necessity: 'masked' };
  }
  return null;
}

function expectedWitnessCodes(policy) {
  const codes = [];
  for (const code of Object.keys(REF_SCENARIO_KIND)) {
    if (REF_RELEVANT[code].some(([s, d]) => policy[s]?.[d] === 'opaque')) continue;
    if (refNecessity(policy, code) !== null) codes.push(code);
  }
  return codes;
}

function checkWitnesses(opts = {}) {
  const problems = [];
  const predicates = opts.predicates ?? WITNESS_PREDICATES;
  let fixtures = 0;
  let witnesses = 0;
  let predicatesChecked = 0;
  let controlled = 0;
  let masked = 0;

  for (const name of validFixtureNames()) {
    fixtures += 1;
    const policy = validatePolicy(JSON.parse(readFileSync(join(FIX, name), 'utf8')));
    const res = auditPolicy(policy);

    // D. 结论 / 退出码由发现独立重算
    const hasUnsafe = res.findings.some((f) => f.severity === 'critical' || f.severity === 'error');
    const hasUnproven = res.findings.some((f) => f.severity === 'unproven');
    const expectedVerdict = hasUnsafe ? 'unsafe' : (hasUnproven ? 'unproven' : 'sound');
    if (res.verdict !== expectedVerdict) problems.push(`${name}: 结论 ${res.verdict} 与发现重算 ${expectedVerdict} 不一致`);
    const expectedExit = { sound: 0, unsafe: 1, unproven: 3 }[expectedVerdict];
    if (exitCodeForVerdict(res.verdict) !== expectedExit) {
      problems.push(`${name}: 结论 ${res.verdict} 的退出码 ${exitCodeForVerdict(res.verdict)} 与期望 ${expectedExit} 不一致`);
    }
    for (let i = 1; i < res.findings.length; i += 1) {
      if (!(Number(res.findings[i - 1].code.slice(2)) < Number(res.findings[i].code.slice(2)))) {
        problems.push(`${name}: 发现未按规则码数值升序排列（${res.findings[i - 1].code} → ${res.findings[i].code}）`);
      }
    }
    // opaque dial 列表由独立 dial 表重算（按 REF_ENUM_DIALS 的登记顺序）
    const expectedOpaque = REF_ENUM_DIALS.filter((d) => refGet(policy, d) === 'opaque');
    if (JSON.stringify(res.opaqueDials) !== JSON.stringify(expectedOpaque)) {
      problems.push(`${name}: opaqueDials=${JSON.stringify(res.opaqueDials)} 与重算 ${JSON.stringify(expectedOpaque)} 不一致`);
    }
    if ((expectedOpaque.length > 0) !== res.findings.some((f) => f.code === 'FP110')) {
      problems.push(`${name}: FP110 的出现与 opaque dial 数量（${expectedOpaque.length}）不一致`);
    }
    if (res.findings.some((f) => f.code === 'FP111')) {
      problems.push(`${name}: 合法夹具上出现了两层证据矛盾 FP111`);
    }
    const withWitness = res.findings.filter((f) => f.witness);
    if (withWitness.length !== res.witnesses.length) {
      problems.push(`${name}: 带见证的发现 ${withWitness.length} 条与 witnesses ${res.witnesses.length} 条不一致`);
    }
    // 见证集合由参考实现独立重算
    const gotCodes = res.witnesses.map((w) => w.code).sort();
    const wantCodes = expectedWitnessCodes(policy).sort();
    if (JSON.stringify(gotCodes) !== JSON.stringify(wantCodes)) {
      problems.push(`${name}: 见证集合 ${JSON.stringify(gotCodes)} 与参考重算 ${JSON.stringify(wantCodes)} 不一致`);
    }

    for (const w of res.witnesses) {
      witnesses += 1;
      const code = w.code;
      const rule = RULES_BY_CODE.get(code);
      if (!rule) { problems.push(`${name}: 见证 ${code} 不在规则表`); continue; }
      if (w.witness.kind !== rule.witnessKind) {
        problems.push(`${name}: 见证 ${code} 的形态 ${w.witness.kind} 与规则表 witnessKind=${rule.witnessKind} 不一致`);
      }
      if (!['controlled', 'masked'].includes(w.witness.necessity)) {
        problems.push(`${name}: 见证 ${code} 的 necessity=${JSON.stringify(w.witness.necessity)} 不在 controlled / masked 内`);
      }
      // 场景由参考实现按 evalPolicy 重建
      const evalPolicy = w.witness.necessity === 'masked' ? refIsolateDial(policy, w.witness.rootDial) : policy;
      const scenario = refScenarioFromPolicy(evalPolicy, REF_SCENARIO_KIND[code]);
      if (stable(w.witness.scenario) !== stable(scenario)) {
        problems.push(`${name}: 见证 ${code} 的场景 ${JSON.stringify(w.witness.scenario)} 与参考重建 ${JSON.stringify(scenario)} 不一致`);
      }
      // 用参考求值器重跑场景，逐字段比对观测结果与事件时间线
      const refRes = refSimulate(evalPolicy, w.witness.scenario);
      const { events, ...observation } = refRes;
      if (stable(observation) !== stable(w.witness.observation)) {
        problems.push(`${name}: 见证 ${code} 的观测结果与参考求值器重跑不一致`);
      }
      if (stable(events) !== stable(w.witness.trace)) {
        problems.push(`${name}: 见证 ${code} 的事件时间线与参考求值器重跑不一致`);
      }
      if (stable(refRes) !== stable(simulate(evalPolicy, w.witness.scenario))) {
        problems.push(`${name}: 见证 ${code} 的场景经 engine 与参考求值器重跑结果不一致`);
      }
      const pred = predicates[code];
      if (!pred) { problems.push(`${name}: 见证 ${code} 没有对应的语义谓词`); continue; }
      predicatesChecked += 1;
      if (!pred(refRes)) {
        problems.push(`${name}: 见证 ${code} 的场景经参考求值器重跑后不构成它声称的违规`);
      }
      // 必要性归因：根因 dial 与 controlled / masked 由参考实现完整重算
      const want = refNecessity(policy, code);
      if (!want) {
        problems.push(`${name}: 见证 ${code} 声称有归因，但参考实现重算 necessityOf 为 null`);
      } else {
        if (want.root !== w.witness.rootDial || want.necessity !== w.witness.necessity) {
          problems.push(`${name}: 见证 ${code} 的归因（${w.witness.rootDial} / ${w.witness.necessity}）与参考重算（${want.root} / ${want.necessity}）不一致`);
        }
      }
      if (w.witness.necessity === 'controlled') {
        controlled += 1;
        const resetPolicy = refResetDial(evalPolicy, w.witness.rootDial);
        const resetRes = refSimulate(resetPolicy, refScenarioFromPolicy(resetPolicy, REF_SCENARIO_KIND[code]));
        if (pred(resetRes)) {
          problems.push(`${name}: 见证 ${code} 声称受控归因，但把 ${w.witness.rootDial} 改回默认值后违规仍在（参考求值器复核）`);
        }
      } else if (w.witness.necessity === 'masked') {
        masked += 1;
        const iso = refIsolateDial(policy, w.witness.rootDial);
        if (!refDeviant(iso, w.witness.rootDial)) {
          problems.push(`${name}: 见证 ${code} 声称 masked，但隔离后 ${w.witness.rootDial} 已不是偏离值`);
        }
        if (!pred(refSimulate(iso, refScenarioFromPolicy(iso, REF_SCENARIO_KIND[code])))) {
          problems.push(`${name}: 见证 ${code} 声称 masked，但隔离策略上谓词不成立`);
        }
        const resetIso = refResetDial(iso, w.witness.rootDial);
        if (pred(refSimulate(resetIso, refScenarioFromPolicy(resetIso, REF_SCENARIO_KIND[code])))) {
          problems.push(`${name}: 见证 ${code} 声称 masked，但在隔离策略上把 ${w.witness.rootDial} 改回默认后违规仍在`);
        }
        // 原策略上确实成立（holds(policy) 为真），只是没有任何单一复位能消掉它
        if (!pred(refSimulate(policy, refScenarioFromPolicy(policy, REF_SCENARIO_KIND[code])))) {
          problems.push(`${name}: 见证 ${code} 声称 masked，但原策略上谓词并不成立`);
        }
        for (const c of REF_CANDIDATES[code]) {
          if (!refDeviant(policy, c)) continue;
          const resetC = refResetDial(policy, c);
          if (!pred(refSimulate(resetC, refScenarioFromPolicy(resetC, REF_SCENARIO_KIND[code])))) {
            problems.push(`${name}: 见证 ${code} 声称 masked，但只复位 ${c} 就消掉了违规（应为 controlled）`);
          }
        }
      }
    }
  }
  return { problems, fixtures, witnesses, predicatesChecked, controlled, masked };
}

// ── E. 策略网格不变量 ───────────────────────────────────────────────

const INVARIANT_ENUM = {
  acquire: ['exclusive', 'nonexclusive', 'opaque'],
  renewAfterExpiry: ['reject', 'revive', 'opaque'],
  tokenMode: ['strictly-increasing', 'reused', 'client-chosen', 'opaque'],
  renewal: ['before-expiry', 'none', 'opaque'],
  tokenPresentation: ['every-write', 'acquire-only', 'opaque'],
  fencingCheck: ['strict', 'nonstrict', 'none', 'opaque'],
};

const INVARIANT_NUM = [
  [30000, 10000, 5000, 0], [30000, 30000, 5000, 0], [30000, 30001, 5000, 0], [30000, 60000, 5000, 0],
  [30000, 40000, 0, 0], [30000, 40000, 5000, 5000], [30000, 40000, 5000, 6000], [30000, 40000, 0, 6000],
  [10, 10, 0, 0], [2, 2, 0, 0], [2, 3, 1, 0], [3, 7, 1, 2],
];

// 对一份审计结果做不变量检查；返回违反项列表（空 = 通过）。
function invariantViolations(res, label) {
  const out = [];
  if (res.findings.some((f) => f.code === 'FP111')) out.push(`${label}: 出现两层证据矛盾 FP111`);
  const expected = res.findings.some((f) => f.severity === 'critical' || f.severity === 'error')
    ? 'unsafe'
    : (res.findings.some((f) => f.severity === 'unproven') ? 'unproven' : 'sound');
  if (res.verdict !== expected) out.push(`${label}: 结论 ${res.verdict} 与发现重算 ${expected} 不一致`);
  if (exitCodeForVerdict(res.verdict) !== { sound: 0, unsafe: 1, unproven: 3 }[expected]) {
    out.push(`${label}: 退出码与结论不一致`);
  }
  for (let i = 1; i < res.findings.length; i += 1) {
    if (!(Number(res.findings[i - 1].code.slice(2)) < Number(res.findings[i].code.slice(2)))) {
      out.push(`${label}: 发现顺序不是严格递增（${res.findings[i - 1].code} → ${res.findings[i].code}）`);
    }
  }
  for (const f of res.findings) {
    if (!RULES_BY_CODE.has(f.code)) out.push(`${label}: 发现引用了未登记规则码 ${f.code}`);
    if (f.witness && f.witness.kind !== RULES_BY_CODE.get(f.code)?.witnessKind) {
      out.push(`${label}: 发现 ${f.code} 的见证形态与规则表不一致`);
    }
  }
  const withWitness = res.findings.filter((f) => f.witness).length;
  if (withWitness !== res.witnesses.length) out.push(`${label}: 带见证发现 ${withWitness} 条与 witnesses ${res.witnesses.length} 条不一致`);
  const opaque = res.opaqueDials.length;
  if ((opaque > 0) !== res.findings.some((f) => f.code === 'FP110')) {
    out.push(`${label}: FP110 的出现与 opaqueDials 数量（${opaque}）不一致`);
  }
  return out;
}

function checkInvariant() {
  const problems = [];
  let count = 0;
  for (const acquire of INVARIANT_ENUM.acquire) {
    for (const renewAfterExpiry of INVARIANT_ENUM.renewAfterExpiry) {
      for (const tokenMode of INVARIANT_ENUM.tokenMode) {
        for (const renewal of INVARIANT_ENUM.renewal) {
          for (const tokenPresentation of INVARIANT_ENUM.tokenPresentation) {
            for (const fencingCheck of INVARIANT_ENUM.fencingCheck) {
              for (const [ttlMs, workMs, renewMarginMs, skewMs] of INVARIANT_NUM) {
                count += 1;
                const raw = {
                  schema: 'fencingproof.policy.v1', name: 'grid',
                  service: { acquire, renewAfterExpiry, tokenMode },
                  holder: { renewal, tokenPresentation },
                  resource: { fencingCheck },
                  lease: { ttlMs, workMs, renewMarginMs },
                  clock: { skewMs },
                };
                let res;
                try {
                  res = auditPolicy(validatePolicy(raw));
                } catch (e) {
                  problems.push(`策略网格抛错：${e.message} @ ${JSON.stringify(raw)}`);
                  continue;
                }
                const v = invariantViolations(res, `策略网格 ${JSON.stringify({ acquire, renewAfterExpiry, tokenMode, renewal, tokenPresentation, fencingCheck, ttlMs, workMs, renewMarginMs, skewMs })}`);
                if (v.length > 0 && problems.length < 20) problems.push(...v);
              }
            }
          }
        }
      }
    }
  }
  return { problems, count };
}

// ── F. 受控实验 ─────────────────────────────────────────────────────

function controlledExperiments() {
  const problems = [];
  let checks = 0;

  // 1) 宽松参考求值器（忽略 fencingCheck，一律当 none）→ 向量表必须报红
  checks += 1;
  const lenientCheck = (policy, scenario) => refSimulate(refSet(policy, 'resource.fencingCheck', 'none'), scenario);
  const v1 = checkVectors(lenientCheck);
  if (v1.problems.length === 0) problems.push('受控实验 1 失败：把参考求值器的 fencingCheck 一律当 none，向量表仍报一致');

  // 2) 忽略 tokenPresentation 的参考求值器（一律当 every-write）→ 求值网格必须出现不一致
  checks += 1;
  const ignorePresentation = (policy, scenario) => refSimulate(refSet(policy, 'holder.tokenPresentation', 'every-write'), scenario);
  const g1 = checkEvaluator(ignorePresentation);
  if (g1.problems.length === 0) problems.push('受控实验 2 失败：让参考求值器忽略 tokenPresentation，求值网格仍报一致');

  // 3) 忽略 renewal 的参考求值器（一律当 before-expiry）→ 求值网格必须出现不一致
  checks += 1;
  const ignoreRenewal = (policy, scenario) => refSimulate(refSet(policy, 'holder.renewal', 'before-expiry'), scenario);
  const g2 = checkEvaluator(ignoreRenewal);
  if (g2.problems.length === 0) problems.push('受控实验 3 失败：让参考求值器忽略 holder.renewal，求值网格仍报一致');

  // 4) 恒真语义谓词 → 见证复核必须抓到「改回默认后谓词仍成立」/「见证不构成违规」之外的矛盾
  checks += 1;
  const alwaysTrue = new Proxy({}, { get: () => () => true });
  const weak = checkWitnesses({ predicates: alwaysTrue });
  if (weak.problems.length === 0) problems.push('受控实验 4 失败：把见证谓词换成恒真，见证复核仍报一致');

  // 5) 不变量检查器自测：伪造一份含 FP111 且结论不符的审计结果，必须报出违反项
  checks += 1;
  const fake = {
    findings: [
      { code: 'FP111', severity: 'unproven' },
      { code: 'FP101', severity: 'critical' },
    ],
    verdict: 'sound',
    witnesses: [],
    opaqueDials: [],
  };
  const v = invariantViolations(fake, '自测');
  if (!v.some((s) => s.includes('FP111')) || !v.some((s) => s.includes('结论')) || !v.some((s) => s.includes('顺序'))) {
    problems.push(`受控实验 5 失败：不变量检查器没抓到伪造结果的违反项（${JSON.stringify(v)}）`);
  }

  return { problems, checks };
}

const vec = checkVectors();
const grid = checkEvaluator();
const wit = checkWitnesses();
const inv = checkInvariant();
const ctrl = controlledExperiments();

const problems = [...vec.problems, ...grid.problems, ...wit.problems, ...inv.problems, ...ctrl.problems];

if (problems.length === 0) {
  console.log(
    `语义向量 ${vec.checks}/${vec.checks} 逐条一致（参考求值器 ↔ engine ↔ 手写期望）· `
    + `求值网格 ${grid.policies} 份策略 × ${grid.scenarios} 个场景 = ${grid.cells} 格逐字段一致 · `
    + `见证复核 ${wit.fixtures} 份夹具 / ${wit.witnesses} 条（语义谓词 ${wit.predicatesChecked}/${wit.witnesses}；controlled ${wit.controlled} · masked ${wit.masked}；归因由参考实现重算）· `
    + `策略网格不变量 ${inv.count} 份策略无 FP111 / 结论一致 · 受控实验 ${ctrl.checks} 项通过`,
  );
  console.log('退出码 0');
  process.exitCode = 0;
} else {
  for (const p of problems.slice(0, 20)) console.log(`问题 ${p}`);
  console.log(`问题 ${problems.length} 条`);
  console.log('退出码 1');
  process.exitCode = 1;
}
