import test from 'node:test';
import assert from 'node:assert/strict';
import { effectivePolicy, simulate, SCENARIO_KINDS } from '../src/index.mjs';
import { makePolicy, fixturePolicy } from './helpers.mjs';

test('effectivePolicy：opaque dial 回落为安全默认值，不凭 opaque 造见证', () => {
  const eff = effectivePolicy({
    service: { acquire: 'opaque', tokenMode: 'opaque' },
    holder: {},
    resource: { fencingCheck: 'opaque' },
    lease: {},
    clock: {},
  });
  assert.equal(eff.service.acquire, 'exclusive');
  assert.equal(eff.service.tokenMode, 'strictly-increasing');
  assert.equal(eff.service.renewAfterExpiry, 'reject');
  assert.equal(eff.holder.renewal, 'before-expiry');
  assert.equal(eff.holder.tokenPresentation, 'every-write');
  assert.equal(eff.resource.fencingCheck, 'strict');
  assert.equal(eff.lease.ttlMs, 30000);
  assert.equal(eff.lease.workMs, 10000);
  assert.equal(eff.lease.renewMarginMs, 5000);
  assert.equal(eff.clock.skewMs, 0);
  assert.deepEqual(SCENARIO_KINDS, ['stale-after-newer', 'concurrent-grant', 'normal-work', 'late-renewal']);
});

test('simulate：严格默认策略下四种场景均不出现陈旧写入被接受', () => {
  const p = makePolicy();
  const stale = simulate(p, { kind: 'stale-after-newer' });
  assert.equal(stale.lateWrite.accepted, false);
  assert.equal(stale.renewal.acceptedAfterExpiry, false);
  const conc = simulate(p, { kind: 'concurrent-grant' });
  assert.equal(conc.bGrantedWhileAActive, false);
  assert.equal(conc.writeB, null);
  const normal = simulate(p, { kind: 'normal-work' });
  assert.equal(normal.write.leaseActive, true);
  assert.equal(normal.leaseEndedReason, 'active');
  const late = simulate(p, { kind: 'late-renewal' });
  assert.equal(late.renewal.expiredAtRenew, false);
  for (const res of [stale, conc, normal, late]) {
    for (const ev of res.events) {
      if (ev.type === 'write') assert.equal(ev.accepted && !ev.leaseActive, false);
    }
  }
});

test('simulate：stale-after-newer 的时间线与高水位变化（strict）', () => {
  const p = makePolicy();
  const r = simulate(p, { kind: 'stale-after-newer' });
  assert.deepEqual(r.scenario, { kind: 'stale-after-newer', ttlMs: 30000, workMs: 10000, renewMarginMs: 5000, skewMs: 0 });
  assert.deepEqual(r.pause, { from: 9999, to: 30003 });
  assert.deepEqual(r.grantA, { at: 0, type: 'grant', holder: 'A', granted: true, token: 1, expiry: 30000 });
  assert.deepEqual(r.grantB, { at: 30001, type: 'grant', holder: 'B', granted: true, token: 2, expiry: 60001 });
  assert.equal(r.bWrite.at, 30002);
  assert.equal(r.bWrite.accepted, true);
  assert.equal(r.bWrite.decision, 'accepted-higher');
  assert.equal(r.bWrite.highWaterBefore, 0);
  assert.equal(r.bWrite.highWaterAfter, 2);
  assert.equal(r.renewal.at, 30003);
  assert.equal(r.renewal.granted, false);
  assert.equal(r.renewal.expiredAtRenew, true);
  assert.equal(r.renewal.acceptedAfterExpiry, false);
  assert.equal(r.renewal.reason, 'lease-expired');
  assert.equal(r.lateWrite.at, 30004);
  assert.equal(r.lateWrite.token, 1);
  assert.equal(r.lateWrite.leaseActive, false);
  assert.equal(r.lateWrite.accepted, false);
  assert.equal(r.lateWrite.decision, 'rejected-lower');
  assert.equal(r.lateWrite.highWaterBefore, 2);
  assert.equal(r.lateWrite.highWaterAfter, 2);
  assert.equal(r.events.length, 5);
  assert.deepEqual(r.events.map((e) => e.type), ['grant', 'grant', 'write', 'renew', 'write']);
});

