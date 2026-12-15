#!/usr/bin/env node
// 门禁④：变异测试 —— 故意把实现改坏，验证测试真的会红（而且红在该红的用例上）。
//
// 每条变异都写清楚：
//   file/find/replace  —— 变异点（铁律 159：find 必须在目标文件里**唯一**，否则会落到别的函数上）
//   why                —— 这条变异模拟的是什么缺陷
//   expect             —— 必须由哪一条用例失败来抓（铁律 129/139：断言必须因果上由该变异直接决定）
//
// 状态：
//   被杀   —— 测试失败且失败集合里含 expect 指定的用例
//   存活   —— 全部用例仍绿（说明断言没覆盖到这条缺陷）
//   指错   —— 测试红了，但 expect 指定的用例没红（变异点或 expect 选错了）
//   无效   —— 变异点在文件里找不到，或出现不止一次
//
// 另外对 scripts/check-rules-sync.mjs 做受控实验（铁律 136）：故意把规则表 / 见证形态 /
// README / 分层表 / 夹具命中改错，确认同步门禁真的会退出非 0，而不是永远打印「通过」。
//
// 用法：
//   node scripts/mutate.mjs            # 全部变异 + 全部对账实验
//   node scripts/mutate.mjs V,E        # 只跑 id 以 V 或 E 开头的
//   node scripts/mutate.mjs --lint     # 只核对每条 find 在目标文件里是否恰好出现 1 次

import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, cpSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const ARG = process.argv[2] ?? null;
const ONLY = ARG && ARG !== '--lint' ? ARG.split(',') : null;
const picked = (id) => !ONLY || ONLY.some((p) => id.startsWith(p));

const T = {
  A_SINGLE: 'auditPolicy：每个单缺陷夹具只命中对应规则码',
  A_MULTI: 'auditPolicy：multi-unsafe 命中 FP104 / FP106 / FP107，结论 unsafe',
  A_OPAQUE: 'auditPolicy：opaque 夹具只出 FP110，结论 unproven',
  A_HINT: 'auditPolicy：提示级发现不改变结论（FP106 / FP108 夹具结论 sound）',
  A_SOUND: 'auditPolicy：严格健全夹具无发现、结论 sound、无见证',
  A_NOFP111: 'auditPolicy：任何合法夹具都不出现两层证据矛盾 FP111',
  A_CROSS: 'crossCheck：证明说 unsound 但无见证 / 见证形态不符 / 证明 sound 却有 breach 见证 三种矛盾',
  A_INJECT: 'auditPolicy：手工注入两层矛盾时确实弃权为 unproven（FP111）',
  A_BOUNDARY: 'auditPolicy：半开区间边界 —— workMs==ttlMs 时 renewal=none 判 FP106 提示、skew==margin 判 FP108 提示，均不出现 FP111',
  A_GRID: 'auditPolicy：穷举策略网格（6 枚举 × 12 组边界数值 = 15552 份）不抛错、不出现两层矛盾 FP111',
  C_VER: 'run：--version 与 --help，无参数退出码 2',
  C_AUDIT: 'run：audit 输出 text 并返回正确退出码（sound=0 / unsafe=1 / unproven=3）',
  C_FMT: 'run：--format json / markdown / md 与 --verbose 组合',
  C_QUIET: 'run：--quiet 只输出结论与退出码两行，退出码仍正确',
  C_RULES: 'run：rules 与 explain 输出规则总表与单条解释，规则码大小写不敏感',
  C_USAGE: 'run：用法错误（未知子命令 / 未知选项 / 非法格式 / 缺参数）抛 UsageError',
  C_LOAD: 'loadPolicy：读不到文件 / 非法 JSON / 非法策略分别抛 UsageError / PolicyError',
  C_BIN: 'bin：非法策略退出码 2 且 stderr 含退出码行',
  E_EFF: 'effectivePolicy：opaque dial 回落为安全默认值，不凭 opaque 造见证',
  E_DEFAULT: 'simulate：严格默认策略下四种场景均不出现陈旧写入被接受',
  E_STALE: 'simulate：stale-after-newer 的时间线与高水位变化（strict）',
  E_NONE: 'simulate：fencingCheck=none 时陈旧写入被接受，nonstrict 放行相等 token',
  E_EXCL: 'simulate：exclusive 在旧租约有效时拒绝新租约，nonexclusive 一律发放',
  E_REVIVE: 'simulate：过期续期 reject 被拒、revive 复活并保留 token',
  E_NORMAL: 'simulate：normal-work 的自动续期次数与 leaseEndedReason',
  E_LATE: 'simulate：late-renewal 在 skewMs >= renewMarginMs 时晚于到期',
  E_TOKEN: 'simulate：tokenMode 决定 token 分配（strictly-increasing / reused / client-chosen）',
  E_BADSC: 'simulate：非法场景（非对象 / 未知 kind / 数值不合法）抛错',
  P_DEFAULT: 'validatePolicy：默认值归一（严格口径 + 30000/10000/5000/0）',
  P_EXPLICIT: 'validatePolicy：显式枚举值原样保留、name 缺省为 unnamed',
  P_BAD: 'validatePolicy：未知字段 / schema 错 / 非对象 / 非法枚举 / 非整数 / 越界 / renewMarginMs 不小于 ttlMs 一律 PolicyError',
  P_OPAQUE: 'opaqueDials：按固定顺序列出 opaque 的 dial',
  P_DIAL: 'getDial / setDial / clonePolicy：读取、改写与深拷贝',
  P_TTL2: 'validatePolicy：ttlMs 最小 2 —— ttlMs=2 时 renewMarginMs=0 合法，ttlMs=1 被拒',
  F_DEFAULT: 'provePolicy：严格默认 8 条义务全部 sound',
  F_SINGLE: 'provePolicy：每个单点偏离夹具只让对应义务 unsound/warning，其余 sound',
  F_OPAQUE: 'provePolicy：opaque dial 生成 OPAQUE 义务并让相关义务 unproven',
  F_CLOSED: 'provePolicy：非 strict 组合的关闭路径（nonstrict+reused 才 unsound；client-chosen 需校验生效）',
  F_HINT: 'provePolicy：提示级偏离不改变 proof.status',
  T_FIRST: 'renderText：结论行第一屏可见，分栏标题与退出码行在最后一行',
  T_HINT: 'renderText：提示分栏明确标注不改变结论，未决分栏列出 opaque dial',
  T_VERBOSE: 'renderText：--verbose 展开见证类型与根因 dial；默认不展开',
  T_MASKED: 'renderText：受遮蔽见证的归因文案与场景/时间线行',
  T_JSON: 'renderJson：字段名契约（schema/verdict/exitCode/proof/witnessCount/findings）',
  T_MD: 'renderMarkdown：含结构证明义务表、发现表与可复现场景',
  T_LABEL: 'eventLabel / traceLine / scenarioLabel：三态事件描述',
  T_RENDER: 'render：format 分发（text / json / markdown / md）',
  R_LIST: '规则表：10 条规则码按顺序登记，8 条带见证形态、2 条提示、2 条元层',
  R_LAYER: '规则表：层级标签、严重度枚举与见证形态表双向一致',
  R_BREACH: 'BREACH_CODES：只含会改变结论且 breach=true 的规则码（6 条，不含提示与元层）',
  R_FINDING: 'finding：返回规则元数据 + subject/message，未登记规则码抛错',
  V_EFFECT: 'effectOfSeverity：critical/error → unsafe，unproven → unproven，warning → null',
  V_VERDICT: 'verdictFromFindings：优先级 unsafe > unproven > sound，warning 不改变结论',
  V_EXIT: 'exitCodeForVerdict：sound=0 / unsafe=1 / unproven=3 / 未知=2',
  V_COMBINE: 'combineProofStatuses：unsound > unproven > sound，warning 不影响证明状态',
  V_LABELS: 'VERDICT_LABELS：三种结论都有中文说明',
  W_DEVIANT: 'isDeviant / resetDial / isolateDial：只改目标 dial，其余保持或复位',
  W_NEC: 'necessityOf：受控路径优先，受遮蔽时返回 masked',
  W_EIGHT: 'collectWitnesses：8 个单缺陷夹具各出一条见证，形态与 KIND_OF_CODE 一致',
  W_SOUND: 'collectWitnesses：严格口径与关闭向量的夹具不出见证',
  W_OPAQUE: 'collectWitnesses：opaque 相关探针跳过，不凭 opaque 造见证',
  W_SCEN: 'collectWitnesses：见证带场景数值、事件时间线与受控归因',
  W_FP108: 'collectWitnesses：FP108 在 renewMarginMs=0 且 skewMs=0 时归因到 lease.renewMarginMs',
  W_DOMAIN: 'resetDial / isolateDial：数值默认值落回合法域（极小租约下不抛场景数值不合法）',
};

