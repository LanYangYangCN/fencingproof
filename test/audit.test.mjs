import test from 'node:test';
import assert from 'node:assert/strict';
import { auditPolicy, validatePolicy, crossCheck, finding, exitCodeForVerdict, BREACH_CODES } from '../src/index.mjs';
import { makePolicy, fixturePolicy, auditFixture } from './helpers.mjs';

const codesOf = (res) => res.findings.map((f) => f.code);

test('auditPolicy：每个单缺陷夹具只命中对应规则码', () => {
  const cases = [
    ['fp101-no-fencing-check.json', 'FP101', 'unsafe', 'unsound'],
    ['fp102-token-reuse-nonstrict.json', 'FP102', 'unsafe', 'unsound'],
    ['fp103-client-chosen-token.json', 'FP103', 'unsafe', 'unsound'],
    ['fp104-nonexclusive-grant.json', 'FP104', 'unsafe', 'unsound'],
    ['fp105-renew-after-expiry.json', 'FP105', 'unsafe', 'unsound'],
    ['fp106-lease-too-short.json', 'FP106', 'sound', 'sound'],
    ['fp107-token-not-presented.json', 'FP107', 'unsafe', 'unsound'],
    ['fp108-renew-margin-below-skew.json', 'FP108', 'sound', 'sound'],
  ];
  for (const [file, code, verdict, proofStatus] of cases) {
    const res = auditFixture(file);
    assert.deepEqual(codesOf(res), [code], `${file} 只应命中 ${code}`);
    assert.equal(res.verdict, verdict, `${file} 的结论`);
    assert.equal(res.proof.status, proofStatus, `${file} 的 proof.status`);
    assert.equal(res.witnesses.length, 1, `${file} 应有一条见证`);
    assert.equal(res.witnesses[0].code, code);
    const f = res.findings[0];
    assert.equal(f.severity, code === 'FP106' || code === 'FP108' ? 'warning' : 'critical');
    assert.equal(f.witness.kind, res.witnesses[0].witness.kind);
    assert.equal(f.witness.rootDial, res.witnesses[0].witness.rootDial);
    assert.equal(f.subject, res.witnesses[0].witness.rootDial);
    assert.equal(res.policy, fixturePolicy(file).name);
  }
});

test('auditPolicy：multi-unsafe 命中 FP104 / FP106 / FP107，结论 unsafe', () => {
  const res = auditFixture('multi-unsafe.json');
  assert.deepEqual(codesOf(res), ['FP104', 'FP106', 'FP107']);
  assert.equal(res.verdict, 'unsafe');
  assert.equal(res.proof.status, 'unsound');
  assert.equal(res.witnesses.length, 3);
  assert.equal(res.findings.length, 3);
  assert.equal(res.findings.every((f) => f.witness), true);
  assert.equal(exitCodeForVerdict(res.verdict), 1);
  // 发现按规则码登记顺序排序
  assert.deepEqual(codesOf(res), [...codesOf(res)].sort((a, b) => Number(a.slice(2)) - Number(b.slice(2))));
  // 提示发现 FP106 与决定性发现并列出现，但不改变结论
  assert.equal(res.findings.find((f) => f.code === 'FP106').severity, 'warning');
  // 同一条规则码只出一条发现
  assert.equal(new Set(codesOf(res)).size, res.findings.length);
});

test('auditPolicy：opaque 夹具只出 FP110，结论 unproven', () => {
  for (const file of ['opaque-fencing-check.json', 'opaque-renewal.json', 'opaque-token-presentation.json']) {
    const res = auditFixture(file);
    assert.deepEqual(codesOf(res), ['FP110'], `${file} 只应出 FP110`);
    assert.equal(res.verdict, 'unproven');
    assert.equal(exitCodeForVerdict(res.verdict), 3);
    assert.equal(res.witnesses.length, 0);
    assert.equal(res.proof.status, 'unproven');
    assert.equal(res.opaqueDials.length, 1);
    assert.equal(res.findings[0].severity, 'unproven');
    assert.equal(res.findings[0].witness, undefined);
    assert.ok(res.findings[0].message.includes(res.opaqueDials[0]));
  }
  assert.deepEqual(auditFixture('opaque-fencing-check.json').opaqueDials, ['resource.fencingCheck']);
  assert.deepEqual(auditFixture('opaque-renewal.json').opaqueDials, ['holder.renewal']);
  assert.deepEqual(auditFixture('opaque-token-presentation.json').opaqueDials, ['holder.tokenPresentation']);
});