test('simulate：fencingCheck=none 时陈旧写入被接受，nonstrict 放行相等 token', () => {
  const none = simulate(makePolicy({ resource: { fencingCheck: 'none' } }), { kind: 'stale-after-newer' });
  assert.equal(none.lateWrite.accepted, true);
  assert.equal(none.lateWrite.decision, 'accepted-no-check');
  assert.equal(none.lateWrite.highWaterAfter, 0);
  assert.equal(none.bWrite.decision, 'accepted-no-check');

  const reused = makePolicy({ service: { tokenMode: 'reused' }, resource: { fencingCheck: 'nonstrict' } });
  const r = simulate(reused, { kind: 'stale-after-newer' });
  assert.equal(r.grantA.token, 1);
  assert.equal(r.grantB.token, 1);
  assert.equal(r.bWrite.decision, 'accepted-higher');
  assert.equal(r.bWrite.highWaterAfter, 1);
  assert.equal(r.lateWrite.accepted, true);
  assert.equal(r.lateWrite.decision, 'accepted-equal');
  assert.equal(r.lateWrite.highWaterBefore, 1);
  assert.equal(r.lateWrite.highWaterAfter, 1);

  // 同样是 nonstrict，token 严格递增时陈旧 token 更小，被拒绝
  const inc = simulate(makePolicy({ resource: { fencingCheck: 'nonstrict' } }), { kind: 'stale-after-newer' });
  assert.equal(inc.lateWrite.accepted, false);
  assert.equal(inc.lateWrite.decision, 'rejected-lower');
});

test('simulate：exclusive 在旧租约有效时拒绝新租约，nonexclusive 一律发放', () => {
  const ex = simulate(makePolicy(), { kind: 'concurrent-grant' });
  assert.equal(ex.grantB.granted, false);
  assert.equal(ex.grantB.reason, 'lease-active');
  assert.equal(ex.bGrantedWhileAActive, false);
  assert.equal(ex.writeB, null);
  assert.equal(ex.writeA.accepted, true);
  assert.equal(ex.writeA.leaseActive, true);

  const non = simulate(makePolicy({ service: { acquire: 'nonexclusive' } }), { kind: 'concurrent-grant' });
  assert.equal(non.grantB.granted, true);
  assert.equal(non.grantB.at, 1);
  assert.equal(non.grantB.token, 2);
  assert.equal(non.bGrantedWhileAActive, true);
  assert.equal(non.writeB.accepted, true);
  assert.equal(non.writeB.highWaterBefore, 1);
  assert.equal(non.writeB.highWaterAfter, 2);
});

test('simulate：过期续期 reject 被拒、revive 复活并保留 token', () => {
  const rej = simulate(makePolicy(), { kind: 'stale-after-newer' });
  assert.equal(rej.renewal.granted, false);
  assert.equal(rej.renewal.reason, 'lease-expired');

  const rev = simulate(makePolicy({ service: { renewAfterExpiry: 'revive' } }), { kind: 'stale-after-newer' });
  assert.equal(rev.renewal.granted, true);
  assert.equal(rev.renewal.expiredAtRenew, true);
  assert.equal(rev.renewal.acceptedAfterExpiry, true);
  assert.equal(rev.renewal.token, 1);
  assert.equal(rev.renewal.expiry, 60003);
  assert.equal(rev.renewal.concurrentWithOther, true);
  // 复活保留原 token=1，高水位已是 2，因此写入仍被 strict 拒绝（缺陷由 FP105 说明）
  assert.equal(rev.lateWrite.accepted, false);
  assert.equal(rev.lateWrite.decision, 'rejected-lower');
});

test('simulate：normal-work 的自动续期次数与 leaseEndedReason', () => {
  const base = simulate(makePolicy(), { kind: 'normal-work' });
  assert.deepEqual(base.renewalSummary, { mode: 'before-expiry', step: 25000, firstAt: 25000, count: 0, onTime: true, late: false, acceptedAfterExpiry: false });
  assert.equal(base.leaseEndedReason, 'active');
  assert.equal(base.write.at, 10000);

  const long = simulate(makePolicy({ lease: { ttlMs: 30000, workMs: 60000, renewMarginMs: 5000 } }), { kind: 'normal-work' });
  assert.equal(long.renewalSummary.count, 2);
  assert.equal(long.renewalSummary.onTime, true);
  assert.equal(long.write.at, 60000);
  assert.equal(long.write.leaseActive, true);
  assert.equal(long.leaseEndedReason, 'active');
  assert.equal(long.events.length, 4);
  assert.equal(long.events[1].at, 25000);
  assert.equal(long.events[1].expiry, 55000);
  assert.equal(long.events[2].at, 50000);
  assert.equal(long.events[2].expiry, 80000);

  const noRenew = simulate(makePolicy({ holder: { renewal: 'none' }, lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 } }), { kind: 'normal-work' });
  assert.deepEqual(noRenew.renewalSummary, { mode: 'none', step: 25000, firstAt: null, count: 0, onTime: null, late: false, acceptedAfterExpiry: false });
  assert.equal(noRenew.write.leaseActive, false);
  assert.equal(noRenew.leaseEndedReason, 'expired-no-renewal');

  const late = simulate(makePolicy({ lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 }, clock: { skewMs: 6000 } }), { kind: 'normal-work' });
  assert.deepEqual(late.renewalSummary, { mode: 'before-expiry', step: 25000, firstAt: 31000, count: 1, onTime: false, late: true, acceptedAfterExpiry: false });
  assert.equal(late.leaseEndedReason, 'renewal-late');
  assert.equal(late.write.leaseActive, false);
  assert.equal(late.events[1].type, 'renew');
  assert.equal(late.events[1].granted, false);

  // 操作不需要续期时：晚到的定时器不触发，租约仍在有效期内
  const short = simulate(makePolicy({ lease: { ttlMs: 30000, workMs: 20000, renewMarginMs: 5000 }, clock: { skewMs: 6000 } }), { kind: 'normal-work' });
  assert.equal(short.renewalSummary.count, 0);
  assert.equal(short.renewalSummary.late, true);
  assert.equal(short.leaseEndedReason, 'active');
});

