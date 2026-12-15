import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SCHEMA, SECTIONS, ENUMS, NUMERIC, DEFAULTS, DIAL_SPECS, DIAL_NAMES, ENUM_DIAL_NAMES,
  validatePolicy, opaqueDials, getDial, setDial, clonePolicy, PolicyError,
} from '../src/index.mjs';

test('validatePolicy：默认值归一（严格口径 + 30000/10000/5000/0）', () => {
  const p = validatePolicy({ schema: SCHEMA });
  assert.equal(p.schema, SCHEMA);
  assert.equal(p.name, 'unnamed');
  assert.deepEqual(p.service, { acquire: 'exclusive', renewAfterExpiry: 'reject', tokenMode: 'strictly-increasing' });
  assert.deepEqual(p.holder, { renewal: 'before-expiry', tokenPresentation: 'every-write' });
  assert.deepEqual(p.resource, { fencingCheck: 'strict' });
  assert.deepEqual(p.lease, { ttlMs: 30000, workMs: 10000, renewMarginMs: 5000 });
  assert.deepEqual(p.clock, { skewMs: 0 });
  assert.equal(DIAL_SPECS.length, 10);
  assert.deepEqual(DIAL_NAMES, [
    'service.acquire', 'service.renewAfterExpiry', 'service.tokenMode', 'holder.renewal',
    'holder.tokenPresentation', 'resource.fencingCheck', 'lease.ttlMs', 'lease.workMs',
    'lease.renewMarginMs', 'clock.skewMs',
  ]);
  assert.deepEqual(ENUM_DIAL_NAMES, DIAL_NAMES.slice(0, 6));
  assert.deepEqual(SECTIONS, ['service', 'holder', 'resource', 'lease', 'clock']);
  assert.equal(DEFAULTS['resource.fencingCheck'], 'strict');
  assert.deepEqual(ENUMS.resource.fencingCheck, ['strict', 'nonstrict', 'none', 'opaque']);
  assert.equal(NUMERIC.lease.ttlMs.default, 30000);
});

test('validatePolicy：显式枚举值原样保留、name 缺省为 unnamed', () => {
  const p = validatePolicy({
    schema: SCHEMA,
    service: { acquire: 'nonexclusive', renewAfterExpiry: 'revive', tokenMode: 'client-chosen' },
    holder: { renewal: 'none', tokenPresentation: 'acquire-only' },
    resource: { fencingCheck: 'nonstrict' },
    lease: { ttlMs: 1200, workMs: 800, renewMarginMs: 200 },
    clock: { skewMs: 50 },
  });
  assert.equal(p.name, 'unnamed');
  assert.equal(p.service.acquire, 'nonexclusive');
  assert.equal(p.service.renewAfterExpiry, 'revive');
  assert.equal(p.service.tokenMode, 'client-chosen');
  assert.equal(p.holder.renewal, 'none');
  assert.equal(p.holder.tokenPresentation, 'acquire-only');
  assert.equal(p.resource.fencingCheck, 'nonstrict');
  assert.deepEqual(p.lease, { ttlMs: 1200, workMs: 800, renewMarginMs: 200 });
  assert.equal(p.clock.skewMs, 50);
  // 显式 name 保留
  assert.equal(validatePolicy({ schema: SCHEMA, name: 'redis-lock' }).name, 'redis-lock');
  // 空 section 补默认值
  const q = validatePolicy({ schema: SCHEMA, service: {} });
  assert.equal(q.service.acquire, 'exclusive');
});

