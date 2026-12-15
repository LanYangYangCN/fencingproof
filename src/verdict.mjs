// 纯叶子模块：结论、退出码、严重度 → 结论的映射。零内部 import。

export const VERDICTS = {
  SOUND: 'sound',
  UNSAFE: 'unsafe',
  UNPROVEN: 'unproven',
};

export const EXIT_CODES = {
  SOUND: 0,
  UNSAFE: 1,
  USAGE: 2,
  UNPROVEN: 3,
};

export const VERDICT_LABELS = {
  sound: '策略健全：结构证明的每条义务都成立，见证搜索也未复现陈旧写入被接受或租约重叠',
  unsafe: '至少存在一条可复现场景：陈旧持有者的写入被接受，或两个持有者同时持锁',
  unproven: '存在声明为 opaque 的 dial，或结构证明与见证搜索互相矛盾；不冒充 sound',
};

// 严重度 → 结论的映射。只有会改变结论的档位参与：
//   critical / error → unsafe；unproven → unproven；warning → null（只进报告，不改结论）。
export function effectOfSeverity(severity) {
  if (severity === 'critical' || severity === 'error') return VERDICTS.UNSAFE;
  if (severity === 'unproven') return VERDICTS.UNPROVEN;
  return null;
}

// 优先级：unsafe > unproven > sound。一条已证实的违规不能被「还有没查清的部分」冲淡。
export function verdictFromFindings(findings) {
  let violated = false;
  let unproven = false;
  for (const f of findings) {
    const eff = effectOfSeverity(f.severity);
    if (eff === VERDICTS.UNSAFE) violated = true;
    else if (eff === VERDICTS.UNPROVEN) unproven = true;
  }
  if (violated) return VERDICTS.UNSAFE;
  if (unproven) return VERDICTS.UNPROVEN;
  return VERDICTS.SOUND;
}

export function exitCodeForVerdict(verdict) {
  if (verdict === VERDICTS.SOUND) return EXIT_CODES.SOUND;
  if (verdict === VERDICTS.UNSAFE) return EXIT_CODES.UNSAFE;
  if (verdict === VERDICTS.UNPROVEN) return EXIT_CODES.UNPROVEN;
  return EXIT_CODES.USAGE;
}

// 结构证明各义务状态合成：unsound > unproven > sound；warning 不影响证明状态。
export function combineProofStatuses(statuses) {
  if (statuses.includes('unsound')) return 'unsound';
  if (statuses.includes('unproven')) return 'unproven';
  return 'sound';
}
