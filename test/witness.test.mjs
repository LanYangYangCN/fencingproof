import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KIND_OF_CODE, isDeviant, resetDial, isolateDial, necessityOf, buildScenario, collectWitnesses, simulate, RULES_BY_CODE,
} from '../src/index.mjs';
import { makePolicy, fixturePolicy } from './helpers.mjs';

test('isDeviant / resetDial / isolateDial：只改目标 dial，其余保持或复位', () => {
  const p = makePolicy({ service: { tokenMode: 'reused' }, resource: { fencingCheck: 'nonstrict' } });
  assert.equal(isDeviant(p, 'service.tokenMode'), true);
  assert.equal(isDeviant(p, 'resource.fencingCheck'), true);
  assert.equal(isDeviant(p, 'service.acquire'), false);
  assert.equal(isDeviant(makePolicy({ resource: { fencingCheck: 'opaque' } }), 'resource.fencingCheck'), false);

  const r = resetDial(p, 'service.tokenMode');
  assert.equal(r.service.tokenMode, 'strictly-increasing');
  assert.equal(r.resource.fencingCheck, 'nonstrict');
  assert.equal(p.service.tokenMode, 'reused');
  assert.throws(() => resetDial(p, 'resource.bogus'), /未知 dial：resource\.bogus/);

  const iso = isolateDial(p, 'service.tokenMode');
  assert.equal(iso.service.tokenMode, 'reused');
  assert.equal(iso.resource.fencingCheck, 'strict');
  assert.equal(iso.service.acquire, 'exclusive');
  assert.throws(() => isolateDial(p, 'nope'), /未知 dial：nope/);

  // 场景参数（租约时长 / 操作时长）在隔离时原样保留
  const q = makePolicy({ holder: { renewal: 'none' }, lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 } });
  const isoQ = isolateDial(q, 'holder.renewal');
  assert.equal(isoQ.holder.renewal, 'none');
  assert.equal(isoQ.lease.ttlMs, 30000);
  assert.equal(isoQ.lease.workMs, 40000);
  assert.equal(isoQ.lease.renewMarginMs, 5000);
  assert.equal(isoQ.clock.skewMs, 0);
});

test('necessityOf：受控路径优先，受遮蔽时返回 masked', () => {
  const holdsLateRenewal = (p) => {
    const r = simulate(p, buildScenario(p, 'late-renewal'));
    return r.autoRenew === true && r.needsRenewal === true && r.renewal.expiredAtRenew === true;
  };
  const candidates = ['clock.skewMs', 'lease.renewMarginMs', 'holder.renewal'];

  const controlled = necessityOf(fixturePolicy('fp108-renew-margin-below-skew.json'), holdsLateRenewal, candidates);
  assert.deepEqual(controlled, { root: 'clock.skewMs', necessity: 'controlled' });

  const masked = necessityOf(fixturePolicy('fp108-masked-margin-zero.json'), holdsLateRenewal, candidates);
  assert.deepEqual(masked, { root: 'clock.skewMs', necessity: 'masked' });

  // 提前量为 0、偏差为 0：根因是 lease.renewMarginMs（默认 5000 时不会晚到）
  const marginZero = makePolicy({ lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 0 } });
  assert.deepEqual(necessityOf(marginZero, holdsLateRenewal, candidates), { root: 'lease.renewMarginMs', necessity: 'controlled' });

  // 谓词本来就不成立 → null
  assert.equal(necessityOf(makePolicy(), holdsLateRenewal, candidates), null);
  // 谓词成立但候选里没有任何偏离 dial → null
  assert.equal(necessityOf(fixturePolicy('fp108-renew-margin-below-skew.json'), holdsLateRenewal, ['holder.renewal']), null);
});

test('collectWitnesses：8 个单缺陷夹具各出一条见证，形态与 KIND_OF_CODE 一致', () => {
  const cases = [
    ['fp101-no-fencing-check.json', 'FP101', 'resource.fencingCheck'],
    ['fp102-token-reuse-nonstrict.json', 'FP102', 'service.tokenMode'],
    ['fp103-client-chosen-token.json', 'FP103', 'service.tokenMode'],
    ['fp104-nonexclusive-grant.json', 'FP104', 'service.acquire'],
    ['fp105-renew-after-expiry.json', 'FP105', 'service.renewAfterExpiry'],
    ['fp106-lease-too-short.json', 'FP106', 'holder.renewal'],
    ['fp107-token-not-presented.json', 'FP107', 'holder.tokenPresentation'],
    ['fp108-renew-margin-below-skew.json', 'FP108', 'clock.skewMs'],
  ];
  for (const [file, code, root] of cases) {
    const ws = collectWitnesses(fixturePolicy(file));
    assert.equal(ws.length, 1, `${file} 应恰好一条见证`);
    const w = ws[0];
    assert.equal(w.code, code);
    assert.equal(w.witness.kind, KIND_OF_CODE[code]);
    assert.equal(w.witness.kind, RULES_BY_CODE.get(code).witnessKind);
    assert.equal(w.witness.rootDial, root);
    assert.equal(w.witness.necessity, 'controlled');
    assert.ok(w.message.length > 0);
  }
});

