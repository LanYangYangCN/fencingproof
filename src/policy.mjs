// L1：策略校验与归一 —— 把「一份被声明的分布式锁租约 / fencing token 策略」变成带默认值的规范对象。
// 结构不合法一律 PolicyError（CLI 退出 2），不静默回落到默认值。
import { PolicyError } from './errors.mjs';

export const SCHEMA = 'fencingproof.policy.v1';

export const SECTIONS = ['service', 'holder', 'resource', 'lease', 'clock'];

export const ENUMS = {
  service: {
    acquire: ['exclusive', 'nonexclusive', 'opaque'],
    renewAfterExpiry: ['reject', 'revive', 'opaque'],
    tokenMode: ['strictly-increasing', 'reused', 'client-chosen', 'opaque'],
  },
  holder: {
    renewal: ['before-expiry', 'none', 'opaque'],
    tokenPresentation: ['every-write', 'acquire-only', 'opaque'],
  },
  resource: {
    fencingCheck: ['strict', 'nonstrict', 'none', 'opaque'],
  },
};

// 数值 dial 的取值域（闭区间、整数）。默认值是一份严格策略下的安全基线。
export const NUMERIC = {
  lease: {
    // ttlMs 最小 2：必须存在一个正的续期提前量（0 <= renewMarginMs < ttlMs）；ttlMs=1 时唯一合法
    // 提前量是 0，续期定时器必然恰好在到期时刻触发（半开区间 → 晚于到期），不存在「准时续期」的场景。
    ttlMs: { min: 2, max: 86400000, default: 30000 },
    workMs: { min: 1, max: 86400000, default: 10000 },
    renewMarginMs: { min: 0, max: 86400000, default: 5000 },
  },
  clock: {
    skewMs: { min: 0, max: 86400000, default: 0 },
  },
};

export const DEFAULTS = {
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

// 全部 dial 的登记表（顺序固定：先枚举 dial，再数值 dial）。
export const DIAL_SPECS = [
  { name: 'service.acquire', section: 'service', key: 'acquire', type: 'enum', values: ENUMS.service.acquire },
  { name: 'service.renewAfterExpiry', section: 'service', key: 'renewAfterExpiry', type: 'enum', values: ENUMS.service.renewAfterExpiry },
  { name: 'service.tokenMode', section: 'service', key: 'tokenMode', type: 'enum', values: ENUMS.service.tokenMode },
  { name: 'holder.renewal', section: 'holder', key: 'renewal', type: 'enum', values: ENUMS.holder.renewal },
  { name: 'holder.tokenPresentation', section: 'holder', key: 'tokenPresentation', type: 'enum', values: ENUMS.holder.tokenPresentation },
  { name: 'resource.fencingCheck', section: 'resource', key: 'fencingCheck', type: 'enum', values: ENUMS.resource.fencingCheck },
  { name: 'lease.ttlMs', section: 'lease', key: 'ttlMs', type: 'int', ...NUMERIC.lease.ttlMs },
  { name: 'lease.workMs', section: 'lease', key: 'workMs', type: 'int', ...NUMERIC.lease.workMs },
  { name: 'lease.renewMarginMs', section: 'lease', key: 'renewMarginMs', type: 'int', ...NUMERIC.lease.renewMarginMs },
  { name: 'clock.skewMs', section: 'clock', key: 'skewMs', type: 'int', ...NUMERIC.clock.skewMs },
];

export const DIAL_NAMES = DIAL_SPECS.map((d) => d.name);
export const ENUM_DIAL_NAMES = DIAL_SPECS.filter((d) => d.type === 'enum').map((d) => d.name);

const TOP_KEYS = ['schema', 'name', ...SECTIONS];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function pickEnum(value, name, allowed, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new PolicyError(`${name} 必须是 ${allowed.join(' / ')} 之一（收到 ${JSON.stringify(value)}）`);
  }
  return value;
}

