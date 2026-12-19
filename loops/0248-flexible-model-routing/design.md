# 0248 设计（Card 0：运行时证明）

## 设计摘要

本卡只做运行时证明，不实现路由内核。阅读已安装的 `pi-durable`
`generation.js`（`beforeRequest`/`beforeProviderRequest`/`afterResponse`/
`classify`/retry）与 MYOS `registry/session/delegate/models/run` 后，用
`tests/unit/routing-runtime.test.ts`（faux provider + 真实 Harness/SQLite，
无网络、无真实模型、无真实 auth，临时 HOME/MYOS_HOME，英文注释）证明或
证伪四件事：

1. 每次 provider attempt（初始、工具续调、重试）都经过一个可观测发送边界，
   且有唯一身份；
2. 被拒绝的预留能阻止 provider 请求发出（faux 调用计数不增）；
3. 成功/错误/可注入的 429 形状在边界之后可观测，可用于结算；
4. 重放/恢复不重复占用——本卡覆盖「已完成 store 重开零重发」，
   崩溃于请求飞行中的重复占用留待后续卡片。

已确认的源码事实（见 notes.md 证据）：durable `hooks.each` 吞掉 hook 抛错
并以 `extension_error` 上报后继续，因此 `beforeRequest` /
`beforeProviderRequest` 抛错不能拒绝请求；`beforeProviderRequest` 只在真实
provider 流内经 `onPayload` 触发，faux 流不调它（source-verified）。

返工后修正的边界划分（Reviewer P0）：一次 `Models.streamSimple`/
`completeSimple` 调用可能发出多次真实 HTTP 请求（`retryProviderRequest`
重发、`anthropic-messages` 的 strict-tool/thread 重发），故单个 durable
attempt 不能保证 per-request 记账。边界分两层：

1. 外层 durable attempt：包装 `Models.streamSimple`/`completeSimple`
   （`runtime.models` 每次访问即读该对象），逐次签发 `attempt-N`；
2. 内层 per-request：wrapper 经 `options.fetch` 注入 guarded fetch，
   逐条真实 HTTP 发送签发 `attempt-N/request-M` 并预留/检查；被拒时返
   回不可重试错误 Response 且不调用真实 transport。guarded fetch 强制
   `redirect: 'manual'`（3xx 视为拒绝/非预期响应、永不跟随，不允许
   307/308 在同次调用内重放 POST 绕过 guard）；每次请求在返回/重新
   抛出前记录 outcome/status/unknown，本地 deny 与上游响应严格区分。
   `options.fetch` 的透传链（`buildBaseOptions` + `applyAuth` 保留 +
   各 API 模块传给 SDK client）见 notes.md 源码核验。本维度的动态
   证明目前仅覆盖 `openai-completions`（429 → 内部重发、307/308 不
   跟随且 `retained=true`、发送后抛错 unknown 保留、status `0` unknown
   保留）；`bedrock` 显式拒绝自定义 fetch、
   WebSocket 不受 fetch 影响，均属不可证明。

结算/中断策略：终端事件先记 settlement 再转发；`completeSimple` reject
亦先记后抛；`aborted`/`deferred`/reject 均 `retained: true` 保守保留
占用（待 Card 5 对账）；外加任一 per-request outcome 为 unknown
（发送后抛错等不确定是否已发送/已计费的失败）也保留占用，即使后续
重试成功亦不释放；观测到的 307/308 `unexpected-redirect` 虽保留
observed status 且 `unknown:false`，但不能证明首个端点未计费，同样
`retained=true` 待后续对账/重置；status `0`（如 `Response.error()`）
视为不可观测，记 `unknown` 且 `retained=true`，不记为已知 `http`；
`fetchDeferred` 不属初始结算。

传输准入契约：有限额 route 只能使用已动态证明受守卫的 transport，
其余一律拒绝 offer（Card 2/4 实现准入校验）；未强制 `redirect:
'manual'` 或允许 transport 内部跟随重定向的实现视为未证明。不得以
per-child 记账声称 universal per-request enforcement。

## 改动模块/接口

- `tests/unit/routing-runtime.test.ts`（二轮返工：双层 wrapper、per-request
  守卫证明、redirect manual/3xx 不跟随、per-request outcome/unknown 保守
  保留、结算顺序/abort/deferred/拒绝精确计数；三轮 P1 小修：307/308
  分别断言 `retained=true`、status `0` 断言 `unknown` 且 `retained=true`；
  测试内 wrapper，不导出生产 API）；
