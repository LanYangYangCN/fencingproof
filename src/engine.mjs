// L1：确定性场景求值器 —— 把「一份策略 + 一个具体场景」翻译成事件时间线与可观测结果。
//
// 这是被审对象的模型：它不读文件、不渲染、不 import 上层模块。
// 语义（半开区间：租约在 [start, expiry) 内有效）：
//   · 发放：exclusive 在任意租约有效时拒绝；nonexclusive 一律发放；token 由 tokenMode 决定；
//   · 续期：未过期则延长到 at + ttl（保留 token）；已过期则 reject 或 revive（保留原 token、延长到期）；
//   · 写入：tokenPresentation=every-write 时携带当前 token，否则不携带；
//     资源侧：fencingCheck=none 接受；strict 仅接受 token > 高水位；nonstrict 接受 token >= 高水位；
//     未携带 token 时资源侧无从校验（none 记为 accepted-no-check，其余记为 accepted-missing-token）；
//     校验通过时高水位更新为 max(高水位, token)。
//
// 场景（scenario）是自包含的：{ kind, ttlMs, workMs, renewMarginMs, skewMs }。
// 四种场景：
//   stale-after-newer —— A 被暂停错过续期，租约到期后 B 获授并写入，A 恢复后续期并写入；
//   concurrent-grant  —— A 持租约期间 B 申请租约，两者各自写入；
//   normal-work       —— A 独立完成一次操作（按 renewal 决定是否自动续期），无竞争者；
//   late-renewal      —— A 的续期定时器在 ttl - renewMargin + skew 触发（用于观察时钟偏差）。
//
// opaque dial 的处置：求值器取安全默认值（不凭 opaque 造见证）；是否弃权由结构证明判 unproven。

import { DEFAULTS, DIAL_SPECS } from './policy.mjs';

export const SCENARIO_KINDS = ['stale-after-newer', 'concurrent-grant', 'normal-work', 'late-renewal'];

export function effectivePolicy(policy) {
  const out = { service: {}, holder: {}, resource: {}, lease: {}, clock: {} };
  for (const spec of DIAL_SPECS) {
    let v = policy?.[spec.section]?.[spec.key];
    if (spec.type === 'enum') {
      if (v === undefined || v === 'opaque') v = DEFAULTS[spec.name];
    } else if (v === undefined) {
      v = DEFAULTS[spec.name];
    }
    out[spec.section][spec.key] = v;
  }
  return out;
}

function createState() {
  return { leases: {}, highWater: 0, nextToken: 0, events: [] };
}

function assignToken(eff, state, holder) {
  const mode = eff.service.tokenMode;
  if (mode === 'strictly-increasing') {
    state.nextToken += 1;
    return state.nextToken;
  }
  if (mode === 'reused') return 1;
  // client-chosen：持有者自选 / 用本地时钟生成。A 的 token 比 B 大（时钟领先或旧值更大）。
  return holder === 'A' ? 1000 : 500;
}

function isLeaseActive(state, holder, at) {
  const lease = state.leases[holder];
  return !!lease && at < lease.expiry;
}

function anyLeaseActive(state, at) {
  return Object.values(state.leases).some((l) => at < l.expiry);
}

function otherLeaseActive(state, holder, at) {
  return Object.entries(state.leases).some(([h, l]) => h !== holder && at < l.expiry);
}

function grant(eff, state, holder, at, ttlMs) {
  if (eff.service.acquire === 'exclusive' && anyLeaseActive(state, at)) {
    const ev = { at, type: 'grant', holder, granted: false, reason: 'lease-active' };
    state.events.push(ev);
    return ev;
  }
  const token = assignToken(eff, state, holder);
  const expiry = at + ttlMs;
  state.leases[holder] = { token, expiry, start: at };
  const ev = { at, type: 'grant', holder, granted: true, token, expiry };
  state.events.push(ev);
  return ev;
}

