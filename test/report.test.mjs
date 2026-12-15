import test from 'node:test';
import assert from 'node:assert/strict';
import {
  renderText, renderJson, renderMarkdown, render, scenarioLabel, eventLabel, traceLine, layerShort, severityTag, VERDICT_MARK,
} from '../src/index.mjs';
import { auditFixture } from './helpers.mjs';

test('renderText：结论行第一屏可见，分栏标题与退出码行在最后一行', () => {
  const min = renderText(auditFixture('minimal.json'));
  const minLines = min.split('\n');
  assert.equal(minLines[0], '策略：minimal');
  assert.equal(minLines[1], '结论：✔ sound（结构证明 sound｜见证 0 条｜发现 0 条）');
  assert.ok(min.includes('未发现任何会改变结论的发现。'));
  assert.equal(minLines[minLines.length - 1], '退出码：0');

  const fp101 = renderText(auditFixture('fp101-no-fencing-check.json'));
  const lines = fp101.split('\n');
  assert.equal(lines[0], '策略：fp101-no-fencing-check');
  assert.equal(lines[1], '结论：✘ unsafe（结构证明 unsound｜见证 1 条｜发现 1 条）');
  assert.ok(fp101.includes('── 会改变结论的发现（1）'));
  assert.ok(fp101.includes('[严重] FP101 no-fencing-check（资源层）'));
  assert.ok(fp101.includes('归因：只把该 dial 改回默认值，该见证消失（受控）'));
  assert.equal(lines[lines.length - 1], '退出码：1');
  assert.equal(VERDICT_MARK.sound, '✔');
  assert.equal(VERDICT_MARK.unsafe, '✘');
  assert.equal(VERDICT_MARK.unproven, '？');
});

test('renderText：提示分栏明确标注不改变结论，未决分栏列出 opaque dial', () => {
  const hint = renderText(auditFixture('fp106-lease-too-short.json'));
  assert.ok(hint.includes('结论：✔ sound（结构证明 sound｜见证 1 条｜发现 1 条）'));
  assert.ok(hint.includes('── 提示（1）· 不改变结论，仅供排查'));
  assert.ok(hint.includes('[提示] FP106 lease-too-short（持有层）'));
  assert.equal(hint.includes('会改变结论的发现'), false);
  assert.equal(hint.split('\n').pop(), '退出码：0');

  const un = renderText(auditFixture('opaque-fencing-check.json'));
  assert.ok(un.includes('结论：？ unproven（结构证明 unproven｜见证 0 条｜发现 1 条）'));
  assert.ok(un.includes('── 模型外行为与弃权（1）'));
  assert.ok(un.includes('[未决] FP110 opaque-dial（元层）'));
  assert.ok(un.includes('声明为 opaque 的 dial：resource.fencingCheck'));
  assert.ok(un.includes('这些地方的行为无法从策略文本判读；结论为 unproven —— 本工具不把「不知道」当成「没问题」。'));
  assert.equal(un.split('\n').pop(), '退出码：3');
});

test('renderText：--verbose 展开见证类型与根因 dial；默认不展开', () => {
  const res = auditFixture('fp101-no-fencing-check.json');
  const plain = renderText(res);
  assert.equal(plain.includes('见证类型：'), false);
  assert.equal(plain.includes('根因 dial：'), false);
  const verbose = renderText(res, { verbose: true });
  assert.ok(verbose.includes('见证类型：no-fencing-check'));
  assert.ok(verbose.includes('根因 dial：resource.fencingCheck'));
  // 默认与 verbose 的结论行、退出码行相同
  assert.equal(verbose.split('\n')[1], plain.split('\n')[1]);
  assert.equal(verbose.split('\n').pop(), '退出码：1');
});