- `loops/0248-flexible-model-routing/{goal,design,notes}.md`、`loops/index.md`
  一行（in-progress）；
- 既有未提交设计/计划文档 `docs/plan/flexible-model-routing.md`、
  `docs/plan/flexible-model-routing-phase1-plan.md` 已在 `第一阶段计划稿`
  纳入提交；返工不再改动。

不改 `src/`、`spec/`、默认配置。

## 回滚方式

删除 `tests/unit/routing-runtime.test.ts` 与本 loop 目录、恢复
`loops/index.md` 一行、放弃上述两份未提交文档的提交即可；无数据迁移，
无生产行为变更。

## Card 1-6 实施记录（2026-12-19）

- Card 1: `src/route-core/` 内核（types/policy/schedule/resolve/paths/index）。
- Card 2: `src/route-core/providers/`（DeepSeek 闲时、OpenRouter 免费配额）。
- Card 3: `governor.ts` + `sqlite-governor.ts`（SQLite 0600/WAL/原子预留）。
- Card 4: profile 绑定 + `src/harness/routing.ts` 适配器 + delegate 解析优先级。
- Card 5: durable dispatch（delegate 前景/后台、recipe、agent-impl、session 守卫）。
- Card 6: `myos route explain`、TUI `/routes`、费用区分、phase1 文档与收尾。

回滚：删除 optional 绑定恢复静态行为；账本独立文件，无迁移。

## Reviewer 返工（2026-12-19，独立 Reviewer BLOCK 全部 P0+P1）

- P0-1 配额 claim 复用：governor 对 dispatched/settled/retained 的同 id
  直接拒绝（仅 active 未 dispatched 可幂等复用）；wrapper 按 binding
  对象签发唯一 dispatch id（randomUUID），重建 binding 不再复用 req-1。
- P0-2 后台/守卫串扰：CLI 把解析后的 policy/state 路径持久化进 durable
  background input；后台 submit 在有限额 route 无可用守卫时 fail-closed；
  守卫按 scopeId（slot/job/run）+ ALS 隔离，主会话（main scope）不计入；
  成功/取消/错误/终态路径均 unregister（含关闭 governor）。
- P0-3 上游对账：观测按 resource（provider+account）+ 观测日作用域，
  有效用量 = 观测基线 + 观测后（seq > observedSeq）本地 claim；跨日过期、
  账号隔离；limit override 按 resource 存放。
- P0-4 首租约/重放顺序：preflight 只做结构化+静态校验；fresh 解析先
  claim first-request lease（输了则试下一候选）；绑定持久化
  decision/policyRev/firstRequestId，replay 复用并校验完整性；commit
  失败释放未用租约（releaseRoutingLease）。
- P0-5 花费边界：集中优先级（显式 model > 显式 tier > per-task/role
  route > tierRoute > 静态）；role model+route 恒为 concrete 胜出且不
  解析 route；configuredRoute 区分 unbound 与 exhausted（耗尽 fail-closed）；
  CLI 补 resolveTierRoute，recipe 补 tierRoute。
- P0-6 账号映射：decision 携带 providerId（已检查的物理注册），dispatch/
  replay/guard 按 providerId 匹配；多账号歧义仍拒绝。
- P1：pin 校验 route 成员与 transport 守卫；普通选择用实际模型 api 做
  admission；OpenRouter free 按 source/:free 模型语义判定；429 支持
  Retry-After HTTP date + reset + 去重 refresh；DeepSeek 折扣遵守 pack
  validUntil；explain 只读（不建账本）展示候选/quota/cooldown/reset/报价；
  policy 校验先校验再 normalize（discounts:[{}]/null candidate 给路径诊断）。

回滚：删除 optional 绑定恢复静态行为；账本 v2（observed_seq/day_key）
为原地迁移，无回收数据。

## Phase 1 收尾（用户批准收窄范围，2026-12-19）

架构复核结论：不再把跨崩溃/恢复与后台有限额作业的逐 HTTP 强制拦截证明作为
验收门槛；有限额后台/不安全恢复 fail-closed 拒绝并文档化；真实缺陷仍修。
本轮只修仍存在的真实缺陷，不为假设性崩溃/恢复边界加码：