function renew(eff, state, holder, at, ttlMs) {
  const lease = state.leases[holder];
  const expired = !lease || at >= lease.expiry;
  if (expired) {
    if (eff.service.renewAfterExpiry === 'revive' && lease) {
      lease.expiry = at + ttlMs;
      const ev = {
        at, type: 'renew', holder, granted: true, expiredAtRenew: true, acceptedAfterExpiry: true,
        token: lease.token, expiry: lease.expiry, concurrentWithOther: otherLeaseActive(state, holder, at),
      };
      state.events.push(ev);
      return ev;
    }
    const ev = { at, type: 'renew', holder, granted: false, expiredAtRenew: true, acceptedAfterExpiry: false, reason: 'lease-expired' };
    state.events.push(ev);
    return ev;
  }
  lease.expiry = at + ttlMs;
  const ev = {
    at, type: 'renew', holder, granted: true, expiredAtRenew: false, acceptedAfterExpiry: false,
    token: lease.token, expiry: lease.expiry,
  };
  state.events.push(ev);
  return ev;
}

function write(eff, state, holder, at) {
  const lease = state.leases[holder];
  const leaseActive = !!lease && at < lease.expiry;
  const tokenPresented = eff.holder.tokenPresentation === 'every-write' && !!lease;
  const token = tokenPresented ? lease.token : null;
  const fencingCheck = eff.resource.fencingCheck;
  const highWaterBefore = state.highWater;
  let accepted = false;
  let decision = 'no-lease';

  if (!lease) {
    decision = 'no-lease';
  } else if (!tokenPresented) {
    accepted = true;
    decision = fencingCheck === 'none' ? 'accepted-no-check' : 'accepted-missing-token';
  } else if (fencingCheck === 'none') {
    accepted = true;
    decision = 'accepted-no-check';
  } else if (fencingCheck === 'strict') {
    if (token > highWaterBefore) {
      accepted = true;
      decision = 'accepted-higher';
      state.highWater = token;
    } else if (token === highWaterBefore) {
      decision = 'rejected-equal';
    } else {
      decision = 'rejected-lower';
    }
  } else if (token > highWaterBefore) {
    accepted = true;
    decision = 'accepted-higher';
    state.highWater = token;
  } else if (token === highWaterBefore) {
    accepted = true;
    decision = 'accepted-equal';
  } else {
    decision = 'rejected-lower';
  }

  const ev = {
    at, type: 'write', holder, token, tokenPresented, fencingCheck, leaseActive,
    accepted, decision, highWaterBefore, highWaterAfter: state.highWater,
  };
  state.events.push(ev);
  return ev;
}

function simulateStale(eff, scenario) {
  const { ttlMs, workMs, renewMarginMs, skewMs } = scenario;
  const state = createState();
  const grantA = grant(eff, state, 'A', 0, ttlMs);
  const pauseStart = Math.min(Math.max(0, workMs - 1), ttlMs - renewMarginMs);
  const resumeAt = ttlMs + 3;
  const aWriteAt = resumeAt + Math.max(1, workMs - pauseStart);
  const grantB = grant(eff, state, 'B', ttlMs + 1, ttlMs);
  const bWrite = grantB.granted ? write(eff, state, 'B', ttlMs + 2) : null;
  const renewal = renew(eff, state, 'A', resumeAt, ttlMs);
  const lateWrite = write(eff, state, 'A', aWriteAt);
  return {
    kind: 'stale-after-newer',
    scenario: { kind: 'stale-after-newer', ttlMs, workMs, renewMarginMs, skewMs },
    pause: { from: pauseStart, to: resumeAt },
    grantA, grantB, bWrite, renewal, lateWrite,
    events: state.events,
  };
}

function simulateConcurrent(eff, scenario) {
  const { ttlMs, workMs, renewMarginMs, skewMs } = scenario;
  const state = createState();
  const grantA = grant(eff, state, 'A', 0, ttlMs);
  const bAt = ttlMs >= 4 ? 1 : 0;
  const aActiveAtB = isLeaseActive(state, 'A', bAt);
  const grantB = grant(eff, state, 'B', bAt, ttlMs);
  const bGrantedWhileAActive = grantB.granted === true && aActiveAtB === true;
  const wA = ttlMs >= 4 ? 2 : 0;
  const wB = ttlMs >= 4 ? 3 : 0;
  const writeA = write(eff, state, 'A', wA);
  const writeB = grantB.granted ? write(eff, state, 'B', wB) : null;
  return {
    kind: 'concurrent-grant',
    scenario: { kind: 'concurrent-grant', ttlMs, workMs, renewMarginMs, skewMs },
    grantA, grantB, bGrantedWhileAActive, writeA, writeB,
    events: state.events,
  };
}

