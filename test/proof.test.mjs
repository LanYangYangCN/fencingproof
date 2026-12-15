import test from 'node:test';
import assert from 'node:assert/strict';
import { provePolicy } from '../src/index.mjs';
import { makePolicy, fixturePolicy } from './helpers.mjs';

const statusOf = (proof, id) => proof.obligations.find((o) => o.id === id)?.status;
const IDS = [
  'P-FENCING', 'P-TOKEN-UNIQUE', 'P-TOKEN-ORDER', 'P-EXCLUSIVE',
  'P-RENEW-AFTER-EXPIRY', 'P-LEASE-COVER', 'P-TOKEN-PRESENT', 'P-CLOCK-MARGIN',
];

test('provePolicy：严格默认 8 条义务全部 sound', () => {
  const proof = provePolicy(makePolicy());
  assert.equal(proof.status, 'sound');
  assert.deepEqual(proof.obligations.map((o) => o.id), IDS);
  for (const o of proof.obligations) assert.equal(o.status, 'sound', `${o.id} 应为 sound`);
  assert.deepEqual(proof.opaqueDials, []);
  for (const o of proof.obligations) {
    assert.equal(typeof o.claim, 'string');
    assert.ok(o.claim.length > 0);
    assert.equal(typeof o.detail, 'string');
    assert.ok(o.detail.length > 0);
  }
});

test('provePolicy：每个单点偏离夹具只让对应义务 unsound/warning，其余 sound', () => {
  const cases = [
    ['fp101-no-fencing-check.json', 'P-FENCING', 'unsound', 'unsound'],
    ['fp102-token-reuse-nonstrict.json', 'P-TOKEN-UNIQUE', 'unsound', 'unsound'],
    ['fp103-client-chosen-token.json', 'P-TOKEN-ORDER', 'unsound', 'unsound'],
    ['fp104-nonexclusive-grant.json', 'P-EXCLUSIVE', 'unsound', 'unsound'],
    ['fp105-renew-after-expiry.json', 'P-RENEW-AFTER-EXPIRY', 'unsound', 'unsound'],
    ['fp106-lease-too-short.json', 'P-LEASE-COVER', 'warning', 'sound'],
    ['fp107-token-not-presented.json', 'P-TOKEN-PRESENT', 'unsound', 'unsound'],
    ['fp108-renew-margin-below-skew.json', 'P-CLOCK-MARGIN', 'warning', 'sound'],
    ['fp108-masked-margin-zero.json', 'P-CLOCK-MARGIN', 'warning', 'sound'],
  ];
  for (const [file, id, status, proofStatus] of cases) {
    const proof = provePolicy(fixturePolicy(file));
    assert.equal(statusOf(proof, id), status, `${file} 的 ${id} 应为 ${status}`);
    assert.equal(proof.status, proofStatus, `${file} 的 proof.status 应为 ${proofStatus}`);
    for (const other of IDS.filter((x) => x !== id)) {
      assert.equal(statusOf(proof, other), 'sound', `${file} 的 ${other} 应为 sound`);
    }
    assert.equal(proof.obligations.length, 8);
  }
});

test('provePolicy：opaque dial 生成 OPAQUE 义务并让相关义务 unproven', () => {
  const a = provePolicy(fixturePolicy('opaque-fencing-check.json'));
  assert.equal(a.status, 'unproven');
  assert.deepEqual(a.opaqueDials, ['resource.fencingCheck']);
  assert.equal(a.obligations.length, 9);
  assert.equal(statusOf(a, 'OPAQUE-resource.fencingCheck'), 'unproven');
  for (const id of ['P-FENCING', 'P-TOKEN-UNIQUE', 'P-TOKEN-ORDER']) assert.equal(statusOf(a, id), 'unproven');
  for (const id of ['P-EXCLUSIVE', 'P-RENEW-AFTER-EXPIRY', 'P-LEASE-COVER', 'P-TOKEN-PRESENT', 'P-CLOCK-MARGIN']) {
    assert.equal(statusOf(a, id), 'sound');
  }

  const b = provePolicy(fixturePolicy('opaque-renewal.json'));
  assert.equal(b.status, 'unproven');
  assert.deepEqual(b.opaqueDials, ['holder.renewal']);
  assert.equal(statusOf(b, 'OPAQUE-holder.renewal'), 'unproven');
  assert.equal(statusOf(b, 'P-LEASE-COVER'), 'unproven');
  assert.equal(statusOf(b, 'P-CLOCK-MARGIN'), 'unproven');
  assert.equal(statusOf(b, 'P-TOKEN-PRESENT'), 'sound');
  assert.equal(statusOf(b, 'P-FENCING'), 'sound');

  const c = provePolicy(fixturePolicy('opaque-token-presentation.json'));
  assert.equal(c.status, 'unproven');
  for (const id of ['P-FENCING', 'P-TOKEN-UNIQUE', 'P-TOKEN-ORDER', 'P-TOKEN-PRESENT']) assert.equal(statusOf(c, id), 'unproven');
  assert.equal(statusOf(c, 'P-EXCLUSIVE'), 'sound');
});