test('renderText：受遮蔽见证的归因文案与场景/时间线行', () => {
  const masked = renderText(auditFixture('fp108-masked-margin-zero.json'));
  assert.ok(masked.includes('归因：原策略上被其他 dial 遮蔽；隔离该 dial 后独立复现'));
  assert.ok(masked.includes('场景：租约 30000ms，工作 40000ms，续期提前量 5000ms，时钟偏差 6000ms'));
  assert.ok(masked.includes('时间线：t=0 A 获授租约 token=1（到期 30000） → t=31000 A 续期被拒（lease-expired）'));
  assert.ok(masked.includes('[提示] FP108 renew-margin-below-skew（时钟层）'));
  assert.equal(masked.split('\n').pop(), '退出码：0');

  const multi = renderText(auditFixture('multi-unsafe.json'));
  assert.ok(multi.includes('── 会改变结论的发现（2）'));
  assert.ok(multi.includes('── 提示（1）· 不改变结论，仅供排查'));
  assert.ok(multi.indexOf('FP104') < multi.indexOf('FP107'));
  assert.ok(multi.indexOf('FP107') < multi.indexOf('FP106'));
});

test('renderJson：字段名契约（schema/verdict/exitCode/proof/witnessCount/findings）', () => {
  const raw = renderJson(auditFixture('fp102-token-reuse-nonstrict.json'));
  const j = JSON.parse(raw);
  assert.equal(j.schema, 'fencingproof.report.v1');
  assert.equal(j.policy, 'fp102-token-reuse-nonstrict');
  assert.equal(j.verdict, 'unsafe');
  assert.equal(j.exitCode, 1);
  assert.equal(j.proof.status, 'unsound');
  assert.equal(j.proof.obligations.length, 8);
  assert.equal(j.proof.obligations[0].id, 'P-FENCING');
  assert.equal(j.witnessCount, 1);
  assert.deepEqual(j.opaqueDials, []);
  assert.equal(j.findings.length, 1);
  assert.deepEqual(Object.keys(j.findings[0]), ['code', 'layer', 'severity', 'title', 'subject', 'message', 'witness']);
  assert.equal(j.findings[0].code, 'FP102');
  assert.equal(j.findings[0].layer, 'resource');
  assert.equal(j.findings[0].severity, 'critical');
  assert.equal(j.findings[0].title, 'token-reuse-nonstrict');
  assert.equal(j.findings[0].subject, 'service.tokenMode');
  assert.equal(j.findings[0].witness.kind, 'token-reuse-nonstrict');
  assert.equal(j.findings[0].witness.necessity, 'controlled');
  assert.equal(j.findings[0].witness.rootDial, 'service.tokenMode');
  assert.equal(Array.isArray(j.findings[0].witness.trace), true);

  const un = JSON.parse(renderJson(auditFixture('opaque-fencing-check.json')));
  assert.equal(un.verdict, 'unproven');
  assert.equal(un.exitCode, 3);
  assert.equal(un.witnessCount, 0);
  assert.deepEqual(un.opaqueDials, ['resource.fencingCheck']);
  assert.equal('witness' in un.findings[0], false);
});

test('renderMarkdown：含结构证明义务表、发现表与可复现场景', () => {
  const md = renderMarkdown(auditFixture('fp102-token-reuse-nonstrict.json'));
  assert.ok(md.startsWith('# 分布式锁租约 / fencing token 策略审计 — fp102-token-reuse-nonstrict'));
  assert.ok(md.includes('**结论：unsafe**（结构证明 unsound，见证 1 条，发现 1 条）'));
  assert.ok(md.includes('## 结构证明义务'));
  assert.ok(md.includes('| 义务 | 主张 | 状态 | 说明 |'));
  assert.ok(md.includes('| `P-FENCING` |'));
  assert.ok(md.includes('| `P-TOKEN-UNIQUE` |'));
  assert.ok(md.includes('## 发现'));
  assert.ok(md.includes('| 规则 | 严重度 | 层级 | 标题 | 说明 |'));
  assert.ok(md.includes('| `FP102` | critical | resource | token-reuse-nonstrict |'));
  assert.ok(md.includes('## 可复现场景'));
  assert.ok(md.includes('- `FP102` — 租约 30000ms，工作 10000ms，续期提前量 5000ms，时钟偏差 0ms；'));
  assert.ok(md.includes('  - 时间线：t=0 A 获授租约 token=1（到期 30000） → t=30001 B 获授租约 token=1'));
  assert.ok(md.includes('  - 根因 dial：`service.tokenMode`（controlled）'));

  const sound = renderMarkdown(auditFixture('minimal.json'));
  assert.ok(sound.includes('**结论：sound**（结构证明 sound，见证 0 条，发现 0 条）'));
  assert.ok(sound.includes('## 发现\n\n无。'));
  assert.equal(sound.includes('## 可复现场景'), false);
});