function simulateNormalWork(eff, scenario) {
  const { ttlMs, workMs, renewMarginMs, skewMs } = scenario;
  const state = createState();
  const grantA = grant(eff, state, 'A', 0, ttlMs);
  const step = ttlMs - renewMarginMs;
  let renewalSummary;

  if (eff.holder.renewal === 'none') {
    renewalSummary = { mode: 'none', step, firstAt: null, count: 0, onTime: null, late: false, acceptedAfterExpiry: false };
  } else {
    const r1 = step + skewMs;
    const onTime = skewMs < renewMarginMs;
    if (onTime) {
      let count = 0;
      if (r1 < workMs) count = Math.floor((workMs - 1 - skewMs) / step);
      if (count > 0) {
        // 每次都在「到期前 renewMarginMs」的时刻续期，逐次把到期时间往后推（不能只续最后一次：
        // 只续最后一次时租约早已在 ttlMs 到期，续期会被拒，长操作必然失败）。
        for (let k = 1; k <= count; k += 1) renew(eff, state, 'A', k * step + skewMs, ttlMs);
      }
      renewalSummary = { mode: 'before-expiry', step, firstAt: r1, count, onTime: true, late: false, acceptedAfterExpiry: false };
    } else if (workMs >= ttlMs && r1 < workMs) {
      const r = renew(eff, state, 'A', r1, ttlMs);
      renewalSummary = { mode: 'before-expiry', step, firstAt: r1, count: 1, onTime: false, late: true, acceptedAfterExpiry: r.acceptedAfterExpiry };
    } else {
      renewalSummary = { mode: 'before-expiry', step, firstAt: r1, count: 0, onTime: false, late: r1 >= ttlMs, acceptedAfterExpiry: false };
    }
  }

  const writeEv = write(eff, state, 'A', workMs);
  let leaseEndedReason;
  if (writeEv.leaseActive) leaseEndedReason = 'active';
  else if (eff.holder.renewal === 'none') leaseEndedReason = 'expired-no-renewal';
  else leaseEndedReason = 'renewal-late';

  return {
    kind: 'normal-work',
    scenario: { kind: 'normal-work', ttlMs, workMs, renewMarginMs, skewMs },
    grantA, renewalSummary, write: writeEv, leaseEndedReason,
    events: state.events,
  };
}

function simulateLateRenewal(eff, scenario) {
  const { ttlMs, workMs, renewMarginMs, skewMs } = scenario;
  const state = createState();
  const grantA = grant(eff, state, 'A', 0, ttlMs);
  const autoRenew = eff.holder.renewal === 'before-expiry';
  // 写入发生在 t=workMs，而租约只在 [start, expiry) 内有效：workMs == ttlMs 时写入恰好落在到期时刻，
  // 仍需要续期（半开区间，铁律 181）。
  const needsRenewal = workMs >= ttlMs;
  const at = ttlMs - renewMarginMs + skewMs;
  const renewal = renew(eff, state, 'A', at, ttlMs);
  return {
    kind: 'late-renewal',
    scenario: { kind: 'late-renewal', ttlMs, workMs, renewMarginMs, skewMs },
    grantA, autoRenew, needsRenewal, renewal,
    events: state.events,
  };
}

export function simulate(policy, scenario) {
  if (scenario === null || typeof scenario !== 'object' || Array.isArray(scenario)) {
    throw new Error('场景必须是对象');
  }
  const eff = effectivePolicy(policy);
  const sc = {
    kind: scenario.kind,
    ttlMs: scenario.ttlMs ?? eff.lease.ttlMs,
    workMs: scenario.workMs ?? eff.lease.workMs,
    renewMarginMs: scenario.renewMarginMs ?? eff.lease.renewMarginMs,
    skewMs: scenario.skewMs ?? eff.clock.skewMs,
  };
  if (!SCENARIO_KINDS.includes(sc.kind)) throw new Error(`未知场景类型：${sc.kind}`);
  if (sc.ttlMs <= 0 || sc.workMs <= 0 || sc.renewMarginMs < 0 || sc.renewMarginMs >= sc.ttlMs || sc.skewMs < 0) {
    throw new Error('场景数值不合法');
  }
  if (sc.kind === 'stale-after-newer') return simulateStale(eff, sc);
  if (sc.kind === 'concurrent-grant') return simulateConcurrent(eff, sc);
  if (sc.kind === 'normal-work') return simulateNormalWork(eff, sc);
  return simulateLateRenewal(eff, sc);
}
