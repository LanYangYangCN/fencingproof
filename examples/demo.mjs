// 演示：一条命令看完 fencingproof 能回答的二十个问题。node examples/demo.mjs
//   1. minimal.json                    —— 默认严格口径（exclusive / reject / strictly-increasing / before-expiry / every-write / strict）→ sound
//   2. sound-strict.json               —— 显式写全的严格口径 → sound
//   3. sound-nonstrict-increasing.json —— 资源端不要求严格大于，但 token 严格递增 → sound
//   4. sound-long-work-renew.json      —— 工作 60000ms 超过租约 30000ms，靠两次到期前续期覆盖全程 → sound
//   5. sound-short-work-no-renew.json  —— 工作 20000ms 短于租约，根本不续期也不会过期 → sound
//   6. sound-high-margin.json          —— 续期提前量 5000ms 大于时钟偏差 4000ms，续期仍赶在到期前 → sound
//   7. fp101-no-fencing-check.json     —— 资源端不校验 fencing token → unsafe（FP101）
//   8. fp102-token-reuse-nonstrict.json—— token 复用 + 资源端非严格比较：旧持有者的写入被接受 → unsafe（FP102）
//   9. fp103-client-chosen-token.json  —— token 由客户端自选，可自造更大的数 → unsafe（FP103）
//  10. fp104-nonexclusive-grant.json   —— 获授不排他：两个持有者同时持锁 → unsafe（FP104）
//  11. fp105-renew-after-expiry.json   —— 过期续期被接受：旧租约复活并保留旧 token → unsafe（FP105）
//  12. fp106-lease-too-short.json      —— 租约短于工作且不续期：只是提示（FP106），不改变结论 → sound
//  13. fp107-token-not-presented.json  —— 只在获授时出示 token，写入时不带 → unsafe（FP107）
//  14. fp108-renew-margin-below-skew.json —— 续期提前量小于时钟偏差：续期晚于到期，只是提示（FP108）→ sound
//  15. fp108-masked-margin-zero.json   —— 提前量 0 且偏差 6000：FP108 被遮蔽，隔离后归因到 clock.skewMs → sound
//  16. opaque-fencing-check.json       —— 资源端校验行为声明为 opaque → unproven（FP110）
//  17. opaque-renewal.json             —— 持有者是否续期声明为 opaque → unproven
//  18. opaque-token-presentation.json  —— 写入时是否带 token 声明为 opaque → unproven
//  19. unsafe-plus-opaque.json         —— unsafe 与 opaque 并存：unsafe 优先（FP104 + FP110）→ unsafe
//  20. multi-unsafe.json               —— 三处叠加：FP104 / FP106 / FP107 → unsafe
//
// 每个场景都断言「结论 + 退出码」，对不上就以退出码 1 结束 —— 演示本身也是一次端到端校验。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditPolicy, validatePolicy, render, exitCodeForVerdict, EXIT_CODES } from '../src/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = (name) => JSON.parse(readFileSync(join(HERE, 'fixtures', name), 'utf8'));