test('validatePolicy：未知字段 / schema 错 / 非对象 / 非法枚举 / 非整数 / 越界 / renewMarginMs 不小于 ttlMs 一律 PolicyError', () => {
  const bad = [
    [null, /策略必须是 JSON 对象/],
    [[], /策略必须是 JSON 对象/],
    ['x', /策略必须是 JSON 对象/],
    [{ schema: 'fencingproof.policy.v2' }, /schema 必须是/],
    [{ name: 'x' }, /schema 必须是/],
    [{ schema: SCHEMA, name: '' }, /name 必须是非空字符串/],
    [{ schema: SCHEMA, name: 42 }, /name 必须是非空字符串/],
    [{ schema: SCHEMA, lock: {} }, /策略里不认识的字段：lock/],
    [{ schema: SCHEMA, service: [] }, /service 必须是 JSON 对象/],
    [{ schema: SCHEMA, resource: { fencing: 'strict' } }, /resource 里不认识的字段：fencing/],
    [{ schema: SCHEMA, service: { acquire: 'sometimes' } }, /service\.acquire 必须是/],
    [{ schema: SCHEMA, resource: { fencingCheck: 'loose' } }, /resource\.fencingCheck 必须是/],
    [{ schema: SCHEMA, lease: { ttlMs: 1.5 } }, /lease\.ttlMs 必须是整数/],
    [{ schema: SCHEMA, lease: { ttlMs: '30000' } }, /lease\.ttlMs 必须是整数/],
    [{ schema: SCHEMA, lease: { workMs: 0 } }, /lease\.workMs 必须在 \[1, 86400000\] 内/],
    [{ schema: SCHEMA, clock: { skewMs: -1 } }, /clock\.skewMs 必须在 \[0, 86400000\] 内/],
    [{ schema: SCHEMA, lease: { ttlMs: 1, renewMarginMs: 0 } }, /lease\.ttlMs 必须在 \[2, 86400000\] 内/],
    [{ schema: SCHEMA, lease: { ttlMs: 30000, renewMarginMs: 30000 } }, /renewMarginMs 必须小于 lease\.ttlMs/],
    [{ schema: SCHEMA, lease: { ttlMs: 1000, renewMarginMs: 5000 } }, /renewMarginMs 必须小于 lease\.ttlMs/],
  ];
  for (const [raw, re] of bad) {
    assert.throws(() => validatePolicy(raw), (e) => e instanceof PolicyError && re.test(e.message), JSON.stringify(raw));
  }
});

test('opaqueDials：按固定顺序列出 opaque 的 dial', () => {
  const p = validatePolicy({
    schema: SCHEMA,
    service: { tokenMode: 'opaque' },
    holder: { tokenPresentation: 'opaque' },
    resource: { fencingCheck: 'opaque' },
  });
  assert.deepEqual(opaqueDials(p), ['service.tokenMode', 'holder.tokenPresentation', 'resource.fencingCheck']);
  assert.deepEqual(opaqueDials(validatePolicy({ schema: SCHEMA })), []);
  // 数值 dial 没有 opaque 取值
  const q = validatePolicy({ schema: SCHEMA, clock: { skewMs: 0 } });
  assert.deepEqual(opaqueDials(q), []);
});

test('getDial / setDial / clonePolicy：读取、改写与深拷贝', () => {
  const p = validatePolicy({ schema: SCHEMA, name: 'orig', lease: { ttlMs: 30000 } });
  assert.equal(getDial(p, 'resource.fencingCheck'), 'strict');
  assert.equal(getDial(p, 'lease.ttlMs'), 30000);
  assert.equal(getDial(p, 'nope.nope'), undefined);
  const q = setDial(p, 'resource.fencingCheck', 'none');
  assert.equal(q.resource.fencingCheck, 'none');
  assert.equal(p.resource.fencingCheck, 'strict');
  assert.throws(() => setDial(p, 'resource.bogus', 'x'), /未知 dial：resource\.bogus/);
  const c = clonePolicy(p);
  c.lease.ttlMs = 1;
  c.service.acquire = 'nonexclusive';
  assert.equal(p.lease.ttlMs, 30000);
  assert.equal(p.service.acquire, 'exclusive');
  assert.notEqual(c.lease, p.lease);
  assert.notEqual(c.service, p.service);
});

test('validatePolicy：ttlMs 最小 2 —— ttlMs=2 时 renewMarginMs=0 合法，ttlMs=1 被拒', () => {
  const tiny = validatePolicy({ schema: SCHEMA, lease: { ttlMs: 2, workMs: 2, renewMarginMs: 0 } });
  assert.equal(tiny.lease.ttlMs, 2);
  assert.equal(tiny.lease.renewMarginMs, 0);
  assert.throws(
    () => validatePolicy({ schema: SCHEMA, lease: { ttlMs: 1 } }),
    (e) => e instanceof PolicyError && /lease\.ttlMs 必须在 \[2, 86400000\] 内（收到 1）/.test(e.message),
  );
});