function pickInt(value, name, spec) {
  if (value === undefined) return spec.default;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new PolicyError(`${name} 必须是整数（收到 ${JSON.stringify(value)}）`);
  }
  if (value < spec.min || value > spec.max) {
    throw new PolicyError(`${name} 必须在 [${spec.min}, ${spec.max}] 内（收到 ${value}）`);
  }
  return value;
}

export function validatePolicy(raw) {
  if (!isPlainObject(raw)) throw new PolicyError('策略必须是 JSON 对象');
  for (const k of Object.keys(raw)) {
    if (!TOP_KEYS.includes(k)) throw new PolicyError(`策略里不认识的字段：${k}`);
  }
  if (raw.schema !== SCHEMA) {
    throw new PolicyError(`schema 必须是 "${SCHEMA}"（收到 ${JSON.stringify(raw.schema)}）`);
  }
  const name = raw.name === undefined ? 'unnamed' : raw.name;
  if (typeof name !== 'string' || name.length === 0) throw new PolicyError('name 必须是非空字符串');

  const out = { schema: SCHEMA, name };

  for (const section of SECTIONS) {
    const rawSection = raw[section];
    if (rawSection === undefined) {
      out[section] = {};
    } else if (!isPlainObject(rawSection)) {
      throw new PolicyError(`${section} 必须是 JSON 对象`);
    } else {
      out[section] = { ...rawSection };
    }
  }

  for (const section of SECTIONS) {
    const allowed = DIAL_SPECS.filter((s) => s.section === section).map((s) => s.key);
    for (const k of Object.keys(out[section])) {
      if (!allowed.includes(k)) throw new PolicyError(`${section} 里不认识的字段：${k}`);
    }
  }

  for (const spec of DIAL_SPECS) {
    const rawValue = out[spec.section][spec.key];
    if (spec.type === 'enum') {
      out[spec.section][spec.key] = pickEnum(rawValue, spec.name, spec.values, DEFAULTS[spec.name]);
    } else {
      out[spec.section][spec.key] = pickInt(rawValue, spec.name, spec);
    }
  }

  if (out.lease.renewMarginMs >= out.lease.ttlMs) {
    throw new PolicyError(`lease.renewMarginMs 必须小于 lease.ttlMs（收到 renewMarginMs=${out.lease.renewMarginMs}，ttlMs=${out.lease.ttlMs}）`);
  }

  return {
    schema: SCHEMA,
    name,
    service: {
      acquire: out.service.acquire,
      renewAfterExpiry: out.service.renewAfterExpiry,
      tokenMode: out.service.tokenMode,
    },
    holder: {
      renewal: out.holder.renewal,
      tokenPresentation: out.holder.tokenPresentation,
    },
    resource: {
      fencingCheck: out.resource.fencingCheck,
    },
    lease: {
      ttlMs: out.lease.ttlMs,
      workMs: out.lease.workMs,
      renewMarginMs: out.lease.renewMarginMs,
    },
    clock: {
      skewMs: out.clock.skewMs,
    },
  };
}

// 哪些 dial 被声明为 opaque —— 顺序固定（service → holder → resource，各按字段登记顺序），
// 供 FP110 与结构证明的义务使用。元素形如 "resource.fencingCheck"。
export function opaqueDials(policy) {
  const out = [];
  for (const spec of DIAL_SPECS) {
    if (spec.type !== 'enum') continue;
    if (policy[spec.section]?.[spec.key] === 'opaque') out.push(spec.name);
  }
  return out;
}

export function getDial(policy, name) {
  const [section, key] = name.split('.');
  return policy?.[section]?.[key];
}

export function setDial(policy, name, value) {
  const [section, key] = name.split('.');
  if (!SECTIONS.includes(section) || !DIAL_NAMES.includes(name)) throw new Error(`未知 dial：${name}`);
  return {
    ...policy,
    [section]: { ...policy[section], [key]: value },
  };
}

export function clonePolicy(policy) {
  return {
    ...policy,
    service: { ...policy.service },
    holder: { ...policy.holder },
    resource: { ...policy.resource },
    lease: { ...policy.lease },
    clock: { ...policy.clock },
  };
}