test('simulate：late-renewal 在 skewMs >= renewMarginMs 时晚于到期', () => {
  const ok = simulate(makePolicy(), { kind: 'late-renewal' });
  assert.equal(ok.autoRenew, true);
  assert.equal(ok.needsRenewal, false);
  assert.equal(ok.renewal.at, 25000);
  assert.equal(ok.renewal.granted, true);
  assert.equal(ok.renewal.expiry, 55000);
  assert.equal(ok.renewal.expiredAtRenew, false);

  const need = simulate(makePolicy({ lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 } }), { kind: 'late-renewal' });
  assert.equal(need.needsRenewal, true);
  assert.equal(need.renewal.granted, true);
  assert.equal(need.renewal.expiredAtRenew, false);

  const late = simulate(makePolicy({ lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 }, clock: { skewMs: 6000 } }), { kind: 'late-renewal' });
  assert.equal(late.renewal.at, 31000);
  assert.equal(late.renewal.granted, false);
  assert.equal(late.renewal.expiredAtRenew, true);
  assert.equal(late.renewal.reason, 'lease-expired');

  const revived = simulate(makePolicy({ service: { renewAfterExpiry: 'revive' }, lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 }, clock: { skewMs: 6000 } }), { kind: 'late-renewal' });
  assert.equal(revived.renewal.granted, true);
  assert.equal(revived.renewal.acceptedAfterExpiry, true);
  assert.equal(revived.renewal.expiry, 61000);

  const manual = simulate(makePolicy({ holder: { renewal: 'none' }, lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 } }), { kind: 'late-renewal' });
  assert.equal(manual.autoRenew, false);
  assert.equal(manual.needsRenewal, true);
});

test('simulate：tokenMode 决定 token 分配（strictly-increasing / reused / client-chosen）', () => {
  const inc = simulate(makePolicy(), { kind: 'stale-after-newer' });
  assert.equal(inc.grantA.token, 1);
  assert.equal(inc.grantB.token, 2);

  const reused = simulate(makePolicy({ service: { tokenMode: 'reused' } }), { kind: 'stale-after-newer' });
  assert.equal(reused.grantA.token, 1);
  assert.equal(reused.grantB.token, 1);

  const client = simulate(makePolicy({ service: { tokenMode: 'client-chosen' } }), { kind: 'stale-after-newer' });
  assert.equal(client.grantA.token, 1000);
  assert.equal(client.grantB.token, 500);
  assert.equal(client.bWrite.decision, 'accepted-higher');
  assert.equal(client.bWrite.highWaterAfter, 500);
  assert.equal(client.lateWrite.accepted, true);
  assert.equal(client.lateWrite.decision, 'accepted-higher');
  assert.equal(client.lateWrite.highWaterBefore, 500);
  assert.equal(client.lateWrite.highWaterAfter, 1000);
  assert.equal(client.lateWrite.leaseActive, false);
});

test('simulate：非法场景（非对象 / 未知 kind / 数值不合法）抛错', () => {
  const p = makePolicy();
  for (const bad of [null, [], 'x', 42]) {
    assert.throws(() => simulate(p, bad), /场景必须是对象/);
  }
  assert.throws(() => simulate(p, { kind: 'bogus' }), /未知场景类型：bogus/);
  assert.throws(() => simulate(p, { kind: 'normal-work', ttlMs: 0 }), /场景数值不合法/);
  assert.throws(() => simulate(p, { kind: 'normal-work', workMs: 0 }), /场景数值不合法/);
  assert.throws(() => simulate(p, { kind: 'normal-work', renewMarginMs: -1 }), /场景数值不合法/);
  assert.throws(() => simulate(p, { kind: 'normal-work', ttlMs: 100, renewMarginMs: 100 }), /场景数值不合法/);
  assert.throws(() => simulate(p, { kind: 'normal-work', skewMs: -1 }), /场景数值不合法/);
  assert.throws(() => simulate(p, { kind: 'normal-work', skewMs: -5 }), /场景数值不合法/);
  // 缺省数值从策略的 lease / clock 取
  const custom = simulate(fixturePolicy('sound-long-work-renew.json'), { kind: 'normal-work' });
  assert.equal(custom.scenario.workMs, 60000);
  assert.equal(custom.write.at, 60000);
});