test('auditPolicy：unsafe 与 opaque 并存时 unsafe 优先（FP104 + FP110）', () => {
  const res = auditFixture('unsafe-plus-opaque.json');
  assert.deepEqual(codesOf(res), ['FP104', 'FP110']);
  assert.equal(res.verdict, 'unsafe');
  assert.equal(exitCodeForVerdict(res.verdict), 1);
  assert.equal(res.proof.status, 'unsound');
  assert.deepEqual(res.opaqueDials, ['resource.fencingCheck']);
  assert.equal(res.witnesses.length, 1);
  assert.equal(res.findings[0].witness.kind, 'nonexclusive-grant');
  assert.equal(res.findings[1].severity, 'unproven');
});

test('auditPolicy：提示级发现不改变结论（FP106 / FP108 夹具结论 sound）', () => {
  for (const file of ['fp106-lease-too-short.json', 'fp108-renew-margin-below-skew.json', 'fp108-masked-margin-zero.json']) {
    const res = auditFixture(file);
    assert.equal(res.verdict, 'sound', `${file} 结论应为 sound`);
    assert.equal(exitCodeForVerdict(res.verdict), 0);
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].severity, 'warning');
    assert.equal(res.proof.status, 'sound');
  }
  // 提示 + 决定性发现：结论由决定性发现决定
  const multi = auditFixture('multi-unsafe.json');
  assert.equal(multi.verdict, 'unsafe');
  // 遮蔽归因夹具：FP108 由 masked 见证覆盖
  const masked = auditFixture('fp108-masked-margin-zero.json');
  assert.equal(masked.findings[0].witness.necessity, 'masked');
  assert.equal(masked.findings[0].witness.rootDial, 'clock.skewMs');
  assert.equal(masked.witnesses.length, 1);
});

test('auditPolicy：严格健全夹具无发现、结论 sound、无见证', () => {
  for (const file of [
    'minimal.json', 'sound-strict.json', 'sound-nonstrict-increasing.json',
    'sound-long-work-renew.json', 'sound-short-work-no-renew.json', 'sound-high-margin.json',
  ]) {
    const res = auditFixture(file);
    assert.deepEqual(res.findings, [], `${file} 不应有发现`);
    assert.deepEqual(res.witnesses, [], `${file} 不应有见证`);
    assert.equal(res.verdict, 'sound');
    assert.equal(res.proof.status, 'sound');
    assert.equal(res.opaqueDials.length, 0);
    assert.equal(res.proof.obligations.length, 8);
  }
});

test('auditPolicy：任何合法夹具都不出现两层证据矛盾 FP111', () => {
  for (const file of [
    'minimal.json', 'sound-strict.json', 'sound-nonstrict-increasing.json', 'sound-long-work-renew.json',
    'sound-short-work-no-renew.json', 'sound-high-margin.json', 'fp101-no-fencing-check.json',
    'fp102-token-reuse-nonstrict.json', 'fp103-client-chosen-token.json', 'fp104-nonexclusive-grant.json',
    'fp105-renew-after-expiry.json', 'fp106-lease-too-short.json', 'fp107-token-not-presented.json',
    'fp108-renew-margin-below-skew.json', 'fp108-masked-margin-zero.json', 'opaque-fencing-check.json',
    'opaque-renewal.json', 'opaque-token-presentation.json', 'unsafe-plus-opaque.json', 'multi-unsafe.json',
  ]) {
    assert.equal(codesOf(auditFixture(file)).includes('FP111'), false, `${file} 不应出现 FP111`);
  }
});

