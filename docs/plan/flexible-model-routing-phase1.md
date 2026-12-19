# Agent 模型路由 Phase 1（实施记录）

> 状态：已实施（opt-in）。主会话保持固定模型；只有显式绑定 route 的
> delegate / recipe 节点（以及**无配额**的 background delegate）才进入路由。
> 2026-12-19
>
> **用户已批准的收窄范围（2026-12-19，架构复核后）**：不再把“跨崩溃/恢复、
> 后台有限额作业的逐 HTTP 强制拦截证明”作为验收门槛。配额账本按产品语义为
> 本地共享、原子预留/结算、429/上游兜底、保守估算；有限额 background 作业
> 与中断的有限额 generation 明确 **fail-closed 拒绝**，不提供硬保证。已完成
> 作业的 replay 保留。

## 交付内容

- 共享内核 `src/route-core/`：策略 schema/严格校验（路径级诊断、确定性
  `policyRev`）、schedule/calendar 求值、纯函数 `resolveRoute`（注入时钟/
  配额/健康/可用性/pin，结构化 skip/select 原因）、宿主中立路径、provider
  规则包（DeepSeek 闲时、OpenRouter 免费配额）、SQLite 配额治理
  （账号作用域、原子预留/结算、租约、滑动 RPM、时区 daily、429 隔离、
  健康冷却、上游对账）。
- MYOS 适配器 `src/harness/routing.ts`：profile 绑定
  （`roles.<role>.route`、`routing.{policyPath,statePath,accounts,tierRoutes}`、
  recipe `with.route`）、优先级（显式 model/thinking > 显式 tier/其 tier route
  > role/recipe route > tier route > 静态解析）、judge 族别展开校验、
  同 provider 多账号歧义拒绝、逐请求 guarded fetch 记账。
- Durable 接入：delegate 前景、**无配额 background**、recipe 节点选择物理模型，
  记录可选 decision 元数据（route/offer/account/reasons/policyRev/有效价格因子）；
  **有限额 background 在 submit 与 finalize 两个 phase 均 fail-closed 拒绝**
  （零发送），session 在 scheduler resume 前先 abort 未完成的有限额 background
  作业；有限额 decision 若没有 per-request 守卫 hook 也在发送前拒绝。
  outcome.model 与 durable 设置保持物理模型；delegate 费用对非
  provider-reported 的 model usage 用 decision pricing/factor 算一次（不被
  目录价 total 覆盖），provider 证据与 mixed 分项保留，缺价格为未知而非 0。
- 解释与收尾：`myos route explain <name> [--at ISO]`（惰性加载、无副作用、
  不预留/不联网/不建会话/不读真实凭据、凭据未检查明确标注）、TUI 只读
  `/routes`（与 CLI 共用 formatter）、保留 `/model`。

## 关键接口位置

- 内核：`src/route-core/{types,policy,schedule,resolve,paths,governor,sqlite-governor,index}.ts`
- 规则包：`src/route-core/providers/{types,deepseek,openrouter}.ts`
- 适配器：`src/harness/routing.ts`
  （`resolveRoutingRoute`、`explainRoutingRoute`、`wrapModelsWithRouting`、
  `estimateCostFromDecision`、`formatRouteExplain`）
- 绑定：`src/harness/profile.ts`、`src/harness/delegate.ts`
  （`resolveDelegateRoute`、`planDelegateRequests`）
- 分发：`src/harness/{session,background,run}.ts`、`src/runtime/agent-impl.ts`、`src/cli.ts`

## 传输准入（Card 0 边界）

有限额 route 仅允许已动态证明可注入 guarded fetch 的 transport
（当前：`openai-completions`）。其余 transport（bedrock、WebSocket 等）在
`resolveRoute`/适配器层被拒绝并给出原因，不得声称未证明 transport 的
per-request enforcement。守卫强制 `redirect:'manual'`，3xx 不跟随且保留占用；
unknown/状态 0 结算保留；结算先记后转发。MYOS 现有 region-denial
fail-fast 归一化保持不变。

## 回滚方式

删除 optional 绑定（`roles.*.route`、`routing`、`with.route`）即恢复静态
行为；账本从不被未配置 profile 打开。若需完全移除，回滚本分支的 feature
提交即可，无数据迁移（账本为独立 SQLite 文件）。

## 剩余限制（Phase 1 不做）

- **有限额 background route 不支持**：新建、重启进入 finalize、以及 resume 前
  未完成的有限额 background 作业一律 fail-closed 拒绝（零发送）；只有无配额
  background delegate 受支持。文档中不声称有限额后台受支持。
- **中断的有限额 generation 不提供跨崩溃硬保证**：有限额前台已有
  submission 若未 settle（queued/placed），在 delegate 重放点
  （`runBoundDelegateSlot`，读存储 decision 与 submission 状态）明确拒绝、
  零新 submit/wait 并 abort 子会话；已 settle 的 replay（done/unanswered）
  保留并复用存储决策。这不是 resume 前 abort，也不阻止 delegate 检查前
  scheduler 已启动的发送；跨崩溃逐 HTTP 硬保证未证明。
- 本地账本无法观测不合作客户端/其他设备消耗（产品语义，见 v2 §5.3）；
  UI 数字为本地估算，上游配额观测与 429 兜底。
- 主会话动态路由/自动模式未实现（主会话保持固定 Astra 路径）。
- Pi 扩展（Phase 2）未实现；内核与账本格式已就绪供其独立消费。
- 自动失败切换（durable retry 换候选）只在已证明的 guarded transport 内
  以逐请求预留/隔离形式生效；跨候选自动切换未实现。
- `fetchDeferred` poll 的 HTTP 守卫：deferred 提交本身已结算保留，poll
  发送尚未逐次预留（Card 0 遗留项，Phase 1 文档化限制）。
- 本地账本无法观测不合作客户端/其他设备消耗；上游配额观测与 429 兜底，
  UI 数字为本地估算。
- 免费端点数据条款：敏感任务须显式接受才绑定 free 候选（产品默认未定）。

## 验收证据

Phase 1 收尾（2026-12-19，收窄范围）：`node --test 'tests/unit/routing-*.test.ts'`
168/168（收尾返工后）、`npm run test:unit` 849/849、`npm run test:spec` 10/10、
`npm test` 859/859、`npm run typecheck` exit 0、`npm run check:comments` PASS、
`npm run check` exit 0。离线回归 `tests/unit/routing-phase1-closeout.test.ts`
现 21 例（含返工新增 7 例），覆盖配额对账竞态/过期/remaining-only/limit-only、
旧重放身份（含 fingerprint 与 alternate-key binding lookup）与角色 prompt、
租约补偿、key 作用域健康、实际 delegate outcome 费用（decision factor 一次、
catalog 0 不掩盖未知、provider/mixed 分项）、explain 完整只读输出与 malformed
policy 诊断、有限额 background finalize 拒绝、无守卫 limited decision 拒绝与
中断有限额前台 submission 拒绝/已完成 replay 保留。未验证限制见上文“剩余限制”，
不夸大覆盖。
详见 `loops/0248-flexible-model-routing/notes.md` 与 `loops/index.md`（状态行）。
