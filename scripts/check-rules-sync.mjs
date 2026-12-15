#!/usr/bin/env node
// 门禁②：规则表 ↔ 见证形态 ↔ 证明发射点 ↔ 夹具 ↔ README 四处同步 + 依赖分层核对。
//
// 为什么必须有：规则码散落在 rules.mjs（声明）、witness.mjs（KIND_OF_CODE 形态表 + 探针）、
// proof.mjs（结构证明义务）、audit.mjs（OBLIGATION_CODES 与元层发现）、README.md（文档）多处。
// 任一处漏改都会让「文档说的」和「实际判的」不一致（铁律 11/127/130：数出来的数字三向对齐，
// 并故意改错验红）。
//
// 检查项：
//   1. 每条带 witnessKind 的规则码，witness.mjs 的 KIND_OF_CODE 必须给出同名形态；
//      KIND_OF_CODE 里也不许出现规则表里没有的码；
//   2. src/ 下任何文件（含注释）里出现的 FPxxx 规则码都必须已在规则表登记；
//   3. README.md 里出现的规则码集合必须与 rules.mjs 完全一致（不多不少）；
//   4. 每个层级都有 LAYER_LABELS 标签，且每条规则的 witnessKind 都在 WITNESS_KINDS 里；
//   5. 带 witnessKind 的规则必须声明 witness='fixture'（否则夹具矩阵覆盖不到）；
//   6. ARCHITECTURE.md 的依赖分层表必须与 src/ 的实际 import 方向一致（表不能比代码旧）；
//   7. 每条 witness='fixture' 的规则码必须被至少一份合法夹具的审计发现真实命中（铁律 24/83）。
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { RULES, RULES_BY_CODE, WITNESS_KINDS } from '../src/rules.mjs';
import { validatePolicy } from '../src/policy.mjs';
import { auditPolicy } from '../src/audit.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const codesIn = (text) => new Set((text.match(/FP\d{3}/g) ?? []));

const problems = [];
const ruleCodes = new Set(RULES.map((r) => r.code));
const srcFiles = readdirSync(join(root, 'src')).filter((n) => n.endsWith('.mjs')).sort();

// ── 1. KIND_OF_CODE ↔ 规则表 ─────────────────────────────────
const witnessSrc = read('src/witness.mjs');
const kindMap = new Map();
for (const [, code, kind] of witnessSrc.matchAll(/\b(FP\d{3})\s*:\s*'([a-z0-9-]+)'/g)) {
  if (kindMap.has(code)) problems.push(`witness.mjs 的 KIND_OF_CODE 里 ${code} 出现了两次`);
  kindMap.set(code, kind);
}
for (const r of RULES) {
  if (r.witnessKind) {
    if (!kindMap.has(r.code)) problems.push(`规则 ${r.code} 声明 witnessKind=${r.witnessKind}，但 witness.mjs 的 KIND_OF_CODE 里没有它`);
    else if (kindMap.get(r.code) !== r.witnessKind) {
      problems.push(`规则 ${r.code} 的 witnessKind=${r.witnessKind} 与 witness.mjs 的 KIND_OF_CODE（${kindMap.get(r.code)}）不一致`);
    }
  } else if (kindMap.has(r.code)) {
    problems.push(`witness.mjs 的 KIND_OF_CODE 为 ${r.code} 声明了形态 ${kindMap.get(r.code)}，但规则表里它的 witnessKind 是 null`);
  }
}
for (const code of kindMap.keys()) {
  if (!ruleCodes.has(code)) problems.push(`witness.mjs 的 KIND_OF_CODE 引用了未登记的规则码 ${code}`);
}

// ── 2. src/ 里出现的规则码都必须已登记 ───────────────────────
for (const f of srcFiles) {
  for (const code of codesIn(read(`src/${f}`))) {
    if (!ruleCodes.has(code)) problems.push(`src/${f} 引用了未登记的规则码 ${code}`);
  }
}

// ── 3. README 与规则表一致 ──────────────────────────────────
let readme = '';
try {
  readme = read('README.md');
} catch {
  problems.push('读不到 README.md');
}
if (readme) {
  const readmeCodes = codesIn(readme);
  for (const code of ruleCodes) {
    if (!readmeCodes.has(code)) problems.push(`README.md 缺少规则码 ${code}（${RULES_BY_CODE.get(code).title}）`);
  }
  for (const code of readmeCodes) {
    if (!ruleCodes.has(code)) problems.push(`README.md 引用了已删除的规则码 ${code}`);
  }
}

// ── 4. 层级标签完整性 + witnessKind 取值合法 ─────────────────
const rulesSrc = read('src/rules.mjs');
for (const layer of new Set(RULES.map((r) => r.layer))) {
  if (!new RegExp(`${layer}:`).test(rulesSrc)) problems.push(`LAYER_LABELS 缺少层级 ${layer}`);
}
for (const r of RULES) {
  if (r.witnessKind && !WITNESS_KINDS.includes(r.witnessKind)) {
    problems.push(`${r.code} 的 witnessKind=${r.witnessKind} 不在 WITNESS_KINDS 里`);
  }
}

