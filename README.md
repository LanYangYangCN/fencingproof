# fencingproof

> 审一份「分布式锁租约 / fencing token 策略」：租约过期后，陈旧持有者的写入会不会被受保护资源接受？两个持有者会不会同时持锁？
> 结构证明 × 场景见证，两层独立证据；结论三值 `sound` / `unsafe` / `unproven`。零运行时依赖，全离线。

```console
$ node bin/fencingproof.mjs audit examples/fixtures/minimal.json
策略：minimal
结论：✔ sound（结构证明 sound｜见证 0 条｜发现 0 条）

未发现任何会改变结论的发现。
结构证明的每条义务都成立，见证搜索也未能复现陈旧写入被接受或租约重叠。
退出码：0
```

## 1. 它解决什么问题

**痛点**：分布式锁的互斥不是靠「锁服务说锁住了」，而是靠 **租约（lease）+ fencing token** 两层配合：

- 锁服务发一个带 TTL 的租约，并给每次获授分配一个**单调递增的 token**；
- 持有者写入受保护资源时携带 token，资源侧只接受**比已见高水位更大**的 token；
- 于是「租约已过期、但进程还活着（长 GC / 网络分区 / 虚拟机暂停）的陈旧持有者」拿着旧 token 写入时，会被资源侧拒绝。

现实里出问题的往往不是锁服务本身，而是**策略组合**：资源侧到底校验不校验 token？token 是不是严格递增？过期后的续期请求会不会被接受（复活）？写入时到底带不带 token？续期提前量够不够吸收时钟偏差？这些配置散落在锁客户端、资源侧 SDK、运维配置里——**任何一处退化，fencing 就形同虚设，而平时一切全绿**，只有 GC 暂停或分区那一刻才暴露。

已有的工具分两类：一类是锁服务实现或 fencing token 用法演示（etcd / Redis 的 demo），另一类是**运行时审计事件日志 / trace**——回答「刚才发生了什么」。**没有人审「这份策略声明本身是否健全、缺哪一条、改哪个 dial 就消失」。**

**fencingproof 的做法**：把策略写成一份可读的 JSON（10 个 dial），然后：

1. **结构证明**（`proof.mjs`）只看 dial 之间的结构性关系，推导 8 条义务（`P-FENCING` … `P-CLOCK-MARGIN`），不构造任何场景、不 import 求值器；
2. **见证搜索**（`witness.mjs`）用 8 个专用探针**真的跑**确定性租约求值器（`engine.mjs`），只在求值器观测到「陈旧写入被接受 / 两个持有者同时持锁 / 租约未覆盖操作 / 续期晚于到期」时才出见证，并做受控归因（只把根因 dial 改回默认值，见证必须消失）；
3. **交叉核对**（`audit.mjs`）要求两层证据同向，否则发 `FP111` 弃权；任何 dial 写成 `opaque` 就发 `FP110` 弃权——**不把「不知道」当成「没问题」**。

**与同类的差异**：

| 同类 | 它做什么 | fencingproof 的差异 |
|---|---|---|
| `Workflow-Lease-Fencing-Auditor`（Python，2★） | 读事件日志 / trace，检查已经发生的租约与 fencing 事件 | 不读日志，审**策略声明本身**：不需要真实运行过就能回答「这套配置健全吗」 |
| `lease-lint` / `lease-sentry`（Rust，0★） | 同样是事件日志 / trace 级别的租约检查 | 同上；且本项目的结论由结构证明 + 可复现场景两层独立证据支撑 |
| `fencing-token-demo`（Go / etcd） | 演示 fencing token 的用法 | 不做策略审计，也不给出「缺哪一条义务、改哪个 dial」 |

## 2. 安装与运行

要求 Node.js ≥ 20.6（ESM），**零运行时依赖，无需 `npm install`**。