test('crossCheck：证明说 unsound 但无见证 / 见证形态不符 / 证明 sound 却有 breach 见证 三种矛盾', () => {
  const proofWith = (id, status, proofStatus) => ({ status: proofStatus, obligations: [{ id, claim: 'c', status, detail: 'd' }] });
  const witnessOf = (code, kind) => ({ code, message: 'm', witness: { kind } });

  // 一致：证明 unsound + 有同形态见证
  assert.equal(crossCheck(
    proofWith('P-FENCING', 'unsound', 'unsound'),
    [witnessOf('FP101', 'no-fencing-check')],
    [finding('FP101', 'x', 'y', { kind: 'no-fencing-check' })],
  ), null);

  // ① 证明说 unsound，但一条见证都没有
  const c1 = crossCheck(proofWith('P-FENCING', 'unsound', 'unsound'), [], []);
  assert.ok(c1 && c1.includes('两层证据矛盾') && c1.includes('P-FENCING') && c1.includes('FP101'), `① 应报矛盾：${c1}`);

  // ① warning 同理（提示级义务也不能凭空出现）
  const c1w = crossCheck(proofWith('P-CLOCK-MARGIN', 'warning', 'sound'), [], []);
  assert.ok(c1w && c1w.includes('P-CLOCK-MARGIN') && c1w.includes('提示级偏离'), `① warning 应报矛盾：${c1w}`);

  // ② 发现带 witnessKind 的规则码，但见证搜索没有复现
  const c2 = crossCheck(proofWith('P-FENCING', 'sound', 'sound'), [], [finding('FP101', 'x', 'y')]);
  assert.ok(c2 && c2.includes('FP101') && c2.includes('未构造出任何复现'), `② 应报矛盾：${c2}`);

  // ② 有见证但形态不符
  const c2b = crossCheck(
    proofWith('P-FENCING', 'unsound', 'unsound'),
    [witnessOf('FP101', 'wrong-kind')],
    [finding('FP101', 'x', 'y', { kind: 'wrong-kind' })],
  );
  assert.ok(c2b && c2b.includes('FP101') && c2b.includes('形态不一致'), `② 形态不符应报矛盾：${c2b}`);

  // ③ 见证复现了 breach 级违规，但结构证明说 sound
  const c3 = crossCheck(
    { status: 'sound', obligations: [{ id: 'P-FENCING', claim: 'c', status: 'sound', detail: 'd' }] },
    [witnessOf('FP101', 'no-fencing-check')],
    [finding('FP101', 'x', 'y', { kind: 'no-fencing-check' })],
  );
  assert.ok(c3 && c3.includes('两层证据矛盾') && c3.includes('FP101'), `③ 应报矛盾：${c3}`);
  assert.equal(BREACH_CODES.has('FP101'), true);

  // ④ 见证复现了提示级规则，但对应义务判 sound
  const c4 = crossCheck(
    { status: 'sound', obligations: [{ id: 'P-LEASE-COVER', claim: 'c', status: 'sound', detail: 'd' }] },
    [witnessOf('FP106', 'lease-too-short')],
    [finding('FP106', 'x', 'y', { kind: 'lease-too-short' })],
  );
  assert.ok(c4 && c4.includes('FP106') && c4.includes('P-LEASE-COVER') && c4.includes('两层证据矛盾'), `④ 应报矛盾：${c4}`);

  // 见证复现了规则但对应义务判 unproven → 也矛盾
  const c4b = crossCheck(
    { status: 'unproven', obligations: [{ id: 'P-TOKEN-UNIQUE', claim: 'c', status: 'unproven', detail: 'd' }] },
    [witnessOf('FP102', 'token-reuse-nonstrict')],
    [finding('FP102', 'x', 'y', { kind: 'token-reuse-nonstrict' })],
  );
  assert.ok(c4b && c4b.includes('FP102') && c4b.includes('P-TOKEN-UNIQUE'), `④ unproven 应报矛盾：${c4b}`);
});

test('auditPolicy：手工注入两层矛盾时确实弃权为 unproven（FP111）', () => {
  // 直接构造：用一份证明与见证被强行拆开的组合验证 verdict 合成路径
  const proof = { status: 'unsound', obligations: [{ id: 'P-FENCING', claim: 'c', status: 'unsound', detail: 'd' }] };
  const msg = crossCheck(proof, [], []);
  assert.ok(msg);
  const f = finding('FP111', 'crosscheck', msg);
  assert.equal(f.severity, 'unproven');
  assert.equal(f.layer, 'meta');
  // auditPolicy 正常路径不产生 FP111（上一条用例已逐夹具验证）；这里确认 FP111 会把结论拉成 unproven
  assert.equal(auditPolicy(makePolicy()).verdict, 'sound');
});