test('eventLabel / traceLine / scenarioLabel：三态事件描述', () => {
  assert.equal(scenarioLabel({ ttlMs: 30000, workMs: 40000, renewMarginMs: 5000, skewMs: 6000 }), '租约 30000ms，工作 40000ms，续期提前量 5000ms，时钟偏差 6000ms');
  assert.equal(layerShort('resource'), '资源层');
  assert.equal(layerShort('meta'), '元层');
  assert.equal(layerShort('unknown'), 'unknown');
  assert.equal(severityTag('critical'), '严重');
  assert.equal(severityTag('error'), '错误');
  assert.equal(severityTag('warning'), '提示');
  assert.equal(severityTag('unproven'), '未决');

  assert.equal(eventLabel({ at: 0, type: 'grant', holder: 'A', granted: true, token: 1, expiry: 30000 }), 't=0 A 获授租约 token=1（到期 30000）');
  assert.equal(eventLabel({ at: 1, type: 'grant', holder: 'B', granted: false, reason: 'lease-active' }), 't=1 B 申请租约被拒（lease-active）');
  assert.equal(eventLabel({ at: 30003, type: 'renew', holder: 'A', granted: false, reason: 'lease-expired' }), 't=30003 A 续期被拒（lease-expired）');
  assert.equal(eventLabel({ at: 25000, type: 'renew', holder: 'A', granted: true, token: 1, expiry: 55000 }), 't=25000 A 续期成功 token=1（到期 55000）');
  assert.equal(
    eventLabel({ at: 30003, type: 'renew', holder: 'A', granted: true, acceptedAfterExpiry: true, token: 1, expiry: 60003 }),
    't=30003 A 续期被接受（租约已过期，复活至 60003，保留 token=1）',
  );
  assert.equal(
    eventLabel({ at: 30002, type: 'write', holder: 'B', token: 2, tokenPresented: true, accepted: true, decision: 'accepted-higher', highWaterBefore: 0, highWaterAfter: 2, leaseActive: true }),
    't=30002 B 写入 token=2 被接受（accepted-higher；高水位 0→2）',
  );
  assert.equal(
    eventLabel({ at: 30004, type: 'write', holder: 'A', token: 1, tokenPresented: true, accepted: false, decision: 'rejected-lower', highWaterBefore: 2, highWaterAfter: 2, leaseActive: false }),
    't=30004 A 写入 token=1 被拒绝（rejected-lower；高水位 2→2；租约已过期）',
  );
  assert.equal(
    eventLabel({ at: 30004, type: 'write', holder: 'A', token: null, tokenPresented: false, accepted: true, decision: 'accepted-missing-token', highWaterBefore: 0, highWaterAfter: 0, leaseActive: false }),
    't=30004 A 写入 未携带 token 被接受（accepted-missing-token；高水位 0→0；租约已过期）',
  );
  assert.equal(eventLabel({ type: 'other', x: 1 }), '{"type":"other","x":1}');
  assert.equal(traceLine([{ at: 0, type: 'grant', holder: 'A', granted: true, token: 1, expiry: 30000 }, { at: 1, type: 'grant', holder: 'B', granted: false, reason: 'lease-active' }]),
    't=0 A 获授租约 token=1（到期 30000） → t=1 B 申请租约被拒（lease-active）');
});

test('render：format 分发（text / json / markdown / md）', () => {
  const res = auditFixture('fp102-token-reuse-nonstrict.json');
  assert.equal(render(res, 'json'), renderJson(res));
  assert.equal(render(res, 'markdown'), renderMarkdown(res));
  assert.equal(render(res, 'md'), renderMarkdown(res));
  assert.equal(render(res, 'text'), renderText(res));
  assert.equal(render(res, 'text', { verbose: true }), renderText(res, { verbose: true }));
  assert.equal(render(res, 'unknown'), renderText(res));
});