test('collectWitnesses：严格口径与关闭向量的夹具不出见证', () => {
  for (const file of [
    'minimal.json', 'sound-strict.json', 'sound-nonstrict-increasing.json',
    'sound-long-work-renew.json', 'sound-short-work-no-renew.json', 'sound-high-margin.json',
  ]) {
    assert.deepEqual(collectWitnesses(fixturePolicy(file)), [], `${file} 不应有见证`);
  }
  // 操作在首个租约内完成（workMs < ttlMs）：不需要续期，skewMs 再大也不出 FP108
  const noRenewalNeeded = makePolicy({ lease: { ttlMs: 30000, workMs: 20000, renewMarginMs: 5000 }, clock: { skewMs: 6000 } });
  assert.deepEqual(collectWitnesses(noRenewalNeeded), []);
});

test('collectWitnesses：opaque 相关探针跳过，不凭 opaque 造见证', () => {
  assert.deepEqual(collectWitnesses(fixturePolicy('opaque-fencing-check.json')), []);
  assert.deepEqual(collectWitnesses(fixturePolicy('opaque-renewal.json')), []);
  assert.deepEqual(collectWitnesses(fixturePolicy('opaque-token-presentation.json')), []);
  // 不相关的 opaque 不阻断独立探针：fencingCheck opaque 时 FP107 仍可被独立复现
  const ws = collectWitnesses(makePolicy({ resource: { fencingCheck: 'opaque' }, holder: { tokenPresentation: 'acquire-only' } }));
  assert.deepEqual(ws.map((w) => w.code), ['FP107']);
  assert.equal(ws[0].witness.necessity, 'controlled');
  assert.equal(ws[0].witness.rootDial, 'holder.tokenPresentation');
});

test('collectWitnesses：见证带场景数值、事件时间线与受控归因', () => {
  const policy = fixturePolicy('fp101-no-fencing-check.json');
  const [w] = collectWitnesses(policy);
  assert.deepEqual(w.witness.scenario, { kind: 'stale-after-newer', ttlMs: 30000, workMs: 10000, renewMarginMs: 5000, skewMs: 0 });
  assert.deepEqual(w.witness.scenario, buildScenario(policy, 'stale-after-newer'));
  assert.equal(w.witness.observation.lateWrite.accepted, true);
  assert.equal(w.witness.observation.lateWrite.decision, 'accepted-no-check');
  assert.equal('events' in w.witness.observation, false);
  assert.equal(w.witness.trace.length, 5);
  assert.deepEqual(w.witness.trace, simulate(policy, w.witness.scenario).events);
  assert.equal(w.witness.trace[0].type, 'grant');
  assert.equal(w.witness.trace[4].holder, 'A');
  assert.equal(w.message.includes('fencingCheck=none'), true);
});

test('collectWitnesses：FP108 在 renewMarginMs=0 且 skewMs=0 时归因到 lease.renewMarginMs', () => {
  const p = makePolicy({ lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 0 }, clock: { skewMs: 0 } });
  const ws = collectWitnesses(p);
  assert.equal(ws.length, 1);
  assert.equal(ws[0].code, 'FP108');
  assert.equal(ws[0].witness.necessity, 'controlled');
  assert.equal(ws[0].witness.rootDial, 'lease.renewMarginMs');
  assert.equal(ws[0].witness.scenario.renewMarginMs, 0);
  assert.equal(ws[0].witness.observation.renewal.at, 30000);
  assert.equal(ws[0].witness.observation.renewal.expiredAtRenew, true);
  // 遮蔽场景：提前量与偏差同时偏离时，隔离 skew 后独立复现，隔离策略上场景回到默认提前量
  const [m] = collectWitnesses(fixturePolicy('fp108-masked-margin-zero.json'));
  assert.equal(m.witness.necessity, 'masked');
  assert.equal(m.witness.rootDial, 'clock.skewMs');
  assert.equal(m.witness.scenario.renewMarginMs, 5000);
  assert.equal(m.witness.scenario.skewMs, 6000);
  assert.equal(m.witness.observation.renewal.at, 31000);
});

test('resetDial / isolateDial：数值默认值落回合法域（极小租约下不抛场景数值不合法）', () => {
  const p = makePolicy({ lease: { ttlMs: 2, workMs: 2, renewMarginMs: 0 }, clock: { skewMs: 0 } });
  // 默认 renewMarginMs=5000 会 >= ttlMs=2，必须夹到 ttlMs-1=1
  assert.equal(resetDial(p, 'lease.renewMarginMs').lease.renewMarginMs, 1);
  assert.equal(isolateDial(p, 'clock.skewMs').lease.renewMarginMs, 1);
  const ws = collectWitnesses(p);
  assert.equal(ws.length, 1);
  assert.equal(ws[0].code, 'FP108');
  assert.equal(ws[0].witness.necessity, 'controlled');
  assert.equal(ws[0].witness.rootDial, 'lease.renewMarginMs');
  // 见证场景取自原策略（提前量 0 → 续期在 t=2 恰好到期）
  assert.equal(ws[0].witness.scenario.renewMarginMs, 0);
  assert.equal(ws[0].witness.observation.renewal.at, 2);
  assert.equal(ws[0].witness.observation.renewal.expiredAtRenew, true);

  // 默认 ttlMs=30000 会 <= renewMarginMs=40000，必须夹到 renewMarginMs+1
  const q = makePolicy({ lease: { ttlMs: 60000, workMs: 60000, renewMarginMs: 40000 } });
  assert.equal(resetDial(q, 'lease.ttlMs').lease.ttlMs, 40001);
  assert.equal(isolateDial(q, 'clock.skewMs').lease.ttlMs, 60000);
});
