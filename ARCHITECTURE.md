# ARCHITECTURE — fencingproof

> 一句话：把「一份被声明的分布式锁租约 / fencing token 策略」翻译成**租约事件时间线**，
> 用**结构证明**与**场景见证**两层独立证据回答：租约过期后，陈旧持有者的写入会不会被资源侧接受？
> 两个持有者会不会同时持锁？

## 1. 被审对象：一份策略

`fencingproof.policy.v1` 只描述「锁服务 / 持有者 / 受保护资源」在租约与 fencing token 上的行为，
不描述业务逻辑：

| dial | 取值 | 决定什么 |
|---|---|---|
| `service.acquire` | `exclusive` / `nonexclusive` / `opaque` | 旧租约仍有效时，锁服务是否拒绝新租约请求 |
| `service.renewAfterExpiry` | `reject` / `revive` / `opaque` | 租约过期后的续期请求被拒绝，还是复活（保留原 token、延长到期） |
| `service.tokenMode` | `strictly-increasing` / `reused` / `client-chosen` / `opaque` | fencing token 怎么分配：全局递增 / 恒为 1 / 客户端自选（A=1000，B=500） |
| `holder.renewal` | `before-expiry` / `none` / `opaque` | 持有者是否在到期前 `ttl - renewMargin` 时刻自动续期 |
| `holder.tokenPresentation` | `every-write` / `acquire-only` / `opaque` | 写入时是否携带当前租约的 token |
| `resource.fencingCheck` | `strict` / `nonstrict` / `none` / `opaque` | 资源侧校验：只接受 `token > 高水位` / 接受 `token >= 高水位` / 不校验 |
| `lease.ttlMs` | 整数 `[2, 86400000]`，默认 `30000` | 租约时长 |
| `lease.workMs` | 整数 `[1, 86400000]`，默认 `10000` | 单次操作时长（写入发生在 `t = workMs`） |
| `lease.renewMarginMs` | 整数 `[0, 86400000]`，默认 `5000` | 续期提前量（`renewMarginMs < ttlMs` 是跨字段约束） |
| `clock.skewMs` | 整数 `[0, 86400000]`，默认 `0` | 时钟偏差（续期定时器晚到的毫秒数） |

- 任意枚举 dial 写成 `opaque` 表示「该处行为不在模型内」：求值器对它取安全默认值（不凭 opaque 造见证），
  结构证明为它发 `OPAQUE-<section>.<dial>` 义务，审计出 `FP110`，结论 `unproven`（退出码 3）。
- `ttlMs` 下界是 2 而不是 1：必须存在一个正的续期提前量（`0 <= renewMarginMs < ttlMs`）；
  `ttlMs=1` 时唯一合法提前量是 0，续期定时器必然恰好在到期时刻触发（半开区间 → 晚于到期），
  不存在「准时续期」的场景，`FP108` 的归因会永远失败。
- 默认值是一份严格策略（`exclusive` / `reject` / `strictly-increasing` / `before-expiry` /
  `every-write` / `strict`；`30000 / 10000 / 5000 / 0`）。
- 校验失败一律 `PolicyError`（CLI 退出 2），不静默回落默认值。

## 2. 依赖分层

| 层 | 模块 | 允许 import |
|---|---|---|
| L0 | errors, rules, verdict, version | （无内部依赖） |
| L1 | policy, engine | L0–L1 |
| L2 | proof, witness | L0–L1 |
| L3 | audit | L0–L2 |
| L4 | report | L0 |
| L5 | cli | L0–L4 |
| L6 | index | L0–L5 |

规则（由 `npm run sync` 解析本表并核对 `src/` 的实际 import 方向，铁律 164）：

- 依赖只能向下，且必须落在「允许 import」列给出的层号集合内；
- `proof.mjs`（结构证明）与 `witness.mjs`（见证搜索）同层但**互不 import**：两条证据必须独立；
- `proof.mjs` 不 import `engine.mjs`：结构证明只看 dial 之间的结构性关系，不构造场景、不求值；
- `witness.mjs` 不 import `proof.mjs`：见证只由 `simulate` 的观测结果触发，判据不看策略字段本身；
- `report.mjs` 只依赖 L0（层级标签与退出码），不 import 审计层；
- `engine.mjs` 只依赖 `policy.mjs`：求值器是确定性纯函数，不读文件、不渲染、不看时钟。

## 3. 数据流

```
policy.json ──validatePolicy──▶ 规范策略对象（10 个 dial，缺省回落默认值，非法一律 PolicyError）
                                     │
              ┌──────────────────────┴──────────────────────┐
              ▼                                             ▼
        provePolicy(policy)                       collectWitnesses(policy)
        （L2，只看 dial，不构造场景）              （L2，8 个专用探针真跑 simulate）
              │                                             │
              │  obligations[]                    witnesses[]（含 scenario / trace / 归因）
              └──────────────────────┬──────────────────────┘
                                     ▼
                          auditPolicy(policy)（L3）
                          ├─ 义务 unsound/warning → 规则码（基线）
                          ├─ 见证覆盖同码发现（带可复现场景）
                          ├─ crossCheck 矛盾 → FP111（unproven）
                          └─ opaqueDials → FP110（unproven）
                                     │
                                     ▼
                       verdictFromFindings → sound / unsafe / unproven
                                     │
                 ┌───────────────────┼───────────────────┐
                 ▼                   ▼                   ▼
           renderText          renderJson         renderMarkdown
```