```bash
# 直接运行（仓库内）
node bin/fencingproof.mjs audit <policy.json> [--format text|json|markdown] [--verbose] [--quiet]
node bin/fencingproof.mjs explain <规则码>          # 解释某条规则码的含义与判据
node bin/fencingproof.mjs rules [--format text|json|markdown]
node bin/fencingproof.mjs --version | --help

# 或全局安装（提供 fencingproof 命令）
npm install -g .
```

**退出码**（CI 门禁直接用）：

| 退出码 | 结论 | 含义 |
|---|---|---|
| 0 | `sound` | 未发现可复现的陈旧写入被接受或租约重叠 |
| 1 | `unsafe` | 至少一个具体场景里，陈旧持有者的写入被接受，或两个持有者同时持锁 |
| 3 | `unproven` | 存在 opaque dial 或两层证据矛盾（**不冒充 sound**） |
| 2 | 用法错误 | 参数 / 策略结构不合法（绝不静默回落） |

**作为库使用**：

```js
import { auditPolicy, validatePolicy, render } from 'fencingproof';
// 或按子路径导入：'fencingproof/policy'、'fencingproof/audit'、'fencingproof/rules'
const result = auditPolicy(validatePolicy(rawPolicy));
console.log(render(result, 'text'));
```

## 3. 策略 schema

`schema` 必须是 `fencingproof.policy.v1`；未写的字段回落默认值（默认值是一份严格策略）；未知字段 / 越界整数 / 非法枚举一律报错退出 2。

```json
{
  "schema": "fencingproof.policy.v1",
  "name": "redis-lock",
  "service": {
    "acquire": "exclusive",
    "renewAfterExpiry": "reject",
    "tokenMode": "strictly-increasing"
  },
  "holder": {
    "renewal": "before-expiry",
    "tokenPresentation": "every-write"
  },
  "resource": {
    "fencingCheck": "strict"
  },
  "lease": { "ttlMs": 30000, "workMs": 10000, "renewMarginMs": 5000 },
  "clock": { "skewMs": 0 }
}
```

| dial | 取值 | 默认 | 决定什么 |
|---|---|---|---|
| `service.acquire` | `exclusive` / `nonexclusive` / `opaque` | `exclusive` | 旧租约仍有效时，锁服务是否拒绝新租约请求 |
| `service.renewAfterExpiry` | `reject` / `revive` / `opaque` | `reject` | 租约过期后的续期请求被拒绝，还是复活（保留原 token、延长到期） |
| `service.tokenMode` | `strictly-increasing` / `reused` / `client-chosen` / `opaque` | `strictly-increasing` | token 怎么分配：全局递增 / 恒为 1 / 客户端自选（A=1000，B=500） |
| `holder.renewal` | `before-expiry` / `none` / `opaque` | `before-expiry` | 持有者是否在到期前 `ttl - renewMargin` 时刻自动续期 |
| `holder.tokenPresentation` | `every-write` / `acquire-only` / `opaque` | `every-write` | 写入时是否携带当前租约的 token |
| `resource.fencingCheck` | `strict` / `nonstrict` / `none` / `opaque` | `strict` | 资源侧只接受 `token > 高水位` / 接受 `>=` / 不校验 |
| `lease.ttlMs` | 整数 `[2, 86400000]` | `30000` | 租约时长 |
| `lease.workMs` | 整数 `[1, 86400000]` | `10000` | 单次操作时长（写入发生在 `t = workMs`） |
| `lease.renewMarginMs` | 整数 `[0, 86400000]` | `5000` | 续期提前量；必须 `< ttlMs` |
| `clock.skewMs` | 整数 `[0, 86400000]` | `0` | 时钟偏差（续期定时器晚到的毫秒数） |

任意枚举 dial 都可以写成 `"opaque"`：表示该处行为不在模型内，求值器对它取安全默认值（不凭 opaque 造见证），结构证明为它发 `OPAQUE-<section>.<dial>` 义务，审计出 `FP110`，结论 `unproven`。

## 4. 规则码

`fencingproof rules` 输出总表；`fencingproof explain <码>` 输出含义与判据：

