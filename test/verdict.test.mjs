import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VERDICTS, EXIT_CODES, VERDICT_LABELS, effectOfSeverity, verdictFromFindings,
  exitCodeForVerdict, combineProofStatuses,
} from '../src/index.mjs';

test('effectOfSeverity：critical/error → unsafe，unproven → unproven，warning → null', () => {
  assert.equal(effectOfSeverity('critical'), VERDICTS.UNSAFE);
  assert.equal(effectOfSeverity('error'), VERDICTS.UNSAFE);
  assert.equal(effectOfSeverity('unproven'), VERDICTS.UNPROVEN);
  assert.equal(effectOfSeverity('warning'), null);
  assert.equal(effectOfSeverity('bogus'), null);
});

test('verdictFromFindings：优先级 unsafe > unproven > sound，warning 不改变结论', () => {
  assert.equal(verdictFromFindings([]), VERDICTS.SOUND);
  assert.equal(verdictFromFindings([{ severity: 'warning' }]), VERDICTS.SOUND);
  assert.equal(verdictFromFindings([{ severity: 'unproven' }]), VERDICTS.UNPROVEN);
  assert.equal(verdictFromFindings([{ severity: 'unproven' }, { severity: 'critical' }]), VERDICTS.UNSAFE);
  assert.equal(verdictFromFindings([{ severity: 'warning' }, { severity: 'unproven' }, { severity: 'error' }]), VERDICTS.UNSAFE);
  assert.equal(verdictFromFindings([{ severity: 'warning' }, { severity: 'unproven' }]), VERDICTS.UNPROVEN);
});

test('exitCodeForVerdict：sound=0 / unsafe=1 / unproven=3 / 未知=2', () => {
  assert.equal(exitCodeForVerdict(VERDICTS.SOUND), EXIT_CODES.SOUND);
  assert.equal(exitCodeForVerdict(VERDICTS.UNSAFE), EXIT_CODES.UNSAFE);
  assert.equal(exitCodeForVerdict(VERDICTS.UNPROVEN), EXIT_CODES.UNPROVEN);
  assert.equal(exitCodeForVerdict('bogus'), EXIT_CODES.USAGE);
  assert.equal(EXIT_CODES.SOUND, 0);
  assert.equal(EXIT_CODES.UNSAFE, 1);
  assert.equal(EXIT_CODES.USAGE, 2);
  assert.equal(EXIT_CODES.UNPROVEN, 3);
});

test('combineProofStatuses：unsound > unproven > sound，warning 不影响证明状态', () => {
  assert.equal(combineProofStatuses([]), 'sound');
  assert.equal(combineProofStatuses(['sound', 'warning']), 'sound');
  assert.equal(combineProofStatuses(['sound', 'unproven']), 'unproven');
  assert.equal(combineProofStatuses(['unproven', 'unsound', 'sound']), 'unsound');
  assert.equal(combineProofStatuses(['warning', 'unproven']), 'unproven');
});

test('VERDICT_LABELS：三种结论都有中文说明', () => {
  for (const v of Object.values(VERDICTS)) {
    assert.equal(typeof VERDICT_LABELS[v], 'string');
    assert.ok(VERDICT_LABELS[v].length > 0);
  }
});