// ── 5. 带形态的规则必须由夹具触发 ───────────────────────────
for (const r of RULES) {
  if (r.witnessKind && r.witness !== 'fixture') {
    problems.push(`${r.code} 声明了 witnessKind=${r.witnessKind}，但 witness=${r.witness}（必须能被夹具矩阵真实触发）`);
  }
}

// ── 6. 依赖分层：ARCHITECTURE.md 的分层表 ↔ src/ 的实际 import 方向 ──
// 表格式：| L2 | proof, witness | L0–L1 |   「允许 import」列只认「（无内部依赖）」或 L 层号 / 区间。
let arch = '';
try {
  arch = read('ARCHITECTURE.md');
} catch {
  problems.push('读不到 ARCHITECTURE.md（依赖分层表无法核对）');
}
if (arch) {
  const layerOf = new Map();
  const allowedOf = new Map();
  for (const [, lv, mods, allowed] of arch.matchAll(/^\|\s*L(\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*$/gm)) {
    const level = Number(lv);
    const set = new Set();
    if (allowed !== '（无内部依赖）') {
      for (const tok of allowed.split(/[,，、]/).map((s) => s.trim()).filter(Boolean)) {
        const m = tok.match(/^L(\d+)(?:\s*[–\-—~]\s*L?(\d+))?$/);
        if (!m) {
          problems.push(`ARCHITECTURE.md 分层表 L${level} 的「允许 import」列无法解析：${tok}`);
          continue;
        }
        const a = Number(m[1]);
        const b = m[2] === undefined ? a : Number(m[2]);
        for (let k = a; k <= b; k += 1) set.add(k);
      }
    }
    for (const mod of mods.split(/[,，、]/).map((s) => s.trim()).filter(Boolean)) {
      if (layerOf.has(mod)) problems.push(`ARCHITECTURE.md 分层表里模块 ${mod} 出现了两次`);
      layerOf.set(mod, level);
      allowedOf.set(mod, set);
    }
  }
  const actual = srcFiles.map((n) => n.slice(0, -4));
  for (const m of actual) {
    if (!layerOf.has(m)) problems.push(`ARCHITECTURE.md 分层表缺少模块 src/${m}.mjs`);
  }
  for (const m of [...layerOf.keys()].sort()) {
    if (!actual.includes(m)) problems.push(`ARCHITECTURE.md 分层表列了不存在的模块 src/${m}.mjs`);
  }
  for (const m of actual) {
    if (!layerOf.has(m)) continue;
    const src = read(`src/${m}.mjs`);
    for (const im of src.matchAll(/from\s+['"]\.\/([a-z0-9-]+)\.mjs['"]/g)) {
      const dep = im[1];
      if (!layerOf.has(dep)) {
        problems.push(`src/${m}.mjs import 了分层表里没有的模块 ${dep}`);
        continue;
      }
      const own = layerOf.get(m);
      const depLevel = layerOf.get(dep);
      if (!allowedOf.get(m).has(depLevel)) {
        problems.push(`src/${m}.mjs（L${own}）import 了 src/${dep}.mjs（L${depLevel}）：依赖只能向下，且须在分层表「允许 import」列内`);
      }
    }
  }
}

// ── 7. 每条 witness='fixture' 的规则码必须被夹具矩阵真实命中 ──
let fixtureCount = 0;
try {
  const fixDir = join(root, 'examples', 'fixtures');
  const files = readdirSync(fixDir).filter((n) => n.endsWith('.json') && !n.startsWith('invalid-')).sort();
  fixtureCount = files.length;
  const hit = new Set();
  for (const f of files) {
    const raw = JSON.parse(readFileSync(join(fixDir, f), 'utf8'));
    const res = auditPolicy(validatePolicy(raw));
    for (const fi of res.findings) hit.add(fi.code);
  }
  for (const r of RULES) {
    if (r.witness === 'fixture' && !hit.has(r.code)) {
      problems.push(`规则 ${r.code} 声明 witness='fixture'，但没有任何一份合法夹具的审计发现命中它`);
    }
  }
  for (const code of hit) {
    if (!ruleCodes.has(code)) problems.push(`夹具审计产生了未登记的规则码 ${code}`);
  }
} catch (e) {
  problems.push(`夹具矩阵核对无法完成：${e?.message ?? e}`);
}

if (problems.length > 0) {
  console.error(`✘ 规则同步检查失败（${problems.length} 项）：`);
  for (const p of problems) console.error(`  · ${p}`);
  process.exitCode = 1;
} else {
  console.log(`✔ 规则同步检查通过：${RULES.length} 条规则码在 rules / witness / audit / README 四处一致；${srcFiles.length} 个模块的依赖分层与 ARCHITECTURE.md 一致；${RULES.filter((r) => r.witness === 'fixture').length} 条需夹具触发的规则码全部被 ${fixtureCount} 份合法夹具命中。`);
}