```text
规则码总表（按层级）
── resource ──
  FP101 [critical] no-fencing-check
  FP102 [critical] token-reuse-nonstrict
── issuer ──
  FP103 [critical] client-chosen-token
  FP104 [critical] nonexclusive-grant
  FP105 [critical] renew-after-expiry
── holder ──
  FP106 [warning] lease-too-short
  FP107 [critical] token-not-presented
── clock ──
  FP108 [warning] renew-margin-below-skew
── meta ──
  FP110 [unproven] opaque-dial
  FP111 [unproven] proof-witness-contradiction
共 10 条规则码。
```

| 规则码 | 层级 | 严重度 | 标题 | 触发条件 |
|---|---|---|---|---|
| `FP101` | resource | critical | `no-fencing-check` | `resource.fencingCheck=none`：写入不校验 token，陈旧持有者的写入被接受 |
| `FP102` | resource | critical | `token-reuse-nonstrict` | `fencingCheck=nonstrict` 且 `tokenMode=reused`：新持有者写入后，陈旧持有者以同一 token 写入被接受 |
| `FP103` | issuer | critical | `client-chosen-token` | `tokenMode=client-chosen`：陈旧持有者的 token 更大，严格校验也会接受其陈旧写入 |
| `FP104` | issuer | critical | `nonexclusive-grant` | `acquire=nonexclusive`：旧租约仍有效时发放新租约，两个持有者同时持锁 |
| `FP105` | issuer | critical | `renew-after-expiry` | `renewAfterExpiry=revive`：过期租约被续期复活，与新持有者租约并存 |
| `FP106` | holder | warning | `lease-too-short` | `renewal=none` 且 `workMs >= ttlMs`：租约未覆盖操作（提示，不改变结论） |
| `FP107` | holder | critical | `token-not-presented` | `tokenPresentation=acquire-only`：写入不携带 token，资源侧无从拒绝 |
| `FP108` | clock | warning | `renew-margin-below-skew` | `skewMs >= renewMarginMs` 且操作需要续期：续期晚于到期（提示，不改变结论） |
| `FP110` | meta | unproven | `opaque-dial` | 某个 dial 声明为 `opaque`：结论弃权 |
| `FP111` | meta | unproven | `proof-witness-contradiction` | 结构证明与见证搜索互相矛盾：结论弃权 |

`critical` / `error` / `unproven` 改变结论；`warning`（`FP106`、`FP108`）只作提示。结论优先级：`unsafe > unproven > sound`。

## 5. 示例输出

不安全（`FP101`，退出码 1）：

```console
$ node bin/fencingproof.mjs audit examples/fixtures/fp101-no-fencing-check.json
策略：fp101-no-fencing-check
结论：✘ unsafe（结构证明 unsound｜见证 1 条｜发现 1 条）

── 会改变结论的发现（1）──────────────────────────────
  [严重] FP101 no-fencing-check（资源层）
      A 的陈旧写入（t=30004，token=1，高水位 0）被接受：资源侧 fencingCheck=none，不校验任何 token
      场景：租约 30000ms，工作 10000ms，续期提前量 5000ms，时钟偏差 0ms
      时间线：t=0 A 获授租约 token=1（到期 30000） → t=30001 B 获授租约 token=2（到期 60001） → t=30002 B 写入 token=2 被接受（accepted-no-check；高水位 0→0） → t=30003 A 续期被拒（lease-expired） → t=30004 A 写入 token=1 被接受（accepted-no-check；高水位 0→0；租约已过期）
      归因：只把该 dial 改回默认值，该见证消失（受控）

退出码：1
```

存在 opaque dial（`FP110`，退出码 3）：

```console
$ node bin/fencingproof.mjs audit examples/fixtures/opaque-fencing-check.json
策略：opaque-fencing-check
结论：？ unproven（结构证明 unproven｜见证 0 条｜发现 1 条）

── 模型外行为与弃权（1）────────────────────────────
  [未决] FP110 opaque-dial（元层）
      策略声明了模型外行为：resource.fencingCheck

  声明为 opaque 的 dial：resource.fencingCheck
  这些地方的行为无法从策略文本判读；结论为 unproven —— 本工具不把「不知道」当成「没问题」。

退出码：3
```

