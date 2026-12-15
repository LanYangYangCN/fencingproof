import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LAYERS, LAYER_LABELS, SEVERITIES, DECIDING_SEVERITIES, RULES, RULES_BY_CODE, RULE_ORDER,
  BREACH_CODES, WITNESS_KINDS, finding, KIND_OF_CODE,
} from '../src/index.mjs';

test('规则表：10 条规则码按顺序登记，8 条带见证形态、2 条提示、2 条元层', () => {
  assert.deepEqual(RULES.map((r) => r.code), [
    'FP101', 'FP102', 'FP103', 'FP104', 'FP105', 'FP106', 'FP107', 'FP108', 'FP110', 'FP111',
  ]);
  assert.equal(RULES.length, 10);
  assert.equal(RULES.filter((r) => r.witnessKind).length, 8);
  assert.equal(RULES.filter((r) => r.severity === 'warning').length, 2);
  assert.equal(RULES.filter((r) => r.layer === 'meta').length, 2);
  assert.equal(RULES_BY_CODE.size, 10);
  assert.equal(RULE_ORDER.get('FP101'), 0);
  assert.equal(RULE_ORDER.get('FP111'), 9);
  // 单缺陷夹具的规则码分布：资源层 2、发放层 3、持有层 2、时钟层 1
  const count = (layer) => RULES.filter((r) => r.layer === layer).length;
  assert.equal(count('resource'), 2);
  assert.equal(count('issuer'), 3);
  assert.equal(count('holder'), 2);
  assert.equal(count('clock'), 1);
});

test('规则表：层级标签、严重度枚举与见证形态表双向一致', () => {
  assert.deepEqual(LAYERS, ['resource', 'issuer', 'holder', 'clock', 'meta']);
  for (const layer of LAYERS) {
    assert.equal(typeof LAYER_LABELS[layer], 'string');
    assert.ok(LAYER_LABELS[layer].length > 0);
  }
  assert.deepEqual(SEVERITIES, ['critical', 'error', 'warning', 'unproven']);
  assert.deepEqual(DECIDING_SEVERITIES, ['critical', 'error', 'unproven']);
  for (const r of RULES) {
    assert.ok(SEVERITIES.includes(r.severity), `${r.code} 的严重度 ${r.severity} 不合法`);
    assert.ok(LAYERS.includes(r.layer), `${r.code} 的层级 ${r.layer} 不合法`);
    if (r.witnessKind) {
      assert.ok(WITNESS_KINDS.includes(r.witnessKind), `${r.code} 的形态 ${r.witnessKind} 不在 WITNESS_KINDS`);
      assert.equal(r.witness, 'fixture', `${r.code} 带见证形态却不是 fixture`);
    }
  }
  // KIND_OF_CODE 与规则表的 witnessKind 一一对应（双向、顺序一致）
  assert.deepEqual(Object.keys(KIND_OF_CODE), RULES.filter((r) => r.witnessKind).map((r) => r.code));
  for (const r of RULES) {
    if (r.witnessKind) assert.equal(KIND_OF_CODE[r.code], r.witnessKind);
  }
  assert.deepEqual(Object.values(KIND_OF_CODE), WITNESS_KINDS);
  assert.equal(RULES_BY_CODE.get('FP110').witnessKind, null);
  assert.equal(RULES_BY_CODE.get('FP111').witness, 'mutation');
});

test('BREACH_CODES：只含会改变结论且 breach=true 的规则码（6 条，不含提示与元层）', () => {
  assert.deepEqual([...BREACH_CODES], ['FP101', 'FP102', 'FP103', 'FP104', 'FP105', 'FP107']);
  assert.equal(BREACH_CODES.has('FP106'), false);
  assert.equal(BREACH_CODES.has('FP108'), false);
  assert.equal(BREACH_CODES.has('FP110'), false);
  assert.equal(BREACH_CODES.has('FP111'), false);
  for (const r of RULES) {
    if (BREACH_CODES.has(r.code)) {
      assert.equal(r.breach, true);
      assert.ok(r.severity === 'critical' || r.severity === 'error');
    }
  }
});

test('finding：返回规则元数据 + subject/message，未登记规则码抛错', () => {
  const f = finding('FP101', 'resource.fencingCheck', '说明');
  assert.equal(f.code, 'FP101');
  assert.equal(f.layer, 'resource');
  assert.equal(f.severity, 'critical');
  assert.equal(f.title, 'no-fencing-check');
  assert.equal(f.subject, 'resource.fencingCheck');
  assert.equal(f.message, '说明');
  assert.equal('witness' in f, false);
  const w = finding('FP104', 'service.acquire', '说明', { kind: 'nonexclusive-grant' });
  assert.deepEqual(w.witness, { kind: 'nonexclusive-grant' });
  assert.throws(() => finding('FP999', 'x', 'y'), /未登记的规则码：FP999/);
});
