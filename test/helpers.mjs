import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePolicy, auditPolicy, SCHEMA } from '../src/index.mjs';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const FIX_DIR = join(ROOT, 'examples', 'fixtures');

export function fixtureRaw(name) {
  return JSON.parse(readFileSync(join(FIX_DIR, name), 'utf8'));
}

export function fixturePolicy(name) {
  return validatePolicy(fixtureRaw(name));
}

export function auditFixture(name) {
  return auditPolicy(fixturePolicy(name));
}

// 以一份最小合法策略为底，覆盖若干 section 字段（测试里拼边界策略用）。
export function makePolicy(overrides = {}) {
  const base = { schema: SCHEMA, name: 'test-policy' };
  for (const [section, value] of Object.entries(overrides)) {
    base[section] = value;
  }
  return validatePolicy(base);
}