提示级发现不改变结论；`--verbose` 展开见证类型与根因 dial（`FP108` 被遮蔽，隔离后归因到 `clock.skewMs`，退出码 0）：

```console
$ node bin/fencingproof.mjs audit examples/fixtures/fp108-masked-margin-zero.json --verbose
策略：fp108-masked-margin-zero
结论：✔ sound（结构证明 sound｜见证 1 条｜发现 1 条）

── 提示（1）· 不改变结论，仅供排查 ────────────────
  [提示] FP108 renew-margin-below-skew（时钟层）
      续期定时器在 t=31000 触发，租约已在 t=30000 到期（晚 1000ms）：skewMs=6000 >= renewMarginMs=5000
      场景：租约 30000ms，工作 40000ms，续期提前量 5000ms，时钟偏差 6000ms
      时间线：t=0 A 获授租约 token=1（到期 30000） → t=31000 A 续期被拒（lease-expired）
      归因：原策略上被其他 dial 遮蔽；隔离该 dial 后独立复现
      见证类型：renew-margin-below-skew
      根因 dial：clock.skewMs

退出码：0
```

`--quiet` 只折叠发现列表，不折叠退出码行：

```console
$ node bin/fencingproof.mjs audit examples/fixtures/fp104-nonexclusive-grant.json --quiet
结论：unsafe
退出码：1
```

`explain` 与 JSON 报告（`--format json`，schema `fencingproof.report.v1`，每条发现带 `witness.scenario` / `trace` / `rootDial` / `necessity`）：

```text
$ node bin/fencingproof.mjs explain FP104
FP104 — nonexclusive-grant

层级：issuer
严重度：critical
是否说明「安全性质被破坏」：是

含义：
  锁服务在旧租约仍然有效时发放新租约（acquire=nonexclusive）：两个持有者同时持锁，互斥被破坏

判据：
  必须构造出 nonexclusive-grant 形态的见证（一个具体场景真跑租约求值器），且「只把根因 dial 改回默认值」后该见证消失（受控实验归因）。
```

```text
$ node bin/fencingproof.mjs audit examples/fixtures/fp104-nonexclusive-grant.json --format json
{
  "schema": "fencingproof.report.v1",
  "policy": "fp104-nonexclusive-grant",
  "verdict": "unsafe",
  "exitCode": 1,
  "proof": { "status": "unsound", "obligations": [ … ] },
  "witnessCount": 1,
  "opaqueDials": [],
  "findings": [
    {
      "code": "FP104",
      "layer": "issuer",
      "severity": "critical",
      "title": "nonexclusive-grant",
      "witness": { "kind": "nonexclusive-grant", "rootDial": "service.acquire", "necessity": "controlled", … }
    }
  ]
}
```

二十份夹具的端到端演示（`npm run demo` 尾部，退出码 0）：

