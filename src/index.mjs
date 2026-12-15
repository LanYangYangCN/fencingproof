// L6：公开 API 汇总导出。
export { VERSION } from './version.mjs';
export { UsageError, PolicyError } from './errors.mjs';
export {
  VERDICTS, EXIT_CODES, VERDICT_LABELS, effectOfSeverity, verdictFromFindings,
  exitCodeForVerdict, combineProofStatuses,
} from './verdict.mjs';
export {
  LAYERS, LAYER_LABELS, SEVERITIES, DECIDING_SEVERITIES, RULES, RULES_BY_CODE, RULE_ORDER,
  BREACH_CODES, WITNESS_KINDS, finding,
} from './rules.mjs';
export {
  SCHEMA, SECTIONS, ENUMS, NUMERIC, DEFAULTS, DIAL_SPECS, DIAL_NAMES, ENUM_DIAL_NAMES,
  validatePolicy, opaqueDials, getDial, setDial, clonePolicy,
} from './policy.mjs';
export {
  SCENARIO_KINDS, effectivePolicy, simulate,
} from './engine.mjs';
export { provePolicy } from './proof.mjs';
export {
  KIND_OF_CODE, ALL_DIALS, isDeviant, resetDial, isolateDial, necessityOf, buildScenario, collectWitnesses,
} from './witness.mjs';
export { auditPolicy, crossCheck } from './audit.mjs';
export {
  VERDICT_MARK, severityTag, layerShort, scenarioLabel, eventLabel, traceLine,
  renderText, renderJson, renderMarkdown, render,
} from './report.mjs';
export {
  USAGE, parseArgs, loadPolicy, run, renderRules, renderExplain,
} from './cli.mjs';