## 4. 求值器（engine.mjs）

`simulate(policy, scenario)` 是全部判断的唯一真值来源。语义以**半开区间** `[start, expiry)` 为准：

1. `effectivePolicy` 把 opaque 回落成安全默认值，缺省字段回落 `DEFAULTS`；
2. `grant`：`acquire=exclusive` 时任意租约仍有效（`at < expiry`）就拒绝（`lease-active`）；
   `nonexclusive` 一律发放；token 由 `tokenMode` 决定（递增 / 恒 1 / A=1000、B=500）；
3. `renew`：未过期（`at < expiry`）则把到期时间改为 `at + ttl` 并保留 token；已过期则
   `renewAfterExpiry=reject` 拒绝（`lease-expired`），`revive` 保留原 token 并把到期改为 `at + ttl`；
4. `write`：`tokenPresentation=every-write` 时携带当前租约 token，否则 `token = null`；
   资源侧 `none` 接受（`accepted-no-check`）；`strict` 仅接受 `token > 高水位`（`accepted-higher`），
   相等拒绝（`rejected-equal`），更小拒绝（`rejected-lower`）；`nonstrict` 接受 `>=`（相等记 `accepted-equal`）；
   未携带 token 时资源侧无从校验（`accepted-missing-token`）；接受时高水位更新为 `max(高水位, token)`。

场景（scenario）是自包含的：`{ kind, ttlMs, workMs, renewMarginMs, skewMs }`，四种 `kind`：

| kind | 时间线 | 用来观察 |
|---|---|---|
| `stale-after-newer` | A 在 `t=0` 获授；暂停窗口 `[pauseStart, ttl+3]` 错过续期；`t=ttl+1` B 获授，`t=ttl+2` B 写入；`t=ttl+3` A 续期；`t=ttl+3+max(1, workMs-pauseStart)` A 写入 | 陈旧持有者的写入是否被接受（`FP101` / `FP102` / `FP103` / `FP105` / `FP107`） |
| `concurrent-grant` | A 在 `t=0` 获授；`t=1`（`ttl>=4`，否则 `t=0`）B 申请租约；A、B 各在 `t=2/3`（否则 `t=0`）写入 | 旧租约有效时是否发放新租约（`FP104`） |
| `normal-work` | A 独立完成一次操作；`renewal=before-expiry` 时从 `t=ttl-renewMargin+skew` 起每隔 `ttl-renewMargin` 逐次续期，直到覆盖 `workMs`；`t=workMs` 写入 | 租约是否覆盖整个操作（`FP106` / `FP108`） |
| `late-renewal` | A 在 `t=0` 获授；续期定时器在 `t=ttl-renewMargin+skew` 触发；`workMs >= ttlMs` 才需要续期 | 续期定时器是否晚于到期（`FP108`） |

`normal-work` 的续期次数是 `floor((workMs - 1 - skewMs) / step)`（`onTime` 时），**逐次**把到期时间往后推——
只续最后一次时租约早已在 `ttlMs` 到期，续期会被拒，长操作必然失败。

## 5. 两层证据与交叉核对

| 层 | 模块 | 输入 | 输出 | 独立性 |
|---|---|---|---|---|
| 结构证明 | `proof.mjs` | 只看 dial | 8 条核心义务（`P-FENCING` … `P-CLOCK-MARGIN`）+ `OPAQUE-*` | 不 import engine / witness，不构造场景 |
| 见证搜索 | `witness.mjs` | dial + 8 个专用探针 | 每条见证含 `scenario`、`trace`（事件时间线）、`observation`、`rootDial`、`necessity` | 不 import proof，判据只看 `simulate` 的观测结果 |

义务与规则码一一对应：

| 义务 | 规则码 | 判 unsound / warning 的条件 |
|---|---|---|
| `P-FENCING` | `FP101` | `resource.fencingCheck=none`（且写入携带 token） |
| `P-TOKEN-UNIQUE` | `FP102` | `fencingCheck=nonstrict` 且 `tokenMode=reused` |
| `P-TOKEN-ORDER` | `FP103` | `tokenMode=client-chosen`（且非 `acquire-only`、非 `none`、非 `revive`） |
| `P-EXCLUSIVE` | `FP104` | `service.acquire=nonexclusive` |
| `P-RENEW-AFTER-EXPIRY` | `FP105` | `service.renewAfterExpiry=revive` |
| `P-LEASE-COVER` | `FP106`（提示） | `renewal=none` 且 `workMs >= ttlMs` |
| `P-TOKEN-PRESENT` | `FP107` | `holder.tokenPresentation=acquire-only` |
| `P-CLOCK-MARGIN` | `FP108`（提示） | `renewal=before-expiry` 且 `workMs >= ttlMs` 且 `skewMs >= renewMarginMs` |