const MUTATIONS = [
  // ── src/verdict.mjs ──────────────────────────────────────────
  { id: 'V01', file: 'src/verdict.mjs', find: "if (severity === 'critical' || severity === 'error') return VERDICTS.UNSAFE;", replace: "if (severity === 'critical') return VERDICTS.UNSAFE;", why: 'effectOfSeverity 把 error 档漏掉（error 不再判 unsafe）', expect: T.V_EFFECT },
  { id: 'V02', file: 'src/verdict.mjs', find: "if (severity === 'unproven') return VERDICTS.UNPROVEN;", replace: "if (severity === 'unproven') return VERDICTS.UNSAFE;", why: 'unproven 被折叠成 unsafe（不知道被当成已证实的违规）', expect: T.V_EFFECT },
  { id: 'V03', file: 'src/verdict.mjs', find: '  if (violated) return VERDICTS.UNSAFE;\n  if (unproven) return VERDICTS.UNPROVEN;', replace: '  if (unproven) return VERDICTS.UNPROVEN;\n  if (violated) return VERDICTS.UNSAFE;', why: '结论优先级反了：unproven 压过 unsafe', expect: T.V_VERDICT },
  { id: 'V04', file: 'src/verdict.mjs', find: '  for (const f of findings) {', replace: '  for (const f of findings.slice(0, 1)) {', why: '只读第一条发现（后面那条决定性发现被忽略）', expect: T.V_VERDICT },
  { id: 'V05', file: 'src/verdict.mjs', find: '  if (verdict === VERDICTS.UNPROVEN) return EXIT_CODES.UNPROVEN;', replace: '  if (verdict === VERDICTS.UNPROVEN) return EXIT_CODES.USAGE;', why: 'unproven 的退出码变成 2（与用法错误混在一起）', expect: T.V_EXIT },
  { id: 'V06', file: 'src/verdict.mjs', find: '  return EXIT_CODES.USAGE;', replace: '  return EXIT_CODES.SOUND;', why: '未知结论回落为 0（把不认识的东西当健全）', expect: T.V_EXIT },
  { id: 'V07', file: 'src/verdict.mjs', find: "  if (statuses.includes('unsound')) return 'unsound';", replace: "  if (statuses.includes('unsound')) return 'unproven';", why: '证明状态合成把 unsound 降级成 unproven', expect: T.V_COMBINE },
  { id: 'V08', file: 'src/verdict.mjs', find: "  if (statuses.includes('unproven')) return 'unproven';", replace: "  if (statuses.includes('unproven')) return 'sound';", why: '证明状态合成把 unproven 当成 sound', expect: T.V_COMBINE },
  { id: 'V09', file: 'src/verdict.mjs', find: '  UNPROVEN: 3,', replace: '  UNPROVEN: 4,', why: '退出码表把 unproven 改成 4', expect: T.V_EXIT },
  { id: 'V10', file: 'src/verdict.mjs', find: "  unproven: '存在声明为 opaque 的 dial，或结构证明与见证搜索互相矛盾；不冒充 sound',", replace: "  unproven: '',", why: 'VERDICT_LABELS 缺 unproven 的说明', expect: T.V_LABELS },

  // ── src/rules.mjs ────────────────────────────────────────────
  { id: 'R01', file: 'src/rules.mjs', find: "export const LAYERS = ['resource', 'issuer', 'holder', 'clock', 'meta'];", replace: "export const LAYERS = ['resource', 'issuer', 'holder', 'meta', 'clock'];", why: 'LAYERS 顺序变了（clock / meta 颠倒）', expect: T.R_LAYER },
  { id: 'R02', file: 'src/rules.mjs', find: "export const SEVERITIES = ['critical', 'error', 'warning', 'unproven'];", replace: "export const SEVERITIES = ['critical', 'error', 'warning'];", why: 'SEVERITIES 漏了 unproven', expect: T.R_LAYER },
  { id: 'R03', file: 'src/rules.mjs', find: "export const DECIDING_SEVERITIES = ['critical', 'error', 'unproven'];", replace: "export const DECIDING_SEVERITIES = ['critical', 'error'];", why: 'DECIDING_SEVERITIES 漏了 unproven（会改变结论的档位少了）', expect: T.R_LAYER },
  { id: 'R04', file: 'src/rules.mjs', find: "  meta: '元层 —— 超出模型或两层证据矛盾时弃权',", replace: "  meta: '',", why: 'LAYER_LABELS 的 meta 标签为空', expect: T.R_LAYER },
  { id: 'R05', file: 'src/rules.mjs', find: "  { code: 'FP106', layer: 'holder', severity: 'warning',", replace: "  { code: 'FP106', layer: 'holder', severity: 'critical',", why: '提示级规则 FP106 被登记成 critical（提示会改变结论）', expect: T.R_LIST },
  { id: 'R06', file: 'src/rules.mjs', find: "witness: 'fixture', breach: false, witnessKind: 'lease-too-short' },", replace: "witness: 'mutation', breach: false, witnessKind: 'lease-too-short' },", why: '带见证形态的 FP106 声明成 mutation（夹具矩阵覆盖不到）', expect: T.R_LAYER },
  { id: 'R07', file: 'src/rules.mjs', find: "  RULES.filter((r) => r.breach && (r.severity === 'critical' || r.severity === 'error')).map((r) => r.code),", replace: "  RULES.filter((r) => (r.breach && (r.severity === 'critical' || r.severity === 'error')) || r.severity === 'warning').map((r) => r.code),", why: 'BREACH_CODES 把 warning 级规则（FP106 / FP108）也当成 breach 码', expect: T.R_BREACH },
  { id: 'R08', file: 'src/rules.mjs', find: "  'renew-after-expiry', 'lease-too-short', 'token-not-presented', 'renew-margin-below-skew',", replace: "  'renew-after-expiry', 'lease-too-short-x', 'token-not-presented', 'renew-margin-below-skew',", why: 'WITNESS_KINDS 里的 lease-too-short 拼错（与规则表 witnessKind 不再一致）', expect: T.R_LAYER },
  { id: 'R09', file: 'src/rules.mjs', find: '  if (!rule) throw new Error(`未登记的规则码：${code}`);', replace: '  if (!rule) throw new Error(`未知规则：${code}`);', why: 'finding 对未登记规则码的错误消息丢了规则码', expect: T.R_FINDING },
  { id: 'R10', file: 'src/rules.mjs', find: '    ...(witness ? { witness } : {}),', replace: '    ...(witness ? { witness: null } : {}),', why: 'finding 丢弃 witness 载荷', expect: T.R_FINDING },
  { id: 'R11', file: 'src/rules.mjs', find: "  { code: 'FP101', layer: 'resource', severity: 'critical', title: 'no-fencing-check',", replace: "  { code: 'FP101', layer: 'resource', severity: 'error', title: 'no-fencing-check',", why: 'FP101 的严重度从 critical 改成 error（夹具断言 critical 会红）', expect: T.A_SINGLE },
  { id: 'R12', file: 'src/rules.mjs', find: "  { code: 'FP110', layer: 'meta', severity: 'unproven',", replace: "  { code: 'FP110', layer: 'clock', severity: 'unproven',", why: 'FP110 被登记到 clock 层（元层少一条、时钟层多一条）', expect: T.R_LIST },
  { id: 'R13', file: 'src/rules.mjs', find: 'export const RULE_ORDER = new Map(RULES.map((r, i) => [r.code, i]));', replace: 'export const RULE_ORDER = new Map(RULES.map((r, i) => [r.code, RULES.length - i]));', why: 'RULE_ORDER 变成倒序（发现排序会反过来）', expect: T.R_LIST },
  { id: 'R14', file: 'src/rules.mjs', find: "  { code: 'FP111', layer: 'meta', severity: 'unproven', title: 'proof-witness-contradiction',", replace: "  { code: 'FP112', layer: 'meta', severity: 'unproven', title: 'proof-witness-contradiction',", why: '元层矛盾规则码被改成 FP112（已登记的 FP111 消失）', expect: T.R_LIST },

  // ── src/policy.mjs ───────────────────────────────────────────
  { id: 'P01', file: 'src/policy.mjs', find: "export const SCHEMA = 'fencingproof.policy.v1';", replace: "export const SCHEMA = 'fencingproof.policy.v2';", why: 'schema 版本升到 v2（旧 v1 文档与 schema 校验用例都失效）', expect: T.P_BAD },
  { id: 'P02', file: 'src/policy.mjs', find: "    acquire: ['exclusive', 'nonexclusive', 'opaque'],", replace: "    acquire: ['exclusive', 'opaque'],", why: 'acquire 枚举漏了 nonexclusive', expect: T.P_EXPLICIT },
  { id: 'P03', file: 'src/policy.mjs', find: "    fencingCheck: ['strict', 'nonstrict', 'none', 'opaque'],", replace: "    fencingCheck: ['strict', 'nonstrict', 'none'],", why: 'fencingCheck 枚举漏了 opaque（opaque 策略被拒）', expect: T.P_OPAQUE },
  { id: 'P04', file: 'src/policy.mjs', find: '    ttlMs: { min: 2, max: 86400000, default: 30000 },', replace: '    ttlMs: { min: 2, max: 86400000, default: 3000 },', why: 'ttlMs 默认值改成 3000', expect: T.P_DEFAULT },
  { id: 'P05', file: 'src/policy.mjs', find: '    ttlMs: { min: 2, max: 86400000, default: 30000 },', replace: '    ttlMs: { min: 1, max: 86400000, default: 30000 },', why: 'ttlMs 下界退回 1（ttl=1 时不存在准时续期的场景，FP108 无法归因）', expect: T.P_TTL2 },
  { id: 'P06', file: 'src/policy.mjs', find: '    workMs: { min: 1, max: 86400000, default: 10000 },', replace: '    workMs: { min: 0, max: 86400000, default: 10000 },', why: 'workMs 下界放宽到 0', expect: T.P_BAD },
  { id: 'P07', file: 'src/policy.mjs', find: '    skewMs: { min: 0, max: 86400000, default: 0 },', replace: '    skewMs: { min: -1, max: 86400000, default: 0 },', why: 'skewMs 下界放宽到 -1', expect: T.P_BAD },
  { id: 'P08', file: 'src/policy.mjs', find: "  'service.acquire': 'exclusive',", replace: "  'service.acquire': 'nonexclusive',", why: '默认策略变成 nonexclusive（不再互斥）', expect: T.P_DEFAULT },
  { id: 'P09', file: 'src/policy.mjs', find: "  'holder.renewal': 'before-expiry',", replace: "  'holder.renewal': 'none',", why: '默认续期策略变成 none（默认策略不再自动续期）', expect: T.P_DEFAULT },
  { id: 'P10', file: 'src/policy.mjs', find: '    if (!TOP_KEYS.includes(k)) throw new PolicyError(`策略里不认识的字段：${k}`);', replace: "    if (!TOP_KEYS.includes(k) && k !== 'lock') throw new PolicyError(`策略里不认识的字段：${k}`);", why: '顶层未知字段 lock 被静默接受（未知字段守卫失效）', expect: T.P_BAD },
  { id: 'P11', file: 'src/policy.mjs', find: '  if (raw.schema !== SCHEMA) {', replace: "  if (raw.schema === '__never__') {", why: 'schema 校验形同虚设（缺失 schema 也放行）', expect: T.P_BAD },
  { id: 'P12', file: 'src/policy.mjs', find: '  if (out.lease.renewMarginMs >= out.lease.ttlMs) {', replace: '  if (out.lease.renewMarginMs > out.lease.ttlMs) {', why: '跨字段约束 >= 改成 >（renewMarginMs==ttlMs 被放行，边界）', expect: T.P_BAD },
  { id: 'P13', file: 'src/policy.mjs', find: "  const name = raw.name === undefined ? 'unnamed' : raw.name;", replace: "  const name = raw.name === undefined ? 'unnamed-x' : raw.name;", why: '缺省 name 变成 unnamed-x', expect: T.P_DEFAULT },
  { id: 'P14', file: 'src/policy.mjs', find: '  for (const spec of DIAL_SPECS) {\n    if (spec.type !== \'enum\') continue;\n    if (policy[spec.section]?.[spec.key] === \'opaque\') out.push(spec.name);', replace: '  for (const spec of [...DIAL_SPECS].reverse()) {\n    if (spec.type !== \'enum\') continue;\n    if (policy[spec.section]?.[spec.key] === \'opaque\') out.push(spec.name);', why: 'opaqueDials 顺序变成倒序（固定顺序契约破坏）', expect: T.P_OPAQUE },
  { id: 'P15', file: 'src/policy.mjs', find: '  return policy?.[section]?.[key];', replace: '  return policy?.[section]?.[key] ?? null;', why: 'getDial 对不存在的 dial 返回 null 而不是 undefined', expect: T.P_DIAL },
  { id: 'P16', file: 'src/policy.mjs', find: '  if (!SECTIONS.includes(section) || !DIAL_NAMES.includes(name)) throw new Error(`未知 dial：${name}`);', replace: '  if (!SECTIONS.includes(section) || !DIAL_NAMES.includes(name)) return policy;', why: 'setDial 对未知 dial 静默返回原策略（不抛错）', expect: T.P_DIAL },
  { id: 'P17', file: 'src/policy.mjs', find: '    lease: { ...policy.lease },', replace: '    lease: policy.lease,', why: 'clonePolicy 没深拷贝 lease（改副本会污染原策略）', expect: T.P_DIAL },
  { id: 'P18', file: 'src/policy.mjs', find: "  if (typeof value !== 'number' || !Number.isInteger(value)) {", replace: "  if (typeof value !== 'number') {", why: 'pickInt 不检查整数（1.5 被放行到范围检查）', expect: T.P_BAD },
  { id: 'P19', file: 'src/policy.mjs', find: "      if (!allowed.includes(k)) throw new PolicyError(`${section} 里不认识的字段：${k}`);", replace: "      if (!allowed.includes(k) && k !== 'fencing') throw new PolicyError(`${section} 里不认识的字段：${k}`);", why: 'section 内未知字段 fencing 被静默接受', expect: T.P_BAD },
  { id: 'P20', file: 'src/policy.mjs', find: "  if (!isPlainObject(raw)) throw new PolicyError('策略必须是 JSON 对象');", replace: "  if (!isPlainObject(raw)) throw new PolicyError('策略必须是一个 JSON 对象');", why: '非对象策略的错误消息变了（测试锚定原文）', expect: T.P_BAD },

  // ── src/engine.mjs ───────────────────────────────────────────
  { id: 'E01', file: 'src/engine.mjs', find: "      if (v === undefined || v === 'opaque') v = DEFAULTS[spec.name];", replace: "      if (v === undefined) v = DEFAULTS[spec.name];", why: 'effectivePolicy 不把 opaque 回落为安全默认值', expect: T.E_EFF },
  { id: 'E02', file: 'src/engine.mjs', find: '    state.nextToken += 1;\n    return state.nextToken;', replace: '    state.nextToken += 2;\n    return state.nextToken;', why: '严格递增 token 步长变成 2', expect: T.E_TOKEN },
  { id: 'E03', file: 'src/engine.mjs', find: "  if (mode === 'reused') return 1;", replace: "  if (mode === 'reused') return 2;", why: 'reused 模式返回 2（首个租约的 token 不再是 1）', expect: T.E_TOKEN },
  { id: 'E04', file: 'src/engine.mjs', find: "  return holder === 'A' ? 1000 : 500;", replace: "  return holder === 'A' ? 500 : 1000;", why: 'client-chosen 模式下新旧持有者 token 大小反转', expect: T.E_TOKEN },
  { id: 'E05', file: 'src/engine.mjs', find: "  if (eff.service.acquire === 'exclusive' && anyLeaseActive(state, at)) {", replace: "  if (eff.service.acquire === 'exclusive' && false) {", why: 'exclusive 不再拒绝旧租约有效时的新租约', expect: T.E_EXCL },
  { id: 'E06', file: 'src/engine.mjs', find: "    const ev = { at, type: 'grant', holder, granted: false, reason: 'lease-active' };", replace: "    const ev = { at, type: 'grant', holder, granted: false, reason: 'busy' };", why: '拒绝原因写成 busy 而不是 lease-active', expect: T.E_EXCL },
  { id: 'E07', file: 'src/engine.mjs', find: '  const expiry = at + ttlMs;', replace: '  const expiry = at + ttlMs - 1;', why: '租约到期时刻少 1ms（发放）', expect: T.E_STALE },
  { id: 'E08', file: 'src/engine.mjs', find: '  const expired = !lease || at >= lease.expiry;', replace: '  const expired = !lease || at > lease.expiry;', why: '续期过期判定 >= 改成 >（恰在到期时刻的续期被当成有效，半开区间破坏）', expect: T.W_FP108 },
  { id: 'E09', file: 'src/engine.mjs', find: "    if (eff.service.renewAfterExpiry === 'revive' && lease) {", replace: "    if (eff.service.renewAfterExpiry === 'revive' && false) {", why: 'revive 分支失效（过期续期一律被拒）', expect: T.E_REVIVE },
  { id: 'E10', file: 'src/engine.mjs', find: '        token: lease.token, expiry: lease.expiry, concurrentWithOther: otherLeaseActive(state, holder, at),', replace: '        token: lease.token + 100, expiry: lease.expiry, concurrentWithOther: otherLeaseActive(state, holder, at),', why: '复活时 token 被重新编号（不再是原 token）', expect: T.E_REVIVE },
  { id: 'E11', file: 'src/engine.mjs', find: '  lease.expiry = at + ttlMs;\n  const ev = {', replace: '  lease.expiry = at + ttlMs + 1;\n  const ev = {', why: '续期把到期时间多延 1ms', expect: T.E_NORMAL },
  { id: 'E12', file: 'src/engine.mjs', find: '  const leaseActive = !!lease && at < lease.expiry;', replace: '  const leaseActive = !!lease && at <= lease.expiry;', why: '写入侧租约有效判定 < 改成 <=（恰在到期时刻的写入被当成租约有效）', expect: T.A_BOUNDARY },
  { id: 'E13', file: 'src/engine.mjs', find: "    accepted = true;\n    decision = 'accepted-equal';", replace: "    accepted = false;\n    decision = 'accepted-equal';", why: 'nonstrict 不再放行相等 token', expect: T.E_NONE },
  { id: 'E14', file: 'src/engine.mjs', find: "      accepted = true;\n      decision = 'accepted-higher';\n      state.highWater = token;\n    } else if (token === highWaterBefore) {\n      decision = 'rejected-equal';", replace: "      accepted = true;\n      decision = 'accepted-higher';\n    } else if (token === highWaterBefore) {\n      decision = 'rejected-equal';", why: 'strict 校验通过后不更新高水位', expect: T.E_STALE },
  { id: 'E15', file: 'src/engine.mjs', find: "  } else if (token > highWaterBefore) {\n    accepted = true;\n    decision = 'accepted-higher';\n    state.highWater = token;", replace: "  } else if (token > highWaterBefore) {\n    accepted = true;\n    decision = 'accepted-higher';\n    state.highWater = token + 1;", why: 'nonstrict 高水位被多记 1', expect: T.E_NONE },
  { id: 'E16', file: 'src/engine.mjs', find: "  } else if (fencingCheck === 'none') {\n    accepted = true;\n    decision = 'accepted-no-check';", replace: "  } else if (fencingCheck === 'none') {\n    accepted = false;\n    decision = 'accepted-no-check';", why: 'fencingCheck=none 不再接受写入', expect: T.E_NONE },
  { id: 'E17', file: 'src/engine.mjs', find: '  const resumeAt = ttlMs + 3;', replace: '  const resumeAt = ttlMs + 4;', why: 'A 恢复时刻推后 1ms', expect: T.E_STALE },
  { id: 'E18', file: 'src/engine.mjs', find: "  const grantB = grant(eff, state, 'B', ttlMs + 1, ttlMs);", replace: "  const grantB = grant(eff, state, 'B', ttlMs + 2, ttlMs);", why: 'B 获授时刻推后 1ms', expect: T.E_STALE },
  { id: 'E19', file: 'src/engine.mjs', find: "  const bWrite = grantB.granted ? write(eff, state, 'B', ttlMs + 2) : null;", replace: "  const bWrite = grantB.granted ? write(eff, state, 'B', ttlMs + 3) : null;", why: 'B 写入时刻推后 1ms', expect: T.E_STALE },
  { id: 'E20', file: 'src/engine.mjs', find: '  const bAt = ttlMs >= 4 ? 1 : 0;', replace: '  const bAt = ttlMs >= 4 ? 2 : 0;', why: '并发申请发生在 t=2 而不是 t=1', expect: T.E_EXCL },
  { id: 'E21', file: 'src/engine.mjs', find: '  const bGrantedWhileAActive = grantB.granted === true && aActiveAtB === true;', replace: '  const bGrantedWhileAActive = grantB.granted === true && aActiveAtB === false;', why: '并发持锁判定把「A 的租约有效」写反', expect: T.E_EXCL },
  { id: 'E22', file: 'src/engine.mjs', find: '  const step = ttlMs - renewMarginMs;', replace: '  const step = ttlMs - renewMarginMs + 1;', why: '续期步长多 1ms', expect: T.E_NORMAL },
  { id: 'E23', file: 'src/engine.mjs', find: '      if (r1 < workMs) count = Math.floor((workMs - 1 - skewMs) / step);', replace: '      if (r1 < workMs) count = Math.floor((workMs - 1 - skewMs) / step) - 1;', why: '续期次数少算 1 次（长操作最后一次续期丢失）', expect: T.E_NORMAL },
  { id: 'E24', file: 'src/engine.mjs', find: "        for (let k = 1; k <= count; k += 1) renew(eff, state, 'A', k * step + skewMs, ttlMs);", replace: "        for (let k = 1; k < count; k += 1) renew(eff, state, 'A', k * step + skewMs, ttlMs);", why: '续期循环少跑一次（k < count）', expect: T.E_NORMAL },
  { id: 'E25', file: 'src/engine.mjs', find: "      const r = renew(eff, state, 'A', r1, ttlMs);", replace: "      const r = renew(eff, state, 'A', r1 - 5000, ttlMs);", why: '晚到续期的触发时刻提前 5000ms（变成了准时续期）', expect: T.E_NORMAL },
  { id: 'E26', file: 'src/engine.mjs', find: "    renewalSummary = { mode: 'none', step, firstAt: null, count: 0, onTime: null, late: false, acceptedAfterExpiry: false };", replace: "    renewalSummary = { mode: 'before-expiry', step, firstAt: null, count: 0, onTime: null, late: false, acceptedAfterExpiry: false };", why: 'renewal=none 的摘要 mode 写成 before-expiry', expect: T.E_NORMAL },
  { id: 'E27', file: 'src/engine.mjs', find: "  else if (eff.holder.renewal === 'none') leaseEndedReason = 'expired-no-renewal';", replace: "  else if (eff.holder.renewal === 'none') leaseEndedReason = 'renewal-late';", why: '不续期导致的租约失效被归成 renewal-late', expect: T.E_NORMAL },
  { id: 'E28', file: 'src/engine.mjs', find: '  const needsRenewal = workMs >= ttlMs;', replace: '  const needsRenewal = workMs > ttlMs;', why: 'late-renewal 的 needsRenewal 用 >（workMs==ttlMs 时写入恰在到期时刻却说不需续期）', expect: T.A_BOUNDARY },
  { id: 'E29', file: 'src/engine.mjs', find: '  const at = ttlMs - renewMarginMs + skewMs;', replace: '  const at = ttlMs - renewMarginMs - skewMs;', why: '时钟偏差方向写反（提前而不是晚到）', expect: T.E_LATE },
  { id: 'E30', file: 'src/engine.mjs', find: "  const autoRenew = eff.holder.renewal === 'before-expiry';", replace: "  const autoRenew = eff.holder.renewal !== 'before-expiry';", why: 'autoRenew 判定写反', expect: T.E_LATE },
  { id: 'E31', file: 'src/engine.mjs', find: '  if (sc.ttlMs <= 0 || sc.workMs <= 0 || sc.renewMarginMs < 0 || sc.renewMarginMs >= sc.ttlMs || sc.skewMs < 0) {', replace: '  if (sc.ttlMs <= 0 || sc.workMs <= 0 || sc.renewMarginMs < 0 || sc.renewMarginMs >= sc.ttlMs || sc.skewMs < -1) {', why: '负的 skewMs 不再被拒', expect: T.E_BADSC },
  { id: 'E32', file: 'src/engine.mjs', find: '  if (!SCENARIO_KINDS.includes(sc.kind)) throw new Error(`未知场景类型：${sc.kind}`);', replace: '  if (!SCENARIO_KINDS.includes(sc.kind)) throw new Error(`未知场景：${sc.kind}`);', why: '未知场景类型的错误消息丢了「类型」', expect: T.E_BADSC },
  { id: 'E33', file: 'src/engine.mjs', find: "  if (scenario === null || typeof scenario !== 'object' || Array.isArray(scenario)) {", replace: "  if (scenario === null || typeof scenario !== 'object') {", why: '数组不再被当作非法场景', expect: T.E_BADSC },
  { id: 'E34', file: 'src/engine.mjs', find: "  if (sc.kind === 'stale-after-newer') return simulateStale(eff, sc);", replace: "  if (sc.kind === 'stale-after-newer') return simulateConcurrent(eff, sc);", why: 'stale-after-newer 被路由到并发场景', expect: T.E_STALE },
  { id: 'E35', file: 'src/engine.mjs', find: "  if (sc.kind === 'normal-work') return simulateNormalWork(eff, sc);", replace: "  if (sc.kind === 'normal-work') return simulateLateRenewal(eff, sc);", why: 'normal-work 被路由到晚到续期场景', expect: T.E_NORMAL },
  { id: 'E36', file: 'src/engine.mjs', find: '  const eff = effectivePolicy(policy);', replace: '  const eff = effectivePolicy({});', why: '求值器忽略传入策略（一律按默认策略求值）', expect: T.E_NONE },

  // ── src/proof.mjs ────────────────────────────────────────────
  { id: 'F01', file: 'src/proof.mjs', find: "    add(`OPAQUE-${name}`, `${name} 的行为已声明`, 'unproven', `${name} 标为 opaque：该处行为未声明，无法证明`);", replace: '    void name;', why: 'opaque dial 不再生成 OPAQUE 义务', expect: T.F_OPAQUE },
  { id: 'F02', file: 'src/proof.mjs', find: "    add(id, claim, 'unproven', `${list.join('、')} 标为 opaque：该义务无法证明`);\n    return true;", replace: "    add(id, claim, 'unproven', `${list.join('、')} 标为 opaque：该义务无法证明`);\n    return false;", why: 'blocked 义务加了却返回 false（继续往下再 add 一条同 id 义务）', expect: T.F_OPAQUE },
  { id: 'F03', file: 'src/proof.mjs', find: "      add('P-FENCING', C101, 'unsound', 'resource.fencingCheck=none：资源侧不校验 fencing token，陈旧持有者的写入会被接受');", replace: "      add('P-FENCING', C101, 'sound', 'resource.fencingCheck=none：资源侧不校验 fencing token，陈旧持有者的写入会被接受');", why: 'P-FENCING 对 fencingCheck=none 判 sound（证明漏报）', expect: T.F_SINGLE },
  { id: 'F04', file: 'src/proof.mjs', find: "      add('P-FENCING', C101, 'sound', '写入不携带 token（holder.tokenPresentation=acquire-only）：资源侧校验无从生效，该缺陷由 P-TOKEN-PRESENT 单独说明');", replace: "      add('P-FENCING', C101, 'unsound', '写入不携带 token（holder.tokenPresentation=acquire-only）：资源侧校验无从生效，该缺陷由 P-TOKEN-PRESENT 单独说明');", why: 'acquire-only 时 P-FENCING 也判 unsound（同一缺陷被两条义务重复报）', expect: T.F_SINGLE },
  { id: 'F05', file: 'src/proof.mjs', find: "    } else if (R.fencingCheck === 'nonstrict' && S.tokenMode === 'reused') {", replace: "    } else if (R.fencingCheck === 'strict' && S.tokenMode === 'reused') {", why: 'P-TOKEN-UNIQUE 把 nonstrict 写成 strict（reused+strict 被误判 unsound、reused+nonstrict 漏报）', expect: T.F_CLOSED },
  { id: 'F06', file: 'src/proof.mjs', find: "      add('P-TOKEN-UNIQUE', C102, 'sound', 'resource.fencingCheck=strict：相等 token 被拒绝，即使 token 被复用也无法写入');", replace: "      add('P-TOKEN-UNIQUE', C102, 'unsound', 'resource.fencingCheck=strict：相等 token 被拒绝，即使 token 被复用也无法写入');", why: 'strict 下复用 token 也被判 unsound', expect: T.F_CLOSED },
  { id: 'F07', file: 'src/proof.mjs', find: "      add('P-TOKEN-ORDER', C103, 'unsound', 'service.tokenMode=client-chosen：陈旧持有者 A 的 token（1000）大于新持有者 B（500），资源侧仍接受了 A 的陈旧写入');", replace: "      add('P-TOKEN-ORDER', C103, 'sound', 'service.tokenMode=client-chosen：陈旧持有者 A 的 token（1000）大于新持有者 B（500），资源侧仍接受了 A 的陈旧写入');", why: 'client-chosen 的越序写入被判 sound', expect: T.F_SINGLE },
  { id: 'F08', file: 'src/proof.mjs', find: "    } else if (S.renewAfterExpiry === 'revive') {", replace: "    } else if (S.renewAfterExpiry === 'never') {", why: 'P-TOKEN-ORDER 不再让位给 revive（revive 下 token 越序被重复报）', expect: T.F_CLOSED },
  { id: 'F09', file: 'src/proof.mjs', find: "      add('P-EXCLUSIVE', C104, 'unsound', 'service.acquire=nonexclusive：锁服务在 A 的租约仍然有效时向 B 发放了新租约，两个持有者同时持锁');", replace: "      add('P-EXCLUSIVE', C104, 'sound', 'service.acquire=nonexclusive：锁服务在 A 的租约仍然有效时向 B 发放了新租约，两个持有者同时持锁');", why: 'P-EXCLUSIVE 对 nonexclusive 判 sound', expect: T.F_SINGLE },
  { id: 'F10', file: 'src/proof.mjs', find: "      add('P-RENEW-AFTER-EXPIRY', C105, 'unsound', 'service.renewAfterExpiry=revive：过期租约被续期复活（保留原 token、延长到期时间），与新持有者的租约并存');", replace: "      add('P-RENEW-AFTER-EXPIRY', C105, 'sound', 'service.renewAfterExpiry=revive：过期租约被续期复活（保留原 token、延长到期时间），与新持有者的租约并存');", why: 'P-RENEW-AFTER-EXPIRY 对 revive 判 sound', expect: T.F_SINGLE },
  { id: 'F11', file: 'src/proof.mjs', find: "    if (H.renewal === 'before-expiry') {\n      add('P-LEASE-COVER', C106, 'sound', 'holder.renewal=before-expiry：操作期间会自动续期');\n    } else if (L.workMs < L.ttlMs) {", replace: "    if (H.renewal === 'before-expiry') {\n      add('P-LEASE-COVER', C106, 'sound', 'holder.renewal=before-expiry：操作期间会自动续期');\n    } else if (L.workMs <= L.ttlMs) {", why: 'P-LEASE-COVER 边界 < 改成 <=（workMs==ttlMs 时证明说 sound，见证却说租约已到期）', expect: T.A_BOUNDARY },
  { id: 'F12', file: 'src/proof.mjs', find: "      add('P-LEASE-COVER', C106, 'warning', `holder.renewal=none 且 lease.workMs=", replace: "      add('P-LEASE-COVER', C106, 'sound', `holder.renewal=none 且 lease.workMs=", why: 'P-LEASE-COVER 的提示级偏离被降成 sound', expect: T.F_SINGLE },
  { id: 'F13', file: 'src/proof.mjs', find: "      add('P-TOKEN-PRESENT', C107, 'unsound', 'holder.tokenPresentation=acquire-only：写入不携带 token，资源侧无法按 token 拒绝陈旧持有者，陈旧写入被接受');", replace: "      add('P-TOKEN-PRESENT', C107, 'sound', 'holder.tokenPresentation=acquire-only：写入不携带 token，资源侧无法按 token 拒绝陈旧持有者，陈旧写入被接受');", why: 'P-TOKEN-PRESENT 对 acquire-only 判 sound', expect: T.F_SINGLE },
  { id: 'F14', file: 'src/proof.mjs', find: "    } else if (L.workMs < L.ttlMs) {\n      add('P-CLOCK-MARGIN', C108, 'sound',", replace: "    } else if (L.workMs <= L.ttlMs) {\n      add('P-CLOCK-MARGIN', C108, 'sound',", why: 'P-CLOCK-MARGIN 边界 < 改成 <=（workMs==ttlMs 时证明说不需要续期）', expect: T.A_BOUNDARY },
  { id: 'F15', file: 'src/proof.mjs', find: "      add('P-CLOCK-MARGIN', C108, 'warning', `clock.skewMs=${C.skewMs} >= lease.renewMarginMs=${L.renewMarginMs}：", replace: "      add('P-CLOCK-MARGIN', C108, 'unsound', `clock.skewMs=${C.skewMs} >= lease.renewMarginMs=${L.renewMarginMs}：", why: 'P-CLOCK-MARGIN 的提示级偏离被升级成 unsound（提示会改变结论）', expect: T.F_SINGLE },
  { id: 'F16', file: 'src/proof.mjs', find: '    } else if (C.skewMs < L.renewMarginMs) {', replace: '    } else if (C.skewMs <= L.renewMarginMs) {', why: 'P-CLOCK-MARGIN 边界 < 改成 <=（skew==margin 时续期恰在到期时刻，证明却说 sound）', expect: T.A_BOUNDARY },
  { id: 'F17', file: 'src/proof.mjs', find: "    if (S.tokenMode !== 'client-chosen') {", replace: "    if (S.tokenMode === 'strictly-increasing') {", why: 'P-TOKEN-ORDER 把 reused 也当成越序', expect: T.F_CLOSED },
  { id: 'F18', file: 'src/proof.mjs', find: '  const opaque = opaqueDials(policy);', replace: '  const opaque = [];', why: '结构证明不报告 opaque dial', expect: T.F_OPAQUE },
  { id: 'F19', file: 'src/proof.mjs', find: "    } else if (R.fencingCheck === 'nonstrict') {\n      add('P-FENCING', C101, 'sound', 'resource.fencingCheck=nonstrict：拒绝小于高水位的 token；相等 token 的风险由 P-TOKEN-UNIQUE 说明');", replace: "    } else if (R.fencingCheck === 'nonstrict') {\n      add('P-FENCING', C101, 'unsound', 'resource.fencingCheck=nonstrict：拒绝小于高水位的 token；相等 token 的风险由 P-TOKEN-UNIQUE 说明');", why: 'nonstrict 本身被 P-FENCING 判 unsound（token 严格递增时其实安全）', expect: T.F_CLOSED },
  { id: 'F20', file: 'src/proof.mjs', find: "    } else if (H.tokenPresentation === 'acquire-only') {\n      add('P-TOKEN-ORDER', C103, 'sound', '写入不携带 token（见 P-TOKEN-PRESENT）：token 大小顺序无从被资源侧看到');", replace: "    } else if (H.tokenPresentation === 'acquire-only') {\n      add('P-TOKEN-ORDER', C103, 'unsound', '写入不携带 token（见 P-TOKEN-PRESENT）：token 大小顺序无从被资源侧看到');", why: 'acquire-only 下 P-TOKEN-ORDER 也报 unsound（应由 P-TOKEN-PRESENT 单独说明）', expect: T.F_CLOSED },
  { id: 'F21', file: 'src/proof.mjs', find: "  return {\n    status: combineProofStatuses(obligations.map((o) => o.status)),", replace: "  return {\n    status: 'sound',", why: '结构证明总状态恒为 sound（不合成各义务状态）', expect: T.F_SINGLE },

  // ── src/witness.mjs ──────────────────────────────────────────
  { id: 'W01', file: 'src/witness.mjs', find: "  FP101: 'no-fencing-check',", replace: "  FP101: 'no-fencing-check-x',", why: 'KIND_OF_CODE 的 FP101 形态与规则表不一致', expect: T.W_EIGHT },
  { id: 'W02', file: 'src/witness.mjs', find: "  return v !== undefined && v !== 'opaque' && v !== DEFAULTS[name];", replace: "  return v !== undefined && v !== DEFAULTS[name];", why: 'isDeviant 把 opaque 也当成偏离（会拿 opaque 做归因）', expect: T.W_DEVIANT },
  { id: 'W03', file: 'src/witness.mjs', find: 'export function resetDial(policy, name) {\n  if (!DIAL_NAMES.includes(name)) throw new Error(`未知 dial：${name}`);', replace: 'export function resetDial(policy, name) {\n  if (!DIAL_NAMES.includes(name)) return policy;', why: 'resetDial 对未知 dial 静默返回原策略', expect: T.W_DEVIANT },
  { id: 'W04', file: 'src/witness.mjs', find: 'export function isolateDial(policy, name) {\n  if (!DIAL_NAMES.includes(name)) throw new Error(`未知 dial：${name}`);', replace: 'export function isolateDial(policy, name) {\n  if (!DIAL_NAMES.includes(name)) return policy;', why: 'isolateDial 对未知 dial 静默返回原策略', expect: T.W_DEVIANT },
  { id: 'W05', file: 'src/witness.mjs', find: "  if (name === 'lease.renewMarginMs' && v >= policy.lease.ttlMs) v = policy.lease.ttlMs - 1;", replace: "  if (name === 'lease.renewMarginMs' && v >= policy.lease.ttlMs) v = policy.lease.ttlMs;", why: '复位 renewMarginMs 时夹到 ttlMs 本身（违反 renewMarginMs < ttlMs）', expect: T.W_DOMAIN },
  { id: 'W06', file: 'src/witness.mjs', find: "  if (name === 'lease.ttlMs' && v <= policy.lease.renewMarginMs) v = policy.lease.renewMarginMs + 1;", replace: "  if (name === 'lease.ttlMs' && v <= policy.lease.renewMarginMs) v = policy.lease.renewMarginMs;", why: '复位 ttlMs 时夹到 renewMarginMs 本身（违反 renewMarginMs < ttlMs）', expect: T.W_DOMAIN },
  { id: 'W07', file: 'src/witness.mjs', find: '    if (d === name || SCENARIO_DIALS.has(d)) continue;', replace: '    if (d === name) continue;', why: 'isolateDial 把场景参数（ttlMs / workMs）也复位了', expect: T.W_DEVIANT },
  { id: 'W08', file: 'src/witness.mjs', find: '  if (!holds(policy)) return null;', replace: "  if (!holds(policy)) return { root: candidates[0], necessity: 'controlled' };", why: '谓词不成立时也硬造一条归因', expect: T.W_NEC },
  { id: 'W09', file: 'src/witness.mjs', find: "    if (!holds(resetDial(policy, name))) return { root: name, necessity: 'controlled' };", replace: "    if (!holds(resetDial(policy, name))) return { root: name, necessity: 'masked' };", why: '受控路径被标成 masked', expect: T.W_NEC },
  { id: 'W10', file: 'src/witness.mjs', find: "      return { root: name, necessity: 'masked' };", replace: "      return { root: name, necessity: 'controlled' };", why: '受遮蔽路径被标成 controlled', expect: T.W_NEC },
  { id: 'W11', file: 'src/witness.mjs', find: '    if (isDeviant(iso, name) && holds(iso) && !holds(resetDial(iso, name))) {', replace: '    if (isDeviant(iso, name) && holds(iso) && holds(resetDial(iso, name))) {', why: 'masked 的受控条件写反（复位后仍成立才算 masked）', expect: T.W_NEC },
  { id: 'W12', file: 'src/witness.mjs', find: '    skewMs: policy.clock.skewMs,', replace: '    skewMs: 0,', why: '场景的 skewMs 恒为 0（时钟偏差没进场景）', expect: T.W_EIGHT },
  { id: 'W13', file: 'src/witness.mjs', find: '    renewMarginMs: policy.lease.renewMarginMs,', replace: '    renewMarginMs: 5000,', why: '场景的 renewMarginMs 恒为 5000（提前量没进场景）', expect: T.W_FP108 },
  { id: 'W14', file: 'src/witness.mjs', find: "      (res) => res.lateWrite.accepted === true && res.lateWrite.tokenPresented === true && res.lateWrite.fencingCheck === 'none',", replace: '      (res) => res.lateWrite.accepted === true && res.lateWrite.tokenPresented === true,', why: 'FP101 探针不再要求 fencingCheck=none（nonstrict 的 FP102 夹具也会命中 FP101）', expect: T.W_EIGHT },
  { id: 'W15', file: 'src/witness.mjs', find: "        && res.lateWrite.fencingCheck === 'nonstrict' && res.lateWrite.decision === 'accepted-equal',", replace: "        && res.lateWrite.fencingCheck === 'nonstrict' && res.lateWrite.decision === 'accepted-higher',", why: 'FP102 探针要求 accepted-higher 而不是 accepted-equal（复现不出）', expect: T.W_EIGHT },
  { id: 'W16', file: 'src/witness.mjs', find: "        && res.lateWrite.fencingCheck !== 'none' && res.lateWrite.decision === 'accepted-higher'", replace: "        && res.lateWrite.fencingCheck !== 'none' && res.lateWrite.decision === 'accepted-equal'", why: 'FP103 探针要求 accepted-equal 而不是 accepted-higher（复现不出）', expect: T.W_EIGHT },
  { id: 'W17', file: 'src/witness.mjs', find: '      (res) => res.bGrantedWhileAActive === true,', replace: '      (res) => res.bGrantedWhileAActive === false,', why: 'FP104 探针条件写反', expect: T.W_EIGHT },
  { id: 'W18', file: 'src/witness.mjs', find: '      (res) => res.renewal.acceptedAfterExpiry === true,', replace: '      (res) => res.renewal.acceptedAfterExpiry === false,', why: 'FP105 探针条件写反', expect: T.W_EIGHT },
  { id: 'W19', file: 'src/witness.mjs', find: "      (res) => res.leaseEndedReason === 'expired-no-renewal',", replace: "      (res) => res.leaseEndedReason === 'renewal-late',", why: 'FP106 探针认错了租约失效原因', expect: T.W_EIGHT },
  { id: 'W20', file: 'src/witness.mjs', find: '      (res) => res.lateWrite.accepted === true && res.lateWrite.tokenPresented === false,', replace: '      (res) => res.lateWrite.accepted === true && res.lateWrite.tokenPresented === true,', why: 'FP107 探针要求携带了 token 才算（与未携带的事实相反）', expect: T.W_EIGHT },
  { id: 'W21', file: 'src/witness.mjs', find: '      (res) => res.autoRenew === true && res.needsRenewal === true && res.renewal.expiredAtRenew === true,', replace: '      (res) => res.autoRenew === true && res.renewal.expiredAtRenew === true,', why: 'FP108 探针不要求 needsRenewal（workMs < ttlMs 不需要续期的策略也被造出 FP108 见证）', expect: T.W_SOUND },
  { id: 'W22', file: 'src/witness.mjs', find: "      ['clock.skewMs', 'lease.renewMarginMs', 'holder.renewal'],", replace: "      ['clock.skewMs', 'holder.renewal'],", why: 'FP108 候选根因漏了 lease.renewMarginMs（margin=0 时归因不到）', expect: T.W_FP108 },
  { id: 'W23', file: 'src/witness.mjs', find: "    if (probe.relevant.some(([s, d]) => policy[s][d] === 'opaque')) continue;", replace: "    if (!probe.relevant.some(([s, d]) => policy[s][d] === 'opaque')) continue;", why: 'opaque 跳过条件写反（不相关的探针全被跳过）', expect: T.W_EIGHT },
  { id: 'W24', file: 'src/witness.mjs', find: '    if (!holds(policy)) continue;', replace: '    if (holds(policy)) continue;', why: 'holds 判定写反（成立的探针被跳过、不成立的被留下）', expect: T.W_EIGHT },
  { id: 'W25', file: 'src/witness.mjs', find: "    const evalPolicy = nec.necessity === 'masked' ? isolateDial(policy, nec.root) : policy;", replace: '    const evalPolicy = policy;', why: 'masked 见证不用隔离后的策略求值（场景与归因对不上）', expect: T.W_FP108 },
  { id: 'W26', file: 'src/witness.mjs', find: '        kind: KIND_OF_CODE[probe.code],', replace: '        kind: probe.code,', why: '见证形态写成规则码而不是 KIND_OF_CODE 的形态名', expect: T.W_EIGHT },
  { id: 'W27', file: 'src/witness.mjs', find: '        rootDial: nec.root,', replace: '        rootDial: probe.code,', why: '根因 dial 写成规则码', expect: T.W_EIGHT },
  { id: 'W28', file: 'src/witness.mjs', find: '        necessity: nec.necessity,', replace: "        necessity: 'controlled',", why: '归因必要性一律写成 controlled（masked 丢失）', expect: T.W_FP108 },
  { id: 'W29', file: 'src/witness.mjs', find: "    if (!isDeviant(policy, name)) continue;\n    if (!holds(resetDial(policy, name))) return { root: name, necessity: 'controlled' };", replace: "    if (isDeviant(policy, name)) continue;\n    if (!holds(resetDial(policy, name))) return { root: name, necessity: 'controlled' };", why: '受控路径循环跳过偏离 dial（只看没偏离的 dial，永远找不到根因）', expect: T.W_NEC },

  // ── src/audit.mjs ────────────────────────────────────────────
  { id: 'A01', file: 'src/audit.mjs', find: "  'P-EXCLUSIVE': ['FP104'],", replace: "  'P-EXCLUSIVE': ['FP105'],", why: 'P-EXCLUSIVE 义务映射到 FP105（互斥破坏被报成续期复活）', expect: T.A_SINGLE },
  { id: 'A02', file: 'src/audit.mjs', find: '    byCode.set(w.code, finding(w.code, w.witness.rootDial ?? w.witness.kind, w.message, w.witness));', replace: '    byCode.set(w.code, finding(w.code, w.witness.rootDial ?? w.witness.kind, w.message));', why: '见证合成发现时丢掉 witness 载荷', expect: T.A_SINGLE },
  { id: 'A03', file: 'src/audit.mjs', find: '  const contradiction = crossCheck(proof, witnesses, [...byCode.values()]);', replace: '  const contradiction = crossCheck(proof, [], [...byCode.values()]);', why: '交叉核对拿空见证表去对（正常策略也会报 FP111）', expect: T.A_SINGLE },
  { id: 'A04', file: 'src/audit.mjs', find: "  if (opaque.length > 0) {\n    byCode.set('FP110', finding('FP110', 'policy', `策略声明了模型外行为：${opaque.join('、')}`));\n  }", replace: "  if (opaque.length > 1) {\n    byCode.set('FP110', finding('FP110', 'policy', `策略声明了模型外行为：${opaque.join('、')}`));\n  }", why: '只有一个 opaque dial 时不发 FP110（弃权被漏掉）', expect: T.A_OPAQUE },
  { id: 'A05', file: 'src/audit.mjs', find: '  findings.sort((a, b) => (RULE_ORDER.get(a.code) ?? 999) - (RULE_ORDER.get(b.code) ?? 999));', replace: '  findings.sort((a, b) => (RULE_ORDER.get(b.code) ?? 999) - (RULE_ORDER.get(a.code) ?? 999));', why: '发现排序变成倒序', expect: T.A_MULTI },
  { id: 'A06', file: 'src/audit.mjs', find: '    verdict: verdictFromFindings(findings),', replace: "    verdict: 'sound',", why: '结论不按发现合成（恒为 sound）', expect: T.A_SINGLE },
  { id: 'A07', file: 'src/audit.mjs', find: '    proof: { status: proof.status, obligations: proof.obligations },', replace: "    proof: { status: 'sound', obligations: proof.obligations },", why: '审计结果里的证明总状态被改成 sound', expect: T.A_SINGLE },
  { id: 'A08', file: 'src/audit.mjs', find: "    if ((o.status === 'unsound' || o.status === 'warning') && !allowed.some((c) => witnessCodes.has(c))) {", replace: "    if ((o.status === 'unsound') && !allowed.some((c) => witnessCodes.has(c))) {", why: 'crossCheck ① 不再检查提示级义务（warning 无见证被放过）', expect: T.A_CROSS },
  { id: 'A09', file: 'src/audit.mjs', find: "    if (ws.length === 0) {\n      return `${code} 被判为缺陷（${rule.title}），但见证搜索未构造出任何复现`;\n    }", replace: '    if (ws.length === 0) {\n      continue;\n    }', why: 'crossCheck ② 对「有形态要求但零见证」不再报矛盾', expect: T.A_CROSS },
  { id: 'A10', file: 'src/audit.mjs', find: '    if (!ws.some((w) => w.witness?.kind === rule.witnessKind)) {', replace: '    if (false) {', why: 'crossCheck ② 不再核对见证形态', expect: T.A_CROSS },
  { id: 'A11', file: 'src/audit.mjs', find: "  if (breachCodes.size > 0 && proof.status === 'sound') {", replace: "  if (breachCodes.size > 0 && proof.status === 'unsound') {", why: 'crossCheck ③ 的条件写反（证明 sound 却有 breach 见证时漏报）', expect: T.A_CROSS },
  { id: 'A12', file: 'src/audit.mjs', find: "    if (o.status === 'sound' || o.status === 'unproven') {", replace: "    if (o.status === 'sound') {", why: 'crossCheck ④ 不再把 unproven 义务与见证的矛盾当回事', expect: T.A_CROSS },
  { id: 'A13', file: 'src/audit.mjs', find: "      return `结构证明判定 ${obligation} ${o.status === 'warning' ? '存在提示级偏离' : '不成立'}（应发 ${allowed.join(' / ')} 之一），但见证搜索未能复现任何场景：两层证据矛盾`;", replace: "      return `结构证明判定 ${obligation} ${o.status === 'warning' ? '不成立' : '不成立'}（应发 ${allowed.join(' / ')} 之一），但见证搜索未能复现任何场景：两层证据矛盾`;", why: 'crossCheck ① 对 warning 的说明文字丢了「存在提示级偏离」', expect: T.A_CROSS },

  // ── src/report.mjs ───────────────────────────────────────────
  { id: 'T01', file: 'src/report.mjs', find: "const VERDICT_MARK = { sound: '✔', unsafe: '✘', unproven: '？' };", replace: "const VERDICT_MARK = { sound: '✓', unsafe: '✘', unproven: '？' };", why: 'sound 的结论标记变了（结论行第一屏可见的契约）', expect: T.T_FIRST },
  { id: 'T02', file: 'src/report.mjs', find: "  return { critical: '严重', error: '错误', warning: '提示', unproven: '未决' }[sev] ?? sev;", replace: "  return { critical: '错误', error: '错误', warning: '提示', unproven: '未决' }[sev] ?? sev;", why: 'critical 的严重度标签写成「错误」', expect: T.T_LABEL },
  { id: 'T03', file: 'src/report.mjs', find: "  return LAYER_LABELS[layer]?.split(' ')[0] ?? `${layer}`;", replace: "  return LAYER_LABELS[layer]?.split(' ')[1] ?? `${layer}`;", why: 'layerShort 取了标签的第二段（层级名变成破折号）', expect: T.T_LABEL },
  { id: 'T04', file: 'src/report.mjs', find: '  return `租约 ${s.ttlMs}ms，工作 ${s.workMs}ms，续期提前量 ${s.renewMarginMs}ms，时钟偏差 ${s.skewMs}ms`;', replace: '  return `租约 ${s.ttlMs}ms，操作 ${s.workMs}ms，续期提前量 ${s.renewMarginMs}ms，时钟偏差 ${s.skewMs}ms`;', why: '场景描述里「工作」写成「操作」', expect: T.T_LABEL },
  { id: 'T05', file: 'src/report.mjs', find: '    return `t=${e.at} ${e.holder} 获授租约 token=${e.token}（到期 ${e.expiry}）`;', replace: '    return `t=${e.at} ${e.holder} 获得租约 token=${e.token}（到期 ${e.expiry}）`;', why: '发放事件文案「获授租约」变了', expect: T.T_LABEL },
  { id: 'T06', file: 'src/report.mjs', find: '    if (!e.granted) return `t=${e.at} ${e.holder} 申请租约被拒（${e.reason}）`;', replace: '    if (!e.granted) return `t=${e.at} ${e.holder} 申请租约被拒绝（${e.reason}）`;', why: '发放被拒事件文案变了', expect: T.T_LABEL },
  { id: 'T07', file: 'src/report.mjs', find: '    if (!e.granted) return `t=${e.at} ${e.holder} 续期被拒（${e.reason}）`;', replace: '    if (!e.granted) return `t=${e.at} ${e.holder} 续期被拒绝（${e.reason}）`;', why: '续期被拒事件文案变了', expect: T.T_LABEL },
  { id: 'T08', file: 'src/report.mjs', find: '    if (e.acceptedAfterExpiry) return `t=${e.at} ${e.holder} 续期被接受（租约已过期，复活至 ${e.expiry}，保留 token=${e.token}）`;', replace: '    if (e.acceptedAfterExpiry) return `t=${e.at} ${e.holder} 续期被接受（租约已过期，续至 ${e.expiry}，保留 token=${e.token}）`;', why: '复活事件文案「复活至」变了', expect: T.T_LABEL },
  { id: 'T09', file: 'src/report.mjs', find: '    return `t=${e.at} ${e.holder} 续期成功 token=${e.token}（到期 ${e.expiry}）`;', replace: '    return `t=${e.at} ${e.holder} 续期完成 token=${e.token}（到期 ${e.expiry}）`;', why: '续期成功事件文案变了', expect: T.T_LABEL },
  { id: 'T10', file: 'src/report.mjs', find: "    const tok = e.tokenPresented ? `token=${e.token}` : '未携带 token';", replace: "    const tok = e.tokenPresented ? '未携带 token' : `token=${e.token}`;", why: '写入事件的 token 展示写反（携带与未携带颠倒）', expect: T.T_LABEL },
  { id: 'T11', file: 'src/report.mjs', find: "    const state = e.accepted ? '被接受' : '被拒绝';", replace: "    const state = e.accepted ? '被拒绝' : '被接受';", why: '写入事件接受/拒绝写反', expect: T.T_LABEL },
  { id: 'T12', file: 'src/report.mjs', find: "    return `t=${e.at} ${e.holder} 写入 ${tok} ${state}（${e.decision}；高水位 ${e.highWaterBefore}→${e.highWaterAfter}${e.leaseActive ? '' : '；租约已过期'}）`;", replace: "    return `t=${e.at} ${e.holder} 写入 ${tok} ${state}（${e.decision}；高水位 ${e.highWaterBefore}→${e.highWaterAfter}${e.leaseActive ? '' : '；已过期'}）`;", why: '写入事件丢了「租约」二字（半开区间边界文案）', expect: T.T_LABEL },
  { id: 'T13', file: 'src/report.mjs', find: '  return JSON.stringify(e);', replace: '  return String(e);', why: '未知事件回落文案从 JSON 变成 [object Object]', expect: T.T_LABEL },
  { id: 'T14', file: 'src/report.mjs', find: "  return trace.map(eventLabel).join(' → ');", replace: "  return trace.map(eventLabel).join(' -> ');", why: '时间线分隔符从 → 变成 ->', expect: T.T_LABEL },
  { id: 'T15', file: 'src/report.mjs', find: '    out.push(`      场景：${scenarioLabel(w.scenario)}`);', replace: '    out.push(`      场景: ${scenarioLabel(w.scenario)}`);', why: '场景行的全角冒号变成半角', expect: T.T_MASKED },
  { id: 'T16', file: 'src/report.mjs', find: "      : '只把该 dial 改回默认值，该见证消失（受控）'}`);", replace: "      : '只把该 dial 改回默认值，该见证消失（受控实验）'}`);", why: '受控归因文案变了', expect: T.T_FIRST },
  { id: 'T17', file: 'src/report.mjs', find: "      ? '原策略上被其他 dial 遮蔽；隔离该 dial 后独立复现'", replace: "      ? '原策略上被其他 dial 遮蔽'", why: '遮蔽归因文案丢了「隔离该 dial 后独立复现」', expect: T.T_MASKED },
  { id: 'T18', file: 'src/report.mjs', find: '      out.push(`      见证类型：${w.kind}`);', replace: '      out.push(`      类型：${w.kind}`);', why: 'verbose 的「见证类型」标签变了', expect: T.T_VERBOSE },
  { id: 'T19', file: 'src/report.mjs', find: "      out.push(`      根因 dial：${w.rootDial ?? '（补充证据）'}`);", replace: "      out.push(`      根因：${w.rootDial ?? '（补充证据）'}`);", why: 'verbose 的「根因 dial」标签变了', expect: T.T_VERBOSE },
  { id: 'T20', file: 'src/report.mjs', find: '  L.push(`结论：${mark} ${result.verdict}（结构证明 ${result.proof.status}｜见证 ${result.witnesses.length} 条｜发现 ${result.findings.length} 条）`);', replace: '  L.push(`结论：${mark} ${result.verdict}（结构证明 ${result.proof.status}｜见证 ${result.witnesses.length} 条｜发现 ${result.findings.length} 项）`);', why: '结论行的「发现 N 条」单位被改成「项」', expect: T.T_FIRST },
  { id: 'T21', file: 'src/report.mjs', find: "    L.push('未发现任何会改变结论的发现。');", replace: "    L.push('未发现任何发现。');", why: '无发现时的说明文案变了', expect: T.T_FIRST },
  { id: 'T22', file: 'src/report.mjs', find: "      L.push(`── 会改变结论的发现（${deciding.length}）${'─'.repeat(30)}`);", replace: "      L.push(`── 会改变结论的发现（${deciding.length + 1}）${'─'.repeat(30)}`);", why: '分栏标题里的数量多算 1', expect: T.T_FIRST },
  { id: 'T23', file: 'src/report.mjs', find: "    const deciding = result.findings.filter((f) => f.severity === 'critical' || f.severity === 'error');", replace: "    const deciding = result.findings.filter((f) => f.severity === 'critical' || f.severity === 'error' || f.severity === 'warning');", why: '提示级发现被归进「会改变结论的发现」分栏', expect: T.T_HINT },
  { id: 'T24', file: 'src/report.mjs', find: "      L.push(`── 提示（${hints.length}）· 不改变结论，仅供排查 ${'─'.repeat(16)}`);", replace: "      L.push(`── 提示（${hints.length}）· 仅供排查 ${'─'.repeat(16)}`);", why: '提示分栏不再声明「不改变结论」', expect: T.T_HINT },
  { id: 'T25', file: 'src/report.mjs', find: "      L.push(`── 模型外行为与弃权（${unproven.length}）${'─'.repeat(28)}`);", replace: "      L.push(`── 未决发现（${unproven.length}）${'─'.repeat(28)}`);", why: '未决分栏标题变了（不再说「模型外行为与弃权」）', expect: T.T_HINT },
  { id: 'T26', file: 'src/report.mjs', find: "    L.push(`  声明为 opaque 的 dial：${result.opaqueDials.join('、')}`);", replace: "    L.push(`  opaque dial：${result.opaqueDials.join('、')}`);", why: 'opaque dial 行的标签变了', expect: T.T_HINT },
  { id: 'T27', file: 'src/report.mjs', find: "    L.push('  这些地方的行为无法从策略文本判读；结论为 unproven —— 本工具不把「不知道」当成「没问题」。');", replace: "    L.push('  这些地方的行为无法从策略文本判读；结论为 unproven —— 本工具不把「未知」当成「没问题」。');", why: '弃权说明文案变了（「不知道」被改成「未知」）', expect: T.T_HINT },
  { id: 'T28', file: 'src/report.mjs', find: '  L.push(`退出码：${exit}`);', replace: '  L.push(`退出码 ${exit}`);', why: '退出码行的冒号丢了（屏幕渲染契约）', expect: T.T_FIRST },
  { id: 'T29', file: 'src/report.mjs', find: "    schema: 'fencingproof.report.v1',", replace: "    schema: 'fencingproof.report.v2',", why: 'JSON 报告的 schema 版本变成 v2', expect: T.T_JSON },
  { id: 'T30', file: 'src/report.mjs', find: '    exitCode: exitCodeForVerdict(result.verdict),', replace: '    exitCode: 0,', why: 'JSON 报告的 exitCode 恒为 0', expect: T.T_JSON },
  { id: 'T31', file: 'src/report.mjs', find: '    witnessCount: result.witnesses.length,', replace: '    witnessCount: result.findings.length,', why: 'JSON 报告的 witnessCount 错用了 findings.length', expect: T.T_JSON },
  { id: 'T32', file: 'src/report.mjs', find: '      code: f.code, layer: f.layer, severity: f.severity, title: f.title,', replace: '      code: f.code, severity: f.severity, title: f.title,', why: 'JSON 发现的字段缺了 layer', expect: T.T_JSON },
  { id: 'T33', file: 'src/report.mjs', find: '      ...(f.witness ? { witness: f.witness } : {}),', replace: '      witness: f.witness ?? null,', why: '没有见证的发现也输出 witness: null', expect: T.T_JSON },
  { id: 'T34', file: 'src/report.mjs', find: '  L.push(`# 分布式锁租约 / fencing token 策略审计 — ${result.policy}`);', replace: '  L.push(`# 分布式锁租约 / fencing token 策略审计 - ${result.policy}`);', why: 'Markdown 标题的长破折号变成短横', expect: T.T_MD },
  { id: 'T35', file: 'src/report.mjs', find: '  L.push(`**结论：${result.verdict}**（结构证明 ${result.proof.status}，见证 ${result.witnesses.length} 条，发现 ${result.findings.length} 条）`);', replace: '  L.push(`**结论：${result.verdict}**（结构证明 ${result.proof.status}｜见证 ${result.witnesses.length} 条｜发现 ${result.findings.length} 条）`);', why: 'Markdown 结论行的分隔符变成竖线', expect: T.T_MD },
  { id: 'T36', file: 'src/report.mjs', find: "  L.push('| 义务 | 主张 | 状态 | 说明 |');", replace: "  L.push('| 义务 | 状态 | 主张 | 说明 |');", why: 'Markdown 义务表表头列序变了', expect: T.T_MD },
  { id: 'T37', file: 'src/report.mjs', find: '      L.push(`| \\`${f.code}\\` | ${f.severity} | ${f.layer} | ${f.title} | ${f.message} |`);', replace: '      L.push(`| \\`${f.code}\\` | ${f.layer} | ${f.severity} | ${f.title} | ${f.message} |`);', why: 'Markdown 发现表的严重度与层级列对调', expect: T.T_MD },
  { id: 'T38', file: 'src/report.mjs', find: "    L.push('无。');", replace: "    L.push('无');", why: 'Markdown 无发现时的「无。」少了句号', expect: T.T_MD },
  { id: 'T39', file: 'src/report.mjs', find: '      L.push(`- \\`${w.code}\\` — ${scenarioLabel(w.witness.scenario)}；${w.message}`);', replace: '      L.push(`- \\`${w.code}\\` — ${scenarioLabel(w.witness.scenario)}，${w.message}`);', why: 'Markdown 可复现场景行的分号变成逗号', expect: T.T_MD },
  { id: 'T40', file: 'src/report.mjs', find: '      L.push(`  - 根因 dial：\\`${w.witness.rootDial}\\`（${w.witness.necessity}）`);', replace: '      L.push(`  - 根因 dial：${w.witness.rootDial}（${w.witness.necessity}）`);', why: 'Markdown 根因 dial 丢了反引号', expect: T.T_MD },
  { id: 'T41', file: 'src/report.mjs', find: "  if (format === 'markdown' || format === 'md') return renderMarkdown(result);", replace: "  if (format === 'markdown') return renderMarkdown(result);", why: 'render 不再认 md 别名（落到 text）', expect: T.T_RENDER },
  { id: 'T42', file: 'src/report.mjs', find: "  if (format === 'json') return renderJson(result);", replace: "  if (format === 'json') return renderText(result, options);", why: 'render 对 json 也返回文本', expect: T.T_RENDER },
  { id: 'T43', file: 'src/report.mjs', find: '    if (verbose) {', replace: '    if (false) {', why: 'verbose 展开被关掉', expect: T.T_VERBOSE },
  { id: 'T44', file: 'src/report.mjs', find: "  const exit = exitCodeForVerdict(result.verdict);", replace: "  const exit = exitCodeForVerdict('sound');", why: '文本报告的退出码行恒按 sound 计算', expect: T.T_FIRST },

  // ── src/cli.mjs ──────────────────────────────────────────────
  { id: 'C01', file: 'src/cli.mjs', find: "    if (a === '--help' || a === '-h') out.help = true;", replace: "    if (a === '--help') out.help = true;", why: '-h 短选项不再被识别', expect: T.C_VER },
  { id: 'C02', file: 'src/cli.mjs', find: "    else if (a === '--version') out.version = true;", replace: "    else if (a === '--ver') out.version = true;", why: '--version 被写成 --ver（版本选项失效）', expect: T.C_VER },
  { id: 'C03', file: 'src/cli.mjs', find: "    else if (a === '--quiet' || a === '-q') out.quiet = true;", replace: "    else if (a === '--quiet') out.quiet = true;", why: '-q 短选项不再被识别', expect: T.C_QUIET },
  { id: 'C04', file: 'src/cli.mjs', find: "      if (v === undefined) throw new UsageError('--format 需要一个值（text / json / markdown）');", replace: "      if (v === undefined) v = 'text';", why: '--format 缺值时静默回落到 text 而不是报用法错误', expect: T.C_USAGE },
  { id: 'C05', file: 'src/cli.mjs', find: "      if (!['text', 'json', 'markdown', 'md'].includes(v)) throw new UsageError(`--format 不支持 ${JSON.stringify(v)}`);", replace: "      if (!['text', 'json', 'markdown'].includes(v)) throw new UsageError(`--format 不支持 ${JSON.stringify(v)}`);", why: '--format 白名单漏了 md', expect: T.C_FMT },
  { id: 'C06', file: 'src/cli.mjs', find: '      throw new UsageError(`不认识的选项：${a}`);', replace: '      throw new UsageError(`未知选项：${a}`);', why: '未知选项的错误消息变了', expect: T.C_USAGE },
  { id: 'C07', file: 'src/cli.mjs', find: '  out.command = rest[0] ?? null;', replace: "  out.command = rest[0] ?? '';", why: '无子命令时 command 变成空串（走未知子命令分支抛错）', expect: T.C_VER },
  { id: 'C08', file: 'src/cli.mjs', find: "  if (out.command === 'audit') out.file = rest[1] ?? null;", replace: "  if (out.command === 'audit') out.file = rest[1] ?? 'policy.json';", why: 'audit 缺文件参数时回落成 policy.json（报读不到文件而不是缺参数）', expect: T.C_USAGE },
  { id: 'C09', file: 'src/cli.mjs', find: "  if (out.command === 'explain') out.code = rest[1] ?? null;", replace: "  if (out.command === 'explain') out.code = rest[1] ?? 'FP101';", why: 'explain 缺规则码时回落成 FP101', expect: T.C_USAGE },
  { id: 'C10', file: 'src/cli.mjs', find: "  if (!path) throw new UsageError('缺少策略文件路径：fencingproof audit <policy.json>');", replace: "  if (!path) throw new UsageError('缺少策略文件：fencingproof audit <policy.json>');", why: '缺文件路径的错误消息变了', expect: T.C_LOAD },
  { id: 'C11', file: 'src/cli.mjs', find: '    throw new UsageError(`读不到策略文件 ${path}：${e.message}`);', replace: '    throw new PolicyError(`读不到策略文件 ${path}：${e.message}`);', why: '读不到文件被归成 PolicyError 而不是 UsageError', expect: T.C_LOAD },
  { id: 'C12', file: 'src/cli.mjs', find: '    throw new PolicyError(`策略文件不是合法 JSON：${e.message}`);', replace: '    throw new UsageError(`策略文件不是合法 JSON：${e.message}`);', why: '非法 JSON 被归成 UsageError 而不是 PolicyError', expect: T.C_LOAD },
  { id: 'C13', file: 'src/cli.mjs', find: '  return validatePolicy(raw);', replace: '  return raw;', why: 'loadPolicy 不校验归一（返回原始对象）', expect: T.C_LOAD },
  { id: 'C14', file: 'src/cli.mjs', find: '  if (args.version) return { stdout: `fencingproof ${VERSION}`, exitCode: EXIT_CODES.SOUND };', replace: '  if (args.version) return { stdout: `fencingproof ${VERSION}`, exitCode: EXIT_CODES.UNSAFE };', why: '--version 的退出码变成 1', expect: T.C_VER },
  { id: 'C15', file: 'src/cli.mjs', find: '  if (args.help) return { stdout: USAGE, exitCode: EXIT_CODES.SOUND };', replace: '  if (args.help) return { stdout: USAGE, exitCode: EXIT_CODES.USAGE };', why: '--help 的退出码变成 2', expect: T.C_VER },
  { id: 'C16', file: 'src/cli.mjs', find: '  if (args.command === null) return { stdout: USAGE, exitCode: EXIT_CODES.USAGE };', replace: '  if (args.command === null) return { stdout: USAGE, exitCode: EXIT_CODES.SOUND };', why: '无参数时退出码变成 0', expect: T.C_VER },
  { id: 'C17', file: 'src/cli.mjs', find: '      return { stdout: `结论：${result.verdict}\\n退出码：${code}`, exitCode: code };', replace: '      return { stdout: `结论：${result.verdict} 退出码：${code}`, exitCode: code };', why: '--quiet 两行并成一行', expect: T.C_QUIET },
  { id: 'C18', file: 'src/cli.mjs', find: '      const code = exitCodeForVerdict(result.verdict);', replace: '      const code = 0;', why: '--quiet 的退出码恒为 0', expect: T.C_QUIET },
  { id: 'C19', file: 'src/cli.mjs', find: '    return { stdout: render(result, args.format, { verbose: args.verbose }), exitCode: exitCodeForVerdict(result.verdict) };', replace: '    return { stdout: render(result, args.format, { verbose: args.verbose }), exitCode: 0 };', why: 'audit 的退出码恒为 0', expect: T.C_AUDIT },
  { id: 'C20', file: 'src/cli.mjs', find: '{ verbose: args.verbose }', replace: '{ verbose: false }', why: '--verbose 没传给渲染器', expect: T.C_FMT },
  { id: 'C21', file: 'src/cli.mjs', find: '    return { stdout: renderRules(RULES, args.format), exitCode: EXIT_CODES.SOUND };', replace: "    return { stdout: renderRules(RULES, 'text'), exitCode: EXIT_CODES.SOUND };", why: 'rules 子命令忽略 --format', expect: T.C_RULES },
  { id: 'C22', file: 'src/cli.mjs', find: '    const rule = RULES_BY_CODE.get(args.code.toUpperCase());', replace: '    const rule = RULES_BY_CODE.get(args.code);', why: 'explain 规则码大小写敏感了', expect: T.C_RULES },
  { id: 'C23', file: 'src/cli.mjs', find: '    if (!rule) throw new UsageError(`未登记的规则码：${args.code}（可用 fencingproof rules 查看全部）`);', replace: '    if (!rule) throw new UsageError(`未知的规则码：${args.code}（可用 fencingproof rules 查看全部）`);', why: '未登记规则码的错误消息变了', expect: T.C_USAGE },
  { id: 'C24', file: 'src/cli.mjs', find: '  throw new UsageError(`不认识的子命令：${args.command}`);', replace: '  throw new UsageError(`未知子命令：${args.command}`);', why: '未知子命令的错误消息变了', expect: T.C_USAGE },
  { id: 'C25', file: 'src/cli.mjs', find: "  if (format === 'json' || format === 'markdown' || format === 'md') {", replace: "  if (format === 'json') {", why: 'rules 的 markdown/md 格式回落成文本', expect: T.C_RULES },
  { id: 'C26', file: 'src/cli.mjs', find: '      code: r.code, layer: r.layer, severity: r.severity, title: r.title, summary: r.summary, breach: r.breach, witnessKind: r.witnessKind,', replace: '      code: r.code, layer: r.layer, severity: r.severity, title: r.title, summary: r.summary, breach: r.breach,', why: 'rules JSON 缺 witnessKind 字段', expect: T.C_RULES },
  { id: 'C27', file: 'src/cli.mjs', find: "  const L = ['规则码总表（按层级）', ''];", replace: "  const L = ['规则码总表', ''];", why: '规则码总表标题变了', expect: T.C_RULES },
  { id: 'C28', file: 'src/cli.mjs', find: '    L.push(`── ${layer} ──`);', replace: '    L.push(`[${layer}]`);', why: '规则码总表的层级分隔标题变了', expect: T.C_RULES },
  { id: 'C29', file: 'src/cli.mjs', find: '  L.push(`共 ${rules.length} 条规则码。`);', replace: '  L.push(`共 ${rules.length} 条规则。`);', why: '规则码总表末行的「规则码」少了「码」', expect: T.C_RULES },
  { id: 'C30', file: 'src/cli.mjs', find: "    `严重度：${rule.severity}${rule.severity === 'warning' ? '（提示，不改变结论）' : ''}`,", replace: '    `严重度：${rule.severity}`,', why: 'explain 不再标注 warning 是提示、不改变结论', expect: T.C_RULES },
  { id: 'C31', file: 'src/cli.mjs', find: "    `是否说明「安全性质被破坏」：${rule.breach ? '是' : '否'}`,", replace: "    `是否说明「安全性质被破坏」：${rule.breach ? '否' : '是'}`,", why: 'explain 的 breach 说明写反', expect: T.C_RULES },
  { id: 'C32', file: 'src/cli.mjs', find: '      ? `  必须构造出 ${rule.witnessKind} 形态的见证（一个具体场景真跑租约求值器），且「只把根因 dial 改回默认值」后该见证消失（受控实验归因）。`', replace: '      ? `  需要构造出 ${rule.witnessKind} 形态的见证（一个具体场景真跑租约求值器），且「只把根因 dial 改回默认值」后该见证消失（受控实验归因）。`', why: 'explain 判据文案「必须构造出」被改成「需要构造出」', expect: T.C_RULES },
  { id: 'C33', file: 'src/cli.mjs', find: "      : '  该规则码由结构证明与见证搜索的交叉核对触发，不需要单独的可复现场景。',", replace: "      : '  该规则码由结构证明与见证搜索的一致性检查触发，不需要单独的可复现场景。',", why: 'explain 对元层规则码的判据文案变了', expect: T.C_RULES },

  // ── bin/fencingproof.mjs ─────────────────────────────────────
  { id: 'B01', file: 'bin/fencingproof.mjs', find: '    process.stderr.write(`错误：${e.message}\\n退出码：2\\n`);', replace: '    process.stderr.write(`错误：${e.message}\\n退出码：1\\n`);', why: 'stderr 的退出码行写成 1', expect: T.C_BIN },
  { id: 'B02', file: 'bin/fencingproof.mjs', find: '    process.exitCode = 2;', replace: '    process.exitCode = 1;', why: '用法/策略错误的进程退出码变成 1', expect: T.C_BIN },
  { id: 'B03', file: 'bin/fencingproof.mjs', find: '  process.exitCode = exitCode;', replace: '  process.exitCode = 0;', why: '进程退出码恒为 0', expect: T.C_BIN },
  { id: 'B04', file: 'bin/fencingproof.mjs', find: '    process.stderr.write(`错误：${e.message}\\n退出码：2\\n`);', replace: '    process.stdout.write(`错误：${e.message}\\n退出码：2\\n`);', why: '错误信息写到 stdout 而不是 stderr', expect: T.C_BIN },
  { id: 'B05', file: 'bin/fencingproof.mjs', find: '  if (e instanceof UsageError || e instanceof PolicyError) {', replace: '  if (e instanceof UsageError) {', why: 'PolicyError 不再映射到退出码 2（被当未捕获异常抛出）', expect: T.C_BIN },
];