```text
$ node examples/demo.mjs | tail -23
── 场景小结 ──────────────────────────────────────────
  ✔ minimal.json                         sound      退出码 0  默认严格口径
  ✔ sound-strict.json                    sound      退出码 0  显式写全的严格口径
  ✔ sound-nonstrict-increasing.json      sound      退出码 0  资源端非严格，但 token 严格递增
  ✔ sound-long-work-renew.json           sound      退出码 0  工作 60000ms 超过租约 30000ms，两次到期前续期覆盖全程
  ✔ sound-short-work-no-renew.json       sound      退出码 0  工作短于租约，不续期也不过期
  ✔ sound-high-margin.json               sound      退出码 0  续期提前量大于时钟偏差，续期赶在到期前
  ✔ fp101-no-fencing-check.json          unsafe     退出码 1  资源端不校验 fencing token（FP101）
  ✔ fp102-token-reuse-nonstrict.json     unsafe     退出码 1  token 复用 + 非严格比较：旧持有者写入被接受（FP102）
  ✔ fp103-client-chosen-token.json       unsafe     退出码 1  token 由客户端自选，可自造更大的数（FP103）
  ✔ fp104-nonexclusive-grant.json        unsafe     退出码 1  获授不排他：两个持有者同时持锁（FP104）
  ✔ fp105-renew-after-expiry.json        unsafe     退出码 1  过期续期被接受：旧租约复活并保留旧 token（FP105）
  ✔ fp106-lease-too-short.json           sound      退出码 0  租约短于工作且不续期：只有提示 FP106，不改变结论
  ✔ fp107-token-not-presented.json       unsafe     退出码 1  只在获授时出示 token，写入时不带（FP107）
  ✔ fp108-renew-margin-below-skew.json   sound      退出码 0  续期提前量小于时钟偏差：只有提示 FP108，不改变结论
  ✔ fp108-masked-margin-zero.json        sound      退出码 0  提前量 0 且偏差 6000：FP108 被遮蔽，隔离后归因到 clock.skewMs
  ✔ opaque-fencing-check.json            unproven   退出码 3  资源端校验行为声明为 opaque（FP110）
  ✔ opaque-renewal.json                  unproven   退出码 3  持有者是否续期声明为 opaque（FP110）
  ✔ opaque-token-presentation.json       unproven   退出码 3  写入时是否带 token 声明为 opaque（FP110）
  ✔ unsafe-plus-opaque.json              unsafe     退出码 1  unsafe 与 opaque 并存：unsafe 优先（FP104 + FP110）
  ✔ multi-unsafe.json                    unsafe     退出码 1  三处叠加：FP104 / FP106 / FP107
20 个场景全过
退出码 0
```

## 6. 依赖清单与部署

| 类别 | 内容 |
|---|---|
| 运行时依赖 | **无**。`src/` 只用到 Node 内置的 `node:fs`（仅 `cli.mjs` 读策略文件） |
| 开发依赖 | **无**。测试用内置 `node:test` / `node:assert`，脚本用 `node:child_process` / `node:crypto` |
| Node 版本 | `>=20.6`（`package.json` 的 `engines`） |
| 平台 | macOS / Linux / Windows，全离线，无网络调用 |
| 部署方式 | 复制仓库即可用 `node bin/fencingproof.mjs`；或 `npm install -g .` 后直接 `fencingproof audit policy.json` |

CI 门禁用法：`fencingproof audit policy.json --quiet`——退出码 0 放行、1 阻断、3 要求人工确认（策略里有 `opaque` 或两层证据矛盾）、2 配置写错。`--format json` 便于流水线解析，`--format markdown` 可直接贴进评审单。

## 7. 测试与门禁

**65 个用例**（9 个测试文件：audit 11 / cli 8 / engine 10 / policy 6 / proof 5 / report 8 / rules 4 / verdict 5 / witness 8），全绿。`npm run gates` 依次跑七道门禁：

| 门禁 | 命令 | 验证什么 |
|---|---|---|
| ① 测试 | `npm test` | 65 个用例；含 20 份合法夹具 × 10 份非法夹具、15552 份策略网格不变量 |
| ② 规则同步 | `npm run sync` | 10 条规则码在 rules / witness / audit / README 四处一致；12 个模块依赖分层与 ARCHITECTURE.md 一致；9 条需夹具触发的规则码全部被 20 份合法夹具命中 |
| ③ README 对账 | `npm run check:readme` | 每个 `console` 块真跑逐字节比对（末行「退出码 N」与真实退出码一致）；用例数三向对齐（文档 = 静态 `test(` 计数 = 实跑 `# tests`）；sha256 证明检查不改项目树 |
| ④ 变异测试 | `npm run mutate` | 225 条源码变异（被杀 225 / 存活 0 / 指错 0）+ 15 条对账实验（漏检 0） |
| ⑤ 确定性压测 | `npm run stress` | 118 条命令 × 3 轮逐字节相同（比对 236 次）· 库级重跑 27 项一致 · 受控实验 5 项通过 |
| ⑥ 交叉核对 | `npm run crosscheck` | 独立参考求值器：语义向量 32/32 · 求值网格 32 × 48 = 1536 格逐字段一致 · 20 份夹具 13 条见证复核 · 15552 份策略网格无 `FP111` · 受控实验 5 项 |
| ⑦ 演示 | `npm run demo` | 20 个场景的「结论 + 退出码」全部符合预期 |