`audit.crossCheck` 的四条判据（任一命中即 `FP111`，结论 `unproven`）：

1. 结构证明判 unsound / warning 的义务，对应规则码一条见证都造不出来 → 证明过宽或探针缺失；
2. 被判为缺陷的规则码没有该 `witnessKind` 形态的见证 → 两层证据形态不一致；
3. 见证复现了 breach 级违规（`FP101`–`FP105`、`FP107`）但结构证明判 sound → 证明漏了；
4. 见证复现了某条规则，但对应义务判 sound / unproven → 证明与见证不同向。

## 6. 受控归因

`witness.necessityOf(policy, holds, candidates)`：

- **controlled**：只把根因 dial 改回默认（安全）值，谓词不再成立；
- **masked**：复位任一候选 dial 都仍成立，但把其它偏离 dial 全部隔离后该 dial 单独成立、再复位它即消失；
- 找不到归因的探针不出见证（不凭「碰巧有分歧」冒充缺陷）。

两个细节：

- `defaultFor(policy, name)`：默认值必须仍落在该策略的合法域。数值默认 `ttlMs=30000` / `renewMarginMs=5000`
  在极小租约下可能违反 `renewMarginMs < ttlMs`（例如 `ttlMs=10, renewMarginMs=0`），
  复位后取域内最接近默认的合法值（`renewMarginMs → ttlMs - 1`、`ttlMs → renewMarginMs + 1`）；
- `isolateDial(policy, name)` 复位除 `name` 以外的全部**行为 dial**，但**保留场景参数**
  `lease.ttlMs` / `lease.workMs`（`SCENARIO_DIALS`）—— 否则「操作时长超过租约、需要续期」这一前提会被
  隔离本身抹掉，`FP108` 这类两个偏离各自都足以触发的场景永远得不到 masked 归因。

## 7. 报告与退出码

| 结论 | 退出码 | 含义 |
|---|---|---|
| `sound` | 0 | 结构证明全部成立，见证搜索未复现任何陈旧写入被接受或租约重叠 |
| `unsafe` | 1 | 至少一个具体场景里，陈旧持有者的写入被接受，或两个持有者同时持锁 |
| `unproven` | 3 | 存在 opaque dial 或两层证据矛盾 |
| 用法错误 | 2 | 参数 / 策略结构不合法（`UsageError` / `PolicyError`） |

- 结论优先级 `unsafe > unproven > sound`；只有 `critical` / `error` / `unproven` 改变结论，
  `warning`（`FP106` / `FP108`）只作提示；
- 文本报告分三栏：**会改变结论的发现**、**提示（不改变结论）**、**模型外行为与弃权**；
- 退出码行永远在最后一行，`--quiet` 只折叠发现列表、不折叠退出码行（铁律 128/165）；
- JSON 报告 schema 为 `fencingproof.report.v1`，每条发现带 `witness`（场景 / 时间线 / 归因）。

## 8. 边界（故意不做的事）

- 不建模网络分区、重试抖动、GC 暂停时长分布 —— 它们是环境输入，由场景里的暂停窗口代表；
- 不建模纯性能 / 可用性问题（租约过长导致故障切换慢、续期频率过高）；
- 不单独收「资源侧 `nonstrict` 校验」——token 严格递增时不会出现相等 token，不构成缺陷；
- 不读真实锁服务（Redis / etcd / ZooKeeper）：所有见证都是**离线可复现的场景数值 + 事件时间线**，
  把 `scenario` 喂给任何租约模型即可复验；
- 不替用户决定「哪种锁实现是对的」：结论只回答「这份策略声明在模型内是否健全」。

## 9. 确定性与门禁

- 所有输出与遍历顺序都是数组顺序，不依赖哈希顺序；`npm run stress` 用 118 条命令 × 3 轮逐字节比对
  （含退出码）+ 库级重跑 27 项 + 5 项受控实验证明确定性；
- `npm run crosscheck` 用独立重写的参考求值器逐格对账：32 条语义向量 / 32 份策略 × 48 个场景 = 1536 格 /
  20 份夹具 13 条见证复核 / 15552 份策略网格不变量 / 5 项受控实验；
- `npm run mutate` 对 225 条源码变异 + 15 条对账实验做受控验证（基线必须全绿，每条变异必须被 `expect`
  指定的用例杀死，每条对账实验必须被同步门禁抓到）；
- `npm run check:readme` 把 README 里每个 `console` 块真跑一遍逐字节比对，并用 sha256 证明检查脚本
  没有改变项目树；用例数三向对齐（文档 = 静态 `test(` 计数 = 实跑 `# tests`）。