// ── 对账脚本自身的受控实验（铁律 136）─────────────────────────────
// 规则同步门禁如果永远打印「通过」，那它就不是门禁。这里故意把各处对账对象改错。
const SYNC_EXPERIMENTS = [
  {
    id: 'S01',
    why: '把 witness.mjs 的 KIND_OF_CODE 里 FP101 形态改成 no-fencing-check-x（与规则表 witnessKind 不一致）',
    file: 'src/witness.mjs',
    find: "  FP101: 'no-fencing-check',",
    replace: "  FP101: 'no-fencing-check-x',",
  },
  {
    id: 'S02',
    why: '在 audit.mjs 里引用一个未登记的规则码 FP999',
    file: 'src/audit.mjs',
    find: "import { opaqueDials } from './policy.mjs';",
    replace: "import { opaqueDials } from './policy.mjs';\nconst _UNREGISTERED = 'FP999';",
  },
  {
    id: 'S03',
    why: '规则表把 FP111 改名成 FP159（README 里的 FP111 变成已删除码）',
    file: 'src/rules.mjs',
    find: "  { code: 'FP111', layer: 'meta',",
    replace: "  { code: 'FP159', layer: 'meta',",
  },
  {
    id: 'S04',
    why: 'README 里多写一个不存在的规则码 FP999',
    file: 'README.md',
    find: '## 10. 许可',
    replace: '## 10. 许可\n\n另见 FP999。',
  },
  {
    id: 'S05',
    why: '把 LAYER_LABELS 的 clock 键改成 clockX（拒绝时钟层标签缺失）',
    file: 'src/rules.mjs',
    find: "  clock: '时钟层 —— 时钟偏差与续期提前量（提示，不改变结论）',",
    replace: "  clockX: '时钟层 —— 时钟偏差与续期提前量（提示，不改变结论）',",
  },
  {
    id: 'S06',
    why: '把 FP102 的 witnessKind 删掉（规则表说没有形态，KIND_OF_CODE 里却有）',
    file: 'src/rules.mjs',
    find: "witness: 'fixture', breach: true, witnessKind: 'token-reuse-nonstrict' },",
    replace: "witness: 'fixture', breach: true },",
  },
  {
    id: 'S07',
    why: '让 proof.mjs import 见证层 witness.mjs（同层 L2，不在 L0–L1 允许范围内）—— 结构证明与见证层的独立边界被打破',
    file: 'src/proof.mjs',
    find: "import { opaqueDials } from './policy.mjs';",
    replace: "import { opaqueDials } from './policy.mjs';\nimport { collectWitnesses } from './witness.mjs';",
  },
  {
    id: 'S08',
    why: 'ARCHITECTURE.md 把 report（L4）的允许 import 改成「（无内部依赖）」（与它 import rules.mjs（L0）不符）',
    file: 'ARCHITECTURE.md',
    find: '| L4 | report | L0 |',
    replace: '| L4 | report | （无内部依赖） |',
  },
  {
    id: 'S09',
    why: 'KIND_OF_CODE 多写一个 FP110（规则表里它的 witnessKind 是 null）',
    file: 'src/witness.mjs',
    find: "  FP107: 'token-not-presented',",
    replace: "  FP107: 'token-not-presented',\n  FP110: 'empty',",
  },
  {
    id: 'S10',
    why: '规则表把 FP103 的 witnessKind 改成 no-fencing-check（合法形态名但与 KIND_OF_CODE 的 client-chosen-token 不一致）',
    file: 'src/rules.mjs',
    find: "witness: 'fixture', breach: true, witnessKind: 'client-chosen-token' },",
    replace: "witness: 'fixture', breach: true, witnessKind: 'no-fencing-check' },",
  },
  {
    id: 'S11',
    why: '规则表把 FP102 的 witness 从 fixture 改成 mutation（带 witnessKind 却不被夹具矩阵触发）',
    file: 'src/rules.mjs',
    find: "witness: 'fixture', breach: true, witnessKind: 'token-reuse-nonstrict' },",
    replace: "witness: 'mutation', breach: true, witnessKind: 'token-reuse-nonstrict' },",
  },
  {
    id: 'S12',
    why: '规则表把 FP111 的 witness 从 mutation 改成 fixture（声明要夹具命中，但没有任何夹具会触发它）',
    file: 'src/rules.mjs',
    find: "witness: 'mutation', breach: false, witnessKind: null },",
    replace: "witness: 'fixture', breach: false, witnessKind: null },",
  },
  {
    id: 'S13',
    why: 'ARCHITECTURE.md 把 audit（L3）的允许 import 改成 L0–L1（与它 import witness.mjs（L2）不符）',
    file: 'ARCHITECTURE.md',
    find: '| L3 | audit | L0–L2 |',
    replace: '| L3 | audit | L0–L1 |',
  },
  {
    id: 'S14',
    why: 'ARCHITECTURE.md 的分层表删掉 index 一行（分层表比实际模块旧）',
    file: 'ARCHITECTURE.md',
    find: '| L6 | index | L0–L5 |\n',
    replace: '',
  },
  {
    id: 'S15',
    why: 'KIND_OF_CODE 里把 FP101 写两遍（重复登记，后者会静默覆盖前者）',
    file: 'src/witness.mjs',
    find: "  FP101: 'no-fencing-check',",
    replace: "  FP101: 'no-fencing-check',\n  FP101: 'no-fencing-check',",
  },
];

function cleanEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function runTests(dir) {
  const files = readdirSync(join(dir, 'test')).filter((n) => n.endsWith('.test.mjs')).sort().map((n) => join('test', n));
  const r = spawnSync(process.execPath, ['--test', ...files], {
    cwd: dir,
    encoding: 'utf8',
    env: cleanEnv(),
    maxBuffer: 32 * 1024 * 1024,
  });
  const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
  // TAP 输出把反斜杠转义成 \\、# 转义成 \#；还原后再与 test/ 里的用例名逐字比对（铁律 167）
  const failed = [...text.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1].trim().replace(/\\(.)/g, '$1'));
  const total = Number((/# tests (\d+)/.exec(text) ?? [])[1] ?? -1);
  const pass = Number((/# pass (\d+)/.exec(text) ?? [])[1] ?? -1);
  return { status: r.status, failed, total, pass, text };
}

const countOf = (haystack, needle) => haystack.split(needle).length - 1;

// ── --lint：只核对 find 唯一性（铁律 159：replace 只替换第一次出现）─────
if (ARG === '--lint') {
  let bad = 0;
  for (const m of MUTATIONS) {
    if (!existsSync(join(ROOT, m.file))) {
      process.stdout.write(`无效 ${m.id} ${m.file} 文件不存在\n`);
      bad += 1;
      continue;
    }
    const n = countOf(readFileSync(join(ROOT, m.file), 'utf8'), m.find);
    if (n !== 1) {
      process.stdout.write(`无效 ${m.id} ${m.file} 出现 ${n} 次：${m.find.slice(0, 60).replace(/\n/g, '\\n')}\n`);
      bad += 1;
    }
  }
  for (const e of SYNC_EXPERIMENTS) {
    if (!existsSync(join(ROOT, e.file))) {
      process.stdout.write(`无效 ${e.id} ${e.file} 文件不存在\n`);
      bad += 1;
      continue;
    }
    const n = countOf(readFileSync(join(ROOT, e.file), 'utf8'), e.find);
    if (n !== 1) {
      process.stdout.write(`无效 ${e.id} ${e.file} 出现 ${n} 次：${e.find.slice(0, 60).replace(/\n/g, '\\n')}\n`);
      bad += 1;
    }
  }
  process.stdout.write(`lint：${MUTATIONS.length} 条变异 + ${SYNC_EXPERIMENTS.length} 条对账实验，find 不唯一 ${bad} 条\n`);
  process.exitCode = bad === 0 ? 0 : 1;
} else {
  // ── 基线 ──────────────────────────────────────────────────────
  const base = runTests(ROOT);
  if (base.status !== 0 || base.failed.length > 0) {
    process.stderr.write(`基线不是全绿（${base.pass}/${base.total}），变异测试无意义：\n${base.failed.join('\n')}\n`);
    process.exit(2);
  }

  const selected = MUTATIONS.filter((m) => picked(m.id));
  const work = mkdtempSync(join(tmpdir(), 'fencingproof-mutate-'));
  const rows = [];
  let survived = 0;
  let misdirected = 0;

  try {
    for (const m of selected) {
      const dir = join(work, m.id);
      mkdirSync(dir, { recursive: true });
      for (const sub of ['src', 'test', 'examples', 'bin']) {
        cpSync(join(ROOT, sub), join(dir, sub), { recursive: true });
      }
      cpSync(join(ROOT, 'package.json'), join(dir, 'package.json'));

      const target = join(dir, m.file);
      const before = readFileSync(target, 'utf8');
      const n = countOf(before, m.find);
      if (n !== 1) {
        rows.push({ id: m.id, state: '无效', detail: `变异点在 ${m.file} 里出现 ${n} 次（必须恰好 1 次）：${m.find.slice(0, 48)}` });
        misdirected += 1;
        continue;
      }
      writeFileSync(target, before.replace(m.find, () => m.replace));
      const r = runTests(dir);
      writeFileSync(target, before);

      if (r.status === 0) {
        rows.push({ id: m.id, state: '存活', detail: `${m.why}（${r.pass}/${r.total} 仍全绿）` });
        survived += 1;
        continue;
      }
      const hit = r.failed.some((name) => name === m.expect);
      if (!hit) {
        rows.push({ id: m.id, state: '指错', detail: `${m.why} → 红在：${r.failed.slice(0, 2).join(' / ') || '（未捕获）'}；期望 ${m.expect}` });
        misdirected += 1;
        continue;
      }
      rows.push({ id: m.id, state: '被杀', detail: `${m.why} → ${r.failed.length} 条红，含预期用例` });
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // ── 对账脚本受控实验 ────────────────────────────────────────────
  function runSync(dir) {
    const r = spawnSync(process.execPath, ['scripts/check-rules-sync.mjs'], {
      cwd: dir,
      encoding: 'utf8',
      env: cleanEnv(),
      maxBuffer: 32 * 1024 * 1024,
    });
    return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  }

  const selectedSync = SYNC_EXPERIMENTS.filter((e) => picked(e.id));
  const syncRows = [];
  let syncMissed = 0;
  const work2 = mkdtempSync(join(tmpdir(), 'fencingproof-sync-'));
  try {
    for (const e of selectedSync) {
      const dir = join(work2, e.id);
      mkdirSync(dir, { recursive: true });
      for (const sub of ['src', 'scripts', 'test', 'examples', 'bin']) {
        cpSync(join(ROOT, sub), join(dir, sub), { recursive: true });
      }
      for (const f of ['package.json', 'README.md', 'ARCHITECTURE.md']) {
        if (existsSync(join(ROOT, f))) cpSync(join(ROOT, f), join(dir, f));
      }
      const target = join(dir, e.file);
      const before = readFileSync(target, 'utf8');
      const n = countOf(before, e.find);
      if (n !== 1) {
        syncRows.push({ id: e.id, state: '无效', detail: `实验点在 ${e.file} 里出现 ${n} 次（必须恰好 1 次）：${e.find.slice(0, 40)}` });
        syncMissed += 1;
        continue;
      }
      writeFileSync(target, before.replace(e.find, () => e.replace));
      const r = runSync(dir);
      writeFileSync(target, before);
      if (r.status === 0) {
        syncRows.push({ id: e.id, state: '漏检', detail: `${e.why}（sync 仍然退出 0）` });
        syncMissed += 1;
      } else {
        const firstFail = (r.out.match(/· (.+)/) ?? [])[1] ?? '（有失败但没印原因）';
        syncRows.push({ id: e.id, state: '被抓', detail: `${e.why} → ${firstFail}` });
      }
    }
  } finally {
    rmSync(work2, { recursive: true, force: true });
  }

  const out = [];
  out.push('fencingproof · 变异测试');
  out.push('');
  out.push(`基线 ${base.pass}/${base.total} 全绿，变异 ${selected.length} 条，对账受控实验 ${selectedSync.length} 条`);
  out.push('');
  out.push('【源码变异】');
  for (const row of rows) {
    out.push(`  ${row.id}  ${row.state.padEnd(2, '　')}  ${row.detail}`);
  }
  out.push('');
  out.push('【对账脚本受控实验】');
  for (const row of syncRows) {
    out.push(`  ${row.id}  ${row.state.padEnd(2, '　')}  ${row.detail}`);
  }
  out.push('');
  out.push(`被杀 ${rows.filter((r) => r.state === '被杀').length} / 存活 ${survived} / 指错 ${misdirected}`
    + ` / 对账漏检 ${syncMissed}`);
  const ok = survived === 0 && misdirected === 0 && syncMissed === 0;
  out.push(ok ? '结论 全部变异被杀，对账脚本的每条断言都能被证伪' : '结论 有变异存活、expect 指错或对账漏检');
  out.push(`退出码 ${ok ? 0 : 1}`);
  process.stdout.write(`${out.join('\n')}\n`);
  process.exitCode = ok ? 0 : 1;
}