## 8. 设计取舍与已知边界

- **两层证据必须独立**：`proof.mjs` 不 import `engine.mjs`，`witness.mjs` 不 import `proof.mjs`；两层矛盾（证明说有问题却造不出见证、见证复现了违规但证明说 sound）一律 `FP111` 弃权，不冒充 `sound`。
- **半开区间 `[start, expiry)`**：`workMs == ttlMs` 时写入恰好落在到期时刻，租约已过期、需要续期；结构证明的边界（`workMs < ttlMs`）与求值器一致，否则两层证据会在边界上矛盾。
- **`warning` 不改变结论**：`FP106`（租约不覆盖操作）与 `FP108`（续期提前量不足）只说明可用性缺口；fencing 严格时陈旧写入仍会被拒绝，所以它们不把结论改成 `unsafe`。
- **`ttlMs` 下界是 2**：必须存在正的续期提前量（`0 <= renewMarginMs < ttlMs`），否则「准时续期」的场景不存在，`FP108` 无法归因。
- **复位必须落在合法域**：`defaultFor` 把数值默认值夹到该策略的合法范围（`renewMarginMs → ttlMs - 1`、`ttlMs → renewMarginMs + 1`），否则极小租约下受控实验会抛错。
- **场景参数不参与隔离**：`isolateDial` 保留 `lease.ttlMs` / `lease.workMs`，否则「操作超过租约、需要续期」的前提会被隔离抹掉。
- **故意不做的事**：不建模网络分区 / GC 暂停分布（由场景的暂停窗口代表）；不评纯性能问题；不读真实 Redis / etcd / ZooKeeper；不替用户决定「哪种锁实现是对的」。

## 9. 目录结构

```text
fencingproof/
├── bin/fencingproof.mjs        CLI 入口（捕获 UsageError / PolicyError → 退出码 2）
├── src/
│   ├── errors.mjs              UsageError / PolicyError（L0）
│   ├── rules.mjs               10 条规则码 + finding() 构造（L0）
│   ├── verdict.mjs             三值结论 / 退出码 / 严重度 / 证明状态合成（L0）
│   ├── version.mjs             版本号（L0）
│   ├── policy.mjs              策略校验与归一、dial 登记表（L1）
│   ├── engine.mjs              确定性租约求值器：4 种场景（L1）
│   ├── proof.mjs               结构证明：8 条义务 + OPAQUE-*（L2）
│   ├── witness.mjs             见证搜索：8 个专用探针 + 受控归因（L2）
│   ├── audit.mjs               审计编排 + 交叉核对（L3）
│   ├── report.mjs              文本 / JSON / Markdown 渲染（L4）
│   ├── cli.mjs                 参数解析、audit / rules / explain（L5）
│   └── index.mjs               公开导出（L6，63 个）
├── test/                       9 个测试文件，65 个用例
├── examples/
│   ├── demo.mjs                20 个场景的端到端演示
│   └── fixtures/               20 份合法夹具 + 10 份非法夹具
├── scripts/
│   ├── check-rules-sync.mjs    门禁②：规则 / 分层 / 夹具同步
│   ├── check-readme-commands.mjs 门禁③：README 对账
│   ├── mutate.mjs              门禁④：225 条变异 + 15 条对账实验
│   ├── stress.mjs              门禁⑤：确定性压测
│   └── crosscheck.mjs          门禁⑥：独立参考求值器对账
├── README.md
├── ARCHITECTURE.md             分层表 / 求值器语义 / 义务映射 / 归因
├── LICENSE                     MIT
└── package.json                零依赖，engines.node >= 20.6
```

## 10. 许可

MIT