- A1 后台/恢复：background submit+finalize 双拒有限额；session 在 scheduler
  resume 前 abort 未完成有限额 background 作业；delegate 通路无守卫 hook
  时有限额 decision 发送前拒绝；已完成 replay 保留。
- A2 配额对账：refresh 在 probe 前捕获 resource/重置日/seq 边界，apply 时
  保留未反映的 claims；过期 override 不复活；remaining-only（含 0）按同日
  limit/fallback 归一化。
- A3 重放兼容：无 route 请求保持旧 slot identity（逐字节一致），
  fingerprint 省略 requestedRoute 字段因而是新 digest，但存储的旧
  fingerprint 经 legacy fallback 校验仍可重放；interim 格式提供已验证
  旧格式查找；先读 stored binding 再做配置校验（工具路径 defer）；
  显式 route 改变不复用旧绑定；静态 replay 在角色移除后仍复用存储物理 ref。
- A4 租约补偿：release 仅 dispatched=0（governor 语义）；覆盖非抛错失败
  结果；preflight 纯（规划认领的租约即时释放）。
- A5 routed role 保留 roleDef.prompt；A6 健康按 resourceKey（account/key）一致；
- A7 费用 provenance：完整聚合 + 分项；provider 0 仍是 provider-reported；
  混合总额不整体标 provider；缺价 unknown；factor 一次；session delta 显式 0 证据。
- A8 Explain CLI/TUI 完整输出候选/配额/冷却重置/健康且只读；malformed policy
  给路径诊断（无 raw TypeError）。

## Second-round rework（2026-12-19，独立 Reviewer BLOCK 全部 P0+P1）

- P0-1：删除进程全局 activeRoutingScope，守卫按 durable ALS scope
  匹配、异 scope 发送 fail-closed；有限额 background route 在 submit
  前直接拒绝（不经注册派发），foreground/recipe 在 ALS span 内保留。
- P0-2：promote 时重验当前 RPM/日窗/quarantine 并排除自身，
  timestamp 重置为 dispatch 时间。
- P0-3：上游对账区分 sent/unsent，未发送 claims 仍叠加基线，
  daily-limit override 与 observation 同日过期。
- P0-4：preflight 只对结构化任务做 role 校验；生产 CLI runtime 由
  `createProductionDelegateRuntime` 共用；route 存在性在 reserve
  读 stored bindings 后只对 fresh 校验。
- P0-5：slotKey/fingerprint 含 req.route。
- P0-6：`routing.selectRoutePriority` 单一优先级函数（delegate 与
  recipe 共用）：显式 model > 显式 tier(tierRoute/静态) > per-task route
  > role/recipe route > tierRoute > 静态；耗尽 fail-closed。
- P1：unsent 释放仅 dispatched=0；费用只以 totalFromProvider 证据标
  provider-reported，缺价 unknown；explain 透传 candidates/health/reset；
  policy 先验后 normalize；真实续调/retry/交错/取消/重放/竞争等补测。

## Phase 1 收尾返工（2026-12-19，Reviewer PASS WITH REQUIRED FIXES）

不扩范围、不重引跨崩溃逐 HTTP 强制门槛：只修 3 个 P1 + 2 个 P2。

- P1-1：reconcile 仅在观测带 fresh usage（dailyUsed，或可归一化的
  dailyRemaining）时推进 usage 边界/observedSeq；limit-only 观测只更新
  limit 并保留 previous usage boundary，已计数发送不被抹掉。
- P1-2：delegate `withDecisionCosts` 对非 provider-reported 的 model
  usage 用 decision pricing/factor 算一次（catalog total 不再覆盖），
  provider 证据与 mixed 分项保留，缺价 unknown（catalog 0 不掩盖未知）。
- P1-3：`runBoundDelegateSlot` 在等待已有前台 submission 前读存储
  decision 与既有 submission 状态；有限额且未 settle（queued/placed）
  明确拒绝（零新 submit/wait，abort 子会话），已完成（done）与已结算
  失败（unanswered）replay 保留。这是 delegate 点拒绝，不是 resume 前
  abort，也不是跨崩溃逐 HTTP 证明。
- P2：A3 增加 fingerprint 与 alternate-key stored-binding lookup 断言；
  A6 断言 explain 实际 selected paid-offer；A7 以实际 delegate outcome
  测费用计算。