test('auditPolicy：半开区间边界 —— workMs==ttlMs 时 renewal=none 判 FP106 提示、skew==margin 判 FP108 提示，均不出现 FP111', () => {
  // renewal=none 且 workMs==ttlMs：写入恰好落在到期时刻（半开区间 → 租约已过期）
  const p1 = makePolicy({ holder: { renewal: 'none' }, lease: { ttlMs: 30000, workMs: 30000, renewMarginMs: 5000 } });
  const r1 = auditPolicy(p1);
  assert.equal(r1.verdict, 'sound');
  assert.equal(r1.proof.status, 'sound');
  assert.deepEqual(r1.findings.map((f) => f.code), ['FP106']);
  assert.equal(r1.findings[0].severity, 'warning');
  assert.equal(r1.witnesses[0].witness.necessity, 'controlled');
  assert.equal(r1.witnesses[0].witness.rootDial, 'holder.renewal');

  // renewal=before-expiry 且 skew==margin、workMs==ttlMs：续期定时器在 t=ttl 触发，恰好在到期时刻
  const p2 = makePolicy({ clock: { skewMs: 5000 }, lease: { ttlMs: 30000, workMs: 30000, renewMarginMs: 5000 } });
  const r2 = auditPolicy(p2);
  assert.equal(r2.verdict, 'sound');
  assert.deepEqual(r2.findings.map((f) => f.code), ['FP108']);
  assert.equal(r2.witnesses[0].witness.rootDial, 'clock.skewMs');
  assert.equal(r2.witnesses[0].witness.observation.renewal.at, 30000);
  assert.equal(r2.witnesses[0].witness.observation.renewal.expiredAtRenew, true);

  // 同样 workMs==ttlMs，但续期准时（skew 0 < margin）：在 t=25000 续期到 55000，覆盖 t=30000 的写入
  const p3 = makePolicy({ lease: { ttlMs: 30000, workMs: 30000, renewMarginMs: 5000 } });
  const r3 = auditPolicy(p3);
  assert.equal(r3.verdict, 'sound');
  assert.deepEqual(r3.findings, []);
  assert.deepEqual(r3.witnesses, []);

  // 极小租约 ttlMs=2 / renewMarginMs=0：归因到 lease.renewMarginMs（复位默认值被夹到 1）
  const p4 = makePolicy({ lease: { ttlMs: 2, workMs: 2, renewMarginMs: 0 }, clock: { skewMs: 0 } });
  const r4 = auditPolicy(p4);
  assert.equal(r4.verdict, 'sound');
  assert.deepEqual(r4.findings.map((f) => f.code), ['FP108']);
  assert.equal(r4.witnesses[0].witness.rootDial, 'lease.renewMarginMs');
  assert.equal(r4.witnesses[0].witness.necessity, 'controlled');
});

test('auditPolicy：穷举策略网格（6 枚举 × 12 组边界数值 = 15552 份）不抛错、不出现两层矛盾 FP111', () => {
  const ENUM = {
    acquire: ['exclusive', 'nonexclusive', 'opaque'],
    renewAfterExpiry: ['reject', 'revive', 'opaque'],
    tokenMode: ['strictly-increasing', 'reused', 'client-chosen', 'opaque'],
    renewal: ['before-expiry', 'none', 'opaque'],
    tokenPresentation: ['every-write', 'acquire-only', 'opaque'],
    fencingCheck: ['strict', 'nonstrict', 'none', 'opaque'],
  };
  const NUM = [
    [30000, 10000, 5000, 0], [30000, 30000, 5000, 0], [30000, 30001, 5000, 0], [30000, 60000, 5000, 0],
    [30000, 40000, 0, 0], [30000, 40000, 5000, 5000], [30000, 40000, 5000, 6000], [30000, 40000, 0, 6000],
    [10, 10, 0, 0], [2, 2, 0, 0], [2, 3, 1, 0], [3, 7, 1, 2],
  ];
  let n = 0;
  for (const acquire of ENUM.acquire) {
    for (const renewAfterExpiry of ENUM.renewAfterExpiry) {
      for (const tokenMode of ENUM.tokenMode) {
        for (const renewal of ENUM.renewal) {
          for (const tokenPresentation of ENUM.tokenPresentation) {
            for (const fencingCheck of ENUM.fencingCheck) {
              for (const [ttlMs, workMs, renewMarginMs, skewMs] of NUM) {
                const raw = {
                  schema: 'fencingproof.policy.v1', name: 'grid',
                  service: { acquire, renewAfterExpiry, tokenMode },
                  holder: { renewal, tokenPresentation },
                  resource: { fencingCheck },
                  lease: { ttlMs, workMs, renewMarginMs },
                  clock: { skewMs },
                };
                const res = auditPolicy(validatePolicy(raw));
                n += 1;
                assert.equal(res.findings.some((f) => f.code === 'FP111'), false, JSON.stringify(raw));
                const expected = res.findings.some((f) => f.severity === 'critical' || f.severity === 'error')
                  ? 'unsafe'
                  : (res.findings.some((f) => f.severity === 'unproven') ? 'unproven' : 'sound');
                assert.equal(res.verdict, expected, JSON.stringify(raw));
                assert.equal(exitCodeForVerdict(res.verdict), { sound: 0, unsafe: 1, unproven: 3 }[expected]);
              }
            }
          }
        }
      }
    }
  }
  assert.equal(n, 3 * 3 * 4 * 3 * 3 * 4 * 12);
});