const SCENARIOS = [
  { file: 'minimal.json', verdict: 'sound', exit: EXIT_CODES.SOUND, note: '默认严格口径' },
  { file: 'sound-strict.json', verdict: 'sound', exit: EXIT_CODES.SOUND, note: '显式写全的严格口径' },
  { file: 'sound-nonstrict-increasing.json', verdict: 'sound', exit: EXIT_CODES.SOUND, note: '资源端非严格，但 token 严格递增' },
  { file: 'sound-long-work-renew.json', verdict: 'sound', exit: EXIT_CODES.SOUND, note: '工作 60000ms 超过租约 30000ms，两次到期前续期覆盖全程' },
  { file: 'sound-short-work-no-renew.json', verdict: 'sound', exit: EXIT_CODES.SOUND, note: '工作短于租约，不续期也不过期' },
  { file: 'sound-high-margin.json', verdict: 'sound', exit: EXIT_CODES.SOUND, note: '续期提前量大于时钟偏差，续期赶在到期前' },
  { file: 'fp101-no-fencing-check.json', verdict: 'unsafe', exit: EXIT_CODES.UNSAFE, note: '资源端不校验 fencing token（FP101）' },
  { file: 'fp102-token-reuse-nonstrict.json', verdict: 'unsafe', exit: EXIT_CODES.UNSAFE, note: 'token 复用 + 非严格比较：旧持有者写入被接受（FP102）' },
  { file: 'fp103-client-chosen-token.json', verdict: 'unsafe', exit: EXIT_CODES.UNSAFE, note: 'token 由客户端自选，可自造更大的数（FP103）' },
  { file: 'fp104-nonexclusive-grant.json', verdict: 'unsafe', exit: EXIT_CODES.UNSAFE, note: '获授不排他：两个持有者同时持锁（FP104）' },
  { file: 'fp105-renew-after-expiry.json', verdict: 'unsafe', exit: EXIT_CODES.UNSAFE, note: '过期续期被接受：旧租约复活并保留旧 token（FP105）' },
  { file: 'fp106-lease-too-short.json', verdict: 'sound', exit: EXIT_CODES.SOUND, note: '租约短于工作且不续期：只有提示 FP106，不改变结论' },
  { file: 'fp107-token-not-presented.json', verdict: 'unsafe', exit: EXIT_CODES.UNSAFE, note: '只在获授时出示 token，写入时不带（FP107）' },
  { file: 'fp108-renew-margin-below-skew.json', verdict: 'sound', exit: EXIT_CODES.SOUND, note: '续期提前量小于时钟偏差：只有提示 FP108，不改变结论' },
  { file: 'fp108-masked-margin-zero.json', verdict: 'sound', exit: EXIT_CODES.SOUND, note: '提前量 0 且偏差 6000：FP108 被遮蔽，隔离后归因到 clock.skewMs' },
  { file: 'opaque-fencing-check.json', verdict: 'unproven', exit: EXIT_CODES.UNPROVEN, note: '资源端校验行为声明为 opaque（FP110）' },
  { file: 'opaque-renewal.json', verdict: 'unproven', exit: EXIT_CODES.UNPROVEN, note: '持有者是否续期声明为 opaque（FP110）' },
  { file: 'opaque-token-presentation.json', verdict: 'unproven', exit: EXIT_CODES.UNPROVEN, note: '写入时是否带 token 声明为 opaque（FP110）' },
  { file: 'unsafe-plus-opaque.json', verdict: 'unsafe', exit: EXIT_CODES.UNSAFE, note: 'unsafe 与 opaque 并存：unsafe 优先（FP104 + FP110）' },
  { file: 'multi-unsafe.json', verdict: 'unsafe', exit: EXIT_CODES.UNSAFE, note: '三处叠加：FP104 / FP106 / FP107' },
];

const out = [];
const rows = [];
let failures = 0;

for (const sc of SCENARIOS) {
  const result = auditPolicy(validatePolicy(FIX(sc.file)));
  const code = exitCodeForVerdict(result.verdict);
  const ok = result.verdict === sc.verdict && code === sc.exit;
  if (!ok) failures += 1;
  rows.push({ file: sc.file, verdict: result.verdict, exit: code, expectVerdict: sc.verdict, expectExit: sc.exit, ok, note: sc.note });
  out.push(render(result, 'text'));
}

const lines = [];
lines.push('fencingproof 演示：二十份锁租约策略，三种结论（全部离线，零网络）');
lines.push('');
lines.push(out.join('\n\n'));
lines.push('');
lines.push('── 场景小结 ──────────────────────────────────────────');
for (const r of rows) {
  const mark = r.ok ? '✔' : '✘';
  const expect = r.ok ? '' : `（期望 ${r.expectVerdict} / 退出码 ${r.expectExit}）`;
  lines.push(`  ${mark} ${r.file.padEnd(36)} ${r.verdict.padEnd(10)} 退出码 ${r.exit}  ${r.note}${expect}`);
}
lines.push(failures === 0 ? `${SCENARIOS.length} 个场景全过` : `${failures} 个场景不符（共 ${SCENARIOS.length} 个）`);
lines.push(`退出码 ${failures === 0 ? 0 : 1}`);

process.stdout.write(`${lines.join('\n')}\n`);
process.exitCode = failures === 0 ? 0 : 1;