test('provePolicy：非 strict 组合的关闭路径（nonstrict+reused 才 unsound；client-chosen 需校验生效）', () => {
  // nonstrict + 严格递增：sound（不会出现相等 token）
  const nonstrict = provePolicy(makePolicy({ resource: { fencingCheck: 'nonstrict' } }));
  assert.equal(statusOf(nonstrict, 'P-FENCING'), 'sound');
  assert.equal(statusOf(nonstrict, 'P-TOKEN-UNIQUE'), 'sound');
  assert.equal(nonstrict.status, 'sound');

  // reused + strict：sound（相等 token 被拒绝）
  const reusedStrict = provePolicy(makePolicy({ service: { tokenMode: 'reused' }, resource: { fencingCheck: 'strict' } }));
  assert.equal(statusOf(reusedStrict, 'P-TOKEN-UNIQUE'), 'sound');
  assert.equal(reusedStrict.status, 'sound');

  // acquire-only：P-FENCING / P-TOKEN-UNIQUE / P-TOKEN-ORDER 都让位给 P-TOKEN-PRESENT
  const acquireOnly = provePolicy(makePolicy({ holder: { tokenPresentation: 'acquire-only' } }));
  assert.equal(statusOf(acquireOnly, 'P-FENCING'), 'sound');
  assert.equal(statusOf(acquireOnly, 'P-TOKEN-UNIQUE'), 'sound');
  assert.equal(statusOf(acquireOnly, 'P-TOKEN-ORDER'), 'sound');
  assert.equal(statusOf(acquireOnly, 'P-TOKEN-PRESENT'), 'unsound');
  assert.equal(acquireOnly.status, 'unsound');

  // client-chosen + acquire-only：token 大小顺序无从被资源侧看到，由 P-TOKEN-PRESENT 单独说明
  const clientAcquireOnly = provePolicy(makePolicy({ service: { tokenMode: 'client-chosen' }, holder: { tokenPresentation: 'acquire-only' } }));
  assert.equal(statusOf(clientAcquireOnly, 'P-TOKEN-ORDER'), 'sound');
  assert.equal(statusOf(clientAcquireOnly, 'P-TOKEN-PRESENT'), 'unsound');
  assert.equal(clientAcquireOnly.status, 'unsound');

  // client-chosen + revive：由 P-RENEW-AFTER-EXPIRY 说明
  const revive = provePolicy(makePolicy({ service: { tokenMode: 'client-chosen', renewAfterExpiry: 'revive' } }));
  assert.equal(statusOf(revive, 'P-TOKEN-ORDER'), 'sound');
  assert.equal(statusOf(revive, 'P-RENEW-AFTER-EXPIRY'), 'unsound');

  // client-chosen + fencingCheck=none：由 P-FENCING 说明
  const noCheck = provePolicy(makePolicy({ service: { tokenMode: 'client-chosen' }, resource: { fencingCheck: 'none' } }));
  assert.equal(statusOf(noCheck, 'P-TOKEN-ORDER'), 'sound');
  assert.equal(statusOf(noCheck, 'P-FENCING'), 'unsound');

  // renewal=none 且 workMs <= ttlMs：两条提示义务都 sound
  const shortNoRenew = provePolicy(makePolicy({ holder: { renewal: 'none' }, lease: { ttlMs: 30000, workMs: 20000, renewMarginMs: 5000 } }));
  assert.equal(statusOf(shortNoRenew, 'P-LEASE-COVER'), 'sound');
  assert.equal(statusOf(shortNoRenew, 'P-CLOCK-MARGIN'), 'sound');
  assert.equal(shortNoRenew.status, 'sound');

  // renewal=none 且 workMs > ttlMs：P-LEASE-COVER 提示；P-CLOCK-MARGIN 因不续期而 sound
  const longNoRenew = provePolicy(makePolicy({ holder: { renewal: 'none' }, lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 } }));
  assert.equal(statusOf(longNoRenew, 'P-LEASE-COVER'), 'warning');
  assert.equal(statusOf(longNoRenew, 'P-CLOCK-MARGIN'), 'sound');
  assert.equal(longNoRenew.status, 'sound');

  // 时钟偏差被提前量吸收：两条都 sound
  const highMargin = provePolicy(makePolicy({ lease: { ttlMs: 30000, workMs: 60000, renewMarginMs: 5000 }, clock: { skewMs: 4000 } }));
  assert.equal(statusOf(highMargin, 'P-CLOCK-MARGIN'), 'sound');
  assert.equal(statusOf(highMargin, 'P-LEASE-COVER'), 'sound');
  assert.equal(highMargin.status, 'sound');
});

test('provePolicy：提示级偏离不改变 proof.status', () => {
  const a = provePolicy(fixturePolicy('fp106-lease-too-short.json'));
  assert.equal(a.status, 'sound');
  assert.equal(statusOf(a, 'P-LEASE-COVER'), 'warning');
  const b = provePolicy(fixturePolicy('fp108-renew-margin-below-skew.json'));
  assert.equal(b.status, 'sound');
  assert.equal(statusOf(b, 'P-CLOCK-MARGIN'), 'warning');
  // 提示 + opaque：证明状态是 unproven 而不是 sound
  const c = provePolicy(makePolicy({ holder: { renewal: 'none' }, lease: { ttlMs: 30000, workMs: 40000, renewMarginMs: 5000 }, service: { acquire: 'opaque' } }));
  assert.equal(statusOf(c, 'P-LEASE-COVER'), 'warning');
  assert.equal(statusOf(c, 'P-EXCLUSIVE'), 'unproven');
  assert.equal(c.status, 'unproven');
});
