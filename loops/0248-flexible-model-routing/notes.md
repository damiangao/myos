# 0248-flexible-model-routing — Card 0 记录

## 验证范围与基线

以 `ee169d3` 为基线。Card 0 只验证运行时边界，测试见 `tests/unit/routing-runtime.test.ts`。实现与复核记录从 Card 1 开始。下文的中间版本号用于区分各轮实验，公开提交已合并这些变更。

## 运行时证据（源码阅读）

- `pi-durable/dist/harness/generation.js`：`request` 阶段先跑
  `beforeRequest`（仅可替换 messages），随后
  `streamResponse` 调用 `runtime.models.streamSimple(...)`；
  终端消息经 `afterResponse` 后进入 `classify`（工具续调/回答/重试判定）；
  `retry` 阶段回到 `prepare` 且 `attempt+1`，工具续调经 `handOver`
  新建 generation（attempt 重置为 1）。
- `pi-durable/dist/harness/scheduler.js` 的 `hooks.each`：hook 抛错被
  catch 后以 `extension_error` 上报并继续（除非已 abort）。故
  `beforeRequest`/`beforeProviderRequest` 抛错无法拒绝请求；
  `beforeProviderRequest` 仅在真实 provider 流经 `onPayload` 时触发，
  faux 流不调用它。
- `pi-ai/dist/models.d.ts`：`Models.streamSimple` / `completeSimple` 为
  生成路径与直接调用的统一入口；`runtime.models` 每次访问读取
  `HarnessOptions.models`，故包装传入的 Models 对象即可拦截全部请求。
- 重试分类（`pi-ai/utils/retry.js`）：`429`/`rate limit`/
  `too many requests` 等可重试；MYOS `registry.ts` 的 `afterResponse`
  把地区拒绝归一为不可重试文本（fail-fast 保留）。

结论（待测试验证）：durable hooks 只能观测/改写，不能保证拒绝与按次
身份；transport wrapper（包装 `Models.streamSimple`/`completeSimple`）
为受支持边界。

### 返工：per-request 守卫的源码核验（Reviewer P0）

一次 `Models.streamSimple`/`completeSimple` 调用可能发出多次真实
provider 请求，故外层 durable attempt 不是 per-request 记账点。更低一层
的候选点是 `options.fetch` 注入：

- `pi-ai/dist/types.d.ts` 的 `ProviderRequestOptions.fetch` 注释为
  “provider HTTP 请求的可选 fetch 实现，默认 `globalThis.fetch`；不能
  注入自定义实现的适配器可以拒绝它；不影响 WebSocket 传输”。
- `pi-ai/dist/api/simple-options.js` 的 `buildBaseOptions` 把
  `options.fetch` 透传；`pi-ai/dist/models.js` 的 `applyAuth` 以
  `...providerOptions` 保留它（仅剔除 `transformHeaders`），故
  `Models.streamSimple(model, ctx, { fetch })` 能到达 API 层。
- 源码确认把 `options?.fetch` 传给 SDK client 的 API 模块：
  `openai-completions`（`createClient(..., options?.fetch, ...)` →
  `new OpenAI({ fetch })`）、`openai-responses`、`anthropic-messages`
  （同上模式）、`azure-openai-responses`、`google-generative-ai`
  （“Always pass fetch”）、`google-vertex`、`mistral-conversations`、
  `pi-messages`、`openai-codex-responses`、`google-interactions`、
  `llama-cpp-classify`。
- 内部重发路径：`openai-completions`/`openai-responses`/
  `anthropic-messages` 等以 SDK `maxRetries: 0` + `retryProviderRequest`
  （`options.maxRetries`）发送，每次重试都是一个新的 HTTP 请求；
  `anthropic-messages` 另有 strict-tool 400 降级重发与 thread 请求重发。
  因此注入的 fetch 是这些重发的唯一必经点，可逐条签发 request 身份。
- **无法证明/不支持**：`bedrock-converse-stream` 显式拒绝自定义 fetch
  （“Custom fetch is not supported by the Amazon Bedrock adapter”）；
  WebSocket 传输不受 fetch 影响（类型注释明示）；`cloudflare-ai-binding`
  实际以 `createAiBindingFetch(env.AI)` 作为 `options.fetch` 提供（见
  `pi-ai/dist/api/cloudflare-ai-binding.js`），架构上与其它
  `options.fetch` transport 一样可被 guard 拦截，但本环境无 Workers
  binding 运行时、尚未动态证明，保持未验证；`cloudflare`、图像/
  decision 类 API 模块未见 `options?.fetch`；faux 是非 HTTP 假 provider，
  根本不调 fetch（故其测试不能证 per-request）。
- 动态证明范围：本卡仅用真实 `openai-completions` API 模块 + fake fetch
  证明（429 → 内部重发）。其余“源码确认支持”的 transport **尚未**动态
  证明，不得声称 universal per-request enforcement。

**传输准入契约（供 Card 2/4 校验实现）**：有限额（limit）的 route 只能
使用已动态证明受守卫的 transport；未证明/不支持 fetch 注入的 transport
必须被拒绝（拒绝该 offer），或先补离线证明再准入。wrapper 注入 guarded
fetch 时若底层拒绝它（bedrock 类），同样视为不可证明，按拒绝处理。
本卡只把契约写入 design/notes，不实现准入校验。

守卫 transport 的发送契约（Reviewer 二轮复审收紧、三轮 P1 小修）：
guarded fetch 每次发送必须强制 `redirect: 'manual'`（合并进 init 并覆盖
Request input 的 redirect），不得默认跟随；观测到 3xx 视为拒绝/非预期
响应，不得跟随、不得在同一次 guard 调用内重放 POST（307/308 同源重定向
会绕过 guard、没有新 request id/reservation），以非可重试错误响应拒绝；
每次 HTTP 请求在返回/重新抛出前记录 outcome/status/unknown（本地 deny
与上游响应严格区分，传输抛错记为 unknown 且保守保留占用，即使后续
重试成功也不释放）。观测到的 307/308 虽然状态可观测（保留 observed
status，outcome=`unexpected-redirect`、`unknown:false`），但不能证明
首个端点没有计费，故 `rec.retained=true`，待后续对账/重置处理；
status `0`（例如 `Response.error()` 的无状态响应）视为不可观测，记
outcome=`unknown`、`unknown:true` 且 `retained=true`，不得记为已知
`http`。未强制 `redirect: 'manual'` 的 transport 视为不可证明，不得
进入有限额 route。

拒绝语义（原型发现）：guard 被拒时**不能裸抛**。OpenAI SDK 会把 fetch
抛错包装成可重试的 connection error，`retryProviderRequest` 随即重发
（原型实测：抛错 → 第 3 次发送仍到达真实 transport）。正确做法是返回
不可重试的错误 Response（如 403）且不调用真实 transport；测试已按此
证明（见下）。观测到的 3xx 重定向同属拒绝：同样返回不可重试错误
Response，永不跟随；其 observed status 只代表状态可见，不代表首个
端点未计费，占用仍 `retained=true` 待对账/重置。

## 待后续卡片验证

- 崩溃于请求飞行中的重复占用（恢复后不得重复预留/扣费）；
- 同一账号多客户端并发预留的恰好一个胜出（Card 3 governor）；
- wrapper 在生产接入点（registry/session）与直接调用
  （sideQuestion 等 completeSimple）的记账口径（Card 5）；
  其中 sideQuestion 的 `completeSimple` 与 compaction 的
  `completeSimple` 的记账/拒绝策略留待 Card 5 明确；未绑定（unbound）
  side question 是否进入路由同样待 Card 5 决定；
- `fetchDeferred` poll 的 HTTP 发送守卫（Card 5 必须验证项）；
- 除 `openai-completions` 外其余“源码确认支持”的 transport
  （anthropic-messages、openai-responses 等）的动态证明（Card 2/4
  准入前补齐）。

## 运行时结论（测试证明，返工后）

`tests/unit/routing-runtime.test.ts`（17 例，全绿）结论：**hooks 不可用；
双层 transport wrapper 可行（受守卫 transport 内）**：外层 Models 包装
是 durable attempt 边界，内层 guarded fetch 是 per-HTTP-request 边界。

### 外层（durable attempt）

- Attempt 身份：wrapper 每次 `streamSimple` 调用单调签发 `attempt-N`；
  初始请求与工具续调各一条（toolUse→stop），重试另起一条，互不相同。
  注意 durable 的 `attempt` 计数在工具续调时随新 generation 重置为 1，
  不能作全局身份，wrapper 的单调 id 才是。
- 拒绝（P2 收紧）：deny-all 时正好 1 条 attempt（`attempts.length === 1`），
  零 provider 调用；工具续调被拒时正好 2 条且续调未发；durable 重试被拒
  时正好 2 条且重试未发。本地 deny 不触发 durable 重试消耗。
- 结算顺序（P1）：终端事件（done/error）先记录 settlement，再向消费方
  转发；测试在消费循环里断言终端事件到达时 `settled` 已在。
  `completeSimple` 被拒（reject）时同样先记录 settlement 再向上抛。
- Abort/中断（P1）：abort 后 settle 为 `aborted` 且 `retained: true`——
  已发送未结算的占用保守保留、永不自动释放，待 Card 5 恢复对账决定
  释放还是冲正；干净终端（stop/toolUse）为 `retained: false`。
- Deferred（P1）：初始提交 settle 为 `deferred` 且 `retained: true`
  （占用保留至最终 fetch 结算）；`fetchDeferred` 直通 provider，不新签
  attempt，不属于 wrapper 初始结算。deferred poll 的 HTTP 发送是否同等
  受 guard 辖，列为 Card 5 必须验证项。

- 重放：已完成 store 重开零重发，新一轮为新 attempt；崩溃于请求飞行中
  的重复占用未覆盖（待后续卡片）。

### 内层（per-HTTP-request）

- 真实 `openai-completions` + fake 注入 fetch：一次 `streamSimple` 内
  429 触发内部重发，guard 拒掉第 2 次发送，真实 transport 发送次数保持
  1；guard 看到 2 次调用，request id 为 `attempt-1/request-1` 与
  `attempt-1/request-2`，唯一且挂在 attempt 下；`completeSimple` 全放行
  时 2 次发送同样逐条计数，且逐条记录 outcome/status：两次请求结果
  分别为 [429, 200]（outcome 均为 http）；本地 deny 记为 denied、
  status 为 null，与上游响应严格区分（测试已断言）。
- 重定向：guard 强制 `redirect: 'manual'`（fake fetch 内断言
  `init.redirect === 'manual'`）；307/308 不被跟随、转为不可重试拒绝，
  transport 只被调用 1 次，不产生第二次未预留发送/重发（307/308 各一例，
  分别断言 observed status、`unexpected-redirect`、`unknown:false` 且
  `retained=true`——状态可见不能证明首个端点未计费，待后续对账/重置）。
- 不确定结果：发送后传输抛错记为 network-error/unknown；SDK 重试拒绝事
  （200、stop）也不释放该占用，attempt 仍 `retained: true`（测试已断言）。
  status `0`（`Response.error()`）视为不可观测：记 outcome=`unknown`、
  `unknown:true`、status 为 null 且 `retained=true`，不记为已知 `http`
  （新增离线用例已断言）。

### Hooks 证伪（P2 收紧）

- `beforeProviderRequest` 触发次数断言为 **0**（精确值）。其“不触发”是
  source-verified（faux 流不经 `onPayload`，`scheduler.js` 的
  `hooks.each` 上报后继续），不是动态证明；精确计数使未来 runtime 若
  开始触发它也无法静默通过。

### 可观测 vs durable 结算

本卡的 `settled` 记录仅为**可观测**证据（内存内、随进程）：终端消息
的 stopReason/errorMessage 在边界可见，可用于后续结算决策。**durable
结算**（把占用/扣费落到持久 store、崩溃后可恢复）不在本卡范围，须由
governor/恢复逻辑实现（Card 5）；abort/中断时 `retained` 的保守保留
正是为 durable 结算留的对账输入。

受支持的 wrapper 方案轮廓（不改本卡范围，供后续卡片）：在 MYOS 传入
`Harness.open` 的 Models 对象外包一层 `streamSimple`/`completeSimple`
拦截（`runtime.models` 每次访问即读该对象）；外层签发 durable attempt
id 并在发送前向 governor 预留，拒绝时返回不可重试的本地错误消息（不入
重试）；内层经 `options.fetch` 注入 guarded fetch，逐条 HTTP 发送签发
request id 并预留/检查、强制 `redirect: 'manual'`（3xx 转为不可重试
拒绝、永不跟随），被拒时返回不可重试错误 Response 且不调真实
transport；每次请求在返回/重新抛出前记录 outcome/status/unknown，
unknown 与 unexpected-redirect（及 status `0` 的 unknown）均保守保留
占用，待对账/重置；`result()` 终端消息先记录 settlement 再向外发；
deferred poll 走 `fetchDeferred`，不属初始结算，poll 守卫待 Card 5。

## 验证记录

- 返工前：`node --test tests/unit/routing-runtime.test.ts`：6/6 通过
  （约 2.3s，含一次真实 2s 重试退避）。
- 返工后（Reviewer BLOCK 修复）：`node --test
  tests/unit/routing-runtime.test.ts`：14/14 通过（约 5.6s，含两次
  真实 2s 级重试退避；abort 一例 3 次重跑均通过）；`npm run typecheck`：
  退出 0；`npm run check:comments`：PASS（英文注释）。
- 二轮返工（复审 BLOCK 再修：redirect manual、per-request
  outcome/status/unknown、unknown 保守保留）：`node --test
  tests/unit/routing-runtime.test.ts`：16/16 通过（约 6s）；
  `npm run typecheck`：退出 0；`npm run check:comments`：PASS（英文注释）。
- 三轮小修（Reviewer P1：307/308 retained、status `0` unknown retained）：
  `node --test tests/unit/routing-runtime.test.ts`：17/17 通过（约 6s）；
  `npm run typecheck`：退出 0；`npm run check:comments`：PASS（英文注释）。
- 未跑真实网络/模型/auth；未改 `src/`、`spec/`、默认配置；未 push。
- Commit：见本次提交 hash（仅 Card 0 范围文件）。

## 未解风险

- 崩溃于请求飞行中的重复占用待后续卡片验证（与 governor 租约语义相关）。
- Wrapper 记账口径：host 直接调用（sideQuestion / compaction 的
  completeSimple）是否同等预留/拒绝策略，待 Card 5 决定；本卡 wrapper
  两者都拦截，但生产接入点策略未定。
- `beforeProviderRequest` 在真实 provider 流中仍是 source-verified
  语义（faux 流不触发）；若未来需要 payload 级校验，需另行证明其在
  真实流中的触发与拒绝语义。
- per-request 守卫目前仅动态证明 `openai-completions`；其余 transport
  在补证明前不得进入有限额 route（传输准入契约）。
- blanket 注入 guarded fetch 会使 bedrock 类适配器直接抛错；生产 wrapper
  必须按 transport 能力分策略注入，限额 route 遇拒绝即拒 offer。

## Card 1 record

- Files: `src/route-core/{types,policy,schedule,resolve,paths,index}.ts`,
  `tests/unit/routing-policy.test.ts`, `tests/unit/routing-resolve.test.ts`.
- Red: tests failed (module missing) before implementation.
- Green: `node --test tests/unit/routing-{policy,resolve}.test.ts` 22/22 pass;
  `npm run typecheck` exit 0; `npm run check:comments` PASS.
- Interfaces: `parsePolicy(yaml, capabilities?)`, `validatePolicy(raw, capabilities?)`
  (throws `PolicyValidationError` with path-specific `issues`), `loadPolicy(path)`,
  `resolveRoute(policy, name, {now, quota, health, availability, pinned?, guardedTransports?})`
  returns `Decision | NoCandidateResult` (never throws for no-candidate),
  `defaultPolicyPath/defaultStatePath(env)`, `PROVEN_GUARDED_TRANSPORTS=['openai-completions']`.
- Schedule semantics: a schedule describes its peak period; the named period
  is active outside peak (weekends/excluded holidays all day). Unknown calendars
  and expired calendars warn and treat the day as non-holiday (never as holiday).

## Card 2 record

- Files: `src/route-core/providers/{types,deepseek,openrouter}.ts`,
  `tests/unit/routing-providers.test.ts`.
- Red: module missing; composition test initially red on a test-side
  JSON-to-YAML hack, fixed to use the real yaml serializer.
- Green: 8/8 provider tests pass; typecheck exit 0.
- DeepSeek: UTC peak Mon-Fri [01:00,04:00) and [06:00,10:00), weekends and
  calendar-zone holidays off-peak factor 0.5; missing/expired calendar warns
  and counts as non-holiday; pack v1 validUntil 2026-12-31, policy overrides win.
- OpenRouter: 20 RPM / daily fallback 50, explicit policy override (incl. 1000)
  honored, nested `free_model_daily_requests` parsed from synthetic fixtures,
  malformed/absent observations yield no limit (never inferred 1000 or unlimited).
  No network code exists in the packs.

## Card 3 record

- Files: `src/route-core/{governor,sqlite-governor}.ts`,
  `tests/unit/routing-governor.test.ts`.
- Red: module missing. Green: 12/12 governor tests pass; typecheck exit 0.
- SQLite: 0600 file, 0700 directory, WAL, busy_timeout 5000, schema v1,
  short BEGIN IMMEDIATE transactions; resources keyed by
  provider/account-or-key-alias + limit; no keys/prompts/responses stored.
- Semantics: unique request id (idempotent reuse, cross-resource claims denied),
  idempotent settle, unsent releases, unknown retained, lease expiry releases
  only unsent while dispatched unknowns stay counted, 60s RPM sliding window,
  timezone daily reset, 429 quarantine (Retry-After/reset), separate health
  cooldowns, upstream reconciliation via max(local, upstream) with authoritative
  limit override (no double-count of in-flight), deduplicated async refresh.
- Contention: two real connections against one database race for the last slot;
  exactly one wins. No over-admission path found.

## Card 4 record

- Files: `src/harness/{profile,routing}.ts`, `src/harness/delegate.ts`
  (resolve/plan/outcome/plumbing only), `tests/unit/routing-bindings.test.ts`.
- Red: routing module missing. Green: 14/14 binding tests pass, plus
  delegate-structured/delegate-0286 regressions (38/38 combined); typecheck exit 0.
- Profile: `roles.<role>.route`, optional `profile.routing`
  {policyPath, statePath, accounts, tierRoutes}; route-only roles need no model;
  model+route emits a non-fatal `shadowed-route` warning at validation and a
  diagnostic at resolution (route never resolved/reserved in that case).
- Precedence: explicit model > explicit tier's tier route > per-item/role route
  > tier route > legacy concrete resolution. Configured route exhaustion fails
  closed with candidate reasons; unconfigured profiles load no policy and open
  no ledger (legacy tests unchanged).
- Adapter: lazy cached runtime, governor limits from policy (OpenRouter free
  fallbacks filled only when absent), injected credential availability (no real
  auth reads), same-provider alias ambiguity rejected unless host registrations
  are distinct, judge/judge_calibrate family check over every expanded
  candidate, explicit thinking validated against the selected model.
- `src/harness/routing.ts` also carries the production guarded-Models wrapper
  (Card 5 wiring uses it): per-HTTP-send governor reserve, redirect:'manual',
  3xx/status-0/429/5xx settlement, non-retryable 403 denial, unproven-transport
  refusal for limited offers.

## Card 5 record

- Files: `src/harness/{routing,delegate,session,background,run}.ts`,
  `src/runtime/agent-impl.ts`, `src/cli.ts`, `tests/unit/routing-dispatch.test.ts`.
- Red: dispatch tests failed (guarded wrapper missing; delegate events had no
  decision payload). Green: 8/8 dispatch tests pass.
- Per-request enforcement: production wrapper in `routing.ts` reserves in the
  governor before every HTTP send (counter lives on the binding, so tool
  continuations and retries mint distinct request ids), denies with a
  non-retryable 403 without touching the transport, settles before return
  (429 quarantine/5xx health/3xx + status-0 unknown retained), and refuses
  limited offers on unproven transports. A found bug (per-call counter reset
  reusing request ids) was fixed and regression-tested.
- Foreground delegate e2e (faux): physical model recorded, delegate event
  payload carries decision (route/offer/reasons/policyRev/factor); recipe
  node `with.route` resolves physical model + returns decision/policy_rev;
  exhausted configured route fails with zero provider calls.
- Replay: `planDelegateRequests` accepts a reuse resolver fed by a read-only
  peek commit in `reserveDelegateSlots`; stored decisions are reused verbatim
  even when fresh resolution fails, and bindings persist the decision.
  Waiting on an existing submission sends nothing and reserves nothing.
- Background: input/job/result carry decision + policy/state paths; submit
  phase reconstructs the governor and registers the binding until the
  terminal commit unregisters it.
- Unbound paths unchanged: wrapper passthrough when no binding matches;
  legacy delegate/recipe tests still pass (see full-suite run below).

## Card 6 record

- Files: `src/cli.ts` (`myos route explain`, delegate runtime routing wiring),
  `src/tui/{commands,interaction,chat}.ts` (read-only `/routes`),
  `tests/unit/routing-explain.test.ts`, `routing-cost.test.ts`,
  `docs/plan/flexible-model-routing-phase1.md`.
- Green: explain tests prove no ledger file is created, credentials are
  labeled unchecked, unknown routes fail explicitly; cost tests prove the
  factor applies once and missing price is unknown (never 0). `/model` kept.
- Explain uses `explainRoutingRoute` (policy load only, no governor open, no
  session, no network); CLI and TUI share `formatRouteExplain`.

## Final validation

- `node --test 'tests/unit/routing-*.test.ts'`: 88/88 pass.
- `npm run test:unit`: 769/769 pass (27.6s).
- `npm run test:spec`: 10/10 pass.
- `npm test`: 779/779 pass (28.1s, well under 5 minutes).
- `npm run typecheck`: exit 0. `npm run check:comments`: PASS.
- `npm run check`: exit 0. `git diff --check`: clean.
- Scope: only declared globs touched (`src/route-core/**`,
  `src/harness/{profile,routing,delegate,session,registry? no,background,run}.ts`
  — registry untouched, `src/runtime/agent-impl.ts`, `src/cli.ts`,
  `src/tui/**`, `tests/unit/routing-*.test.ts`, phase1 doc, loop records).
  No `spec/` changes, no package.json/lock changes, no real auth/config reads,
  no push. Runtime files: only test temp dirs (cleaned by OS tmp).
- Zero acceptance edits: no goal/design acceptance criteria were weakened;
  design.md updated only to record the implemented cards.

## Known limitations (documented in phase1 doc)

- fetchDeferred poll sends are not individually reserved (deferred submits
  settle as retained).
- Limited routes only on proven `openai-completions` transport; others refused.
- No main-session dynamic routing / auto mode; no Pi extension (Phase 2).
- Local ledger estimates only; external clients need upstream/429 backstop.

## Reviewer 返工记录（2026-12-19）

独立 Reviewer 对 Cards 1-6 结论为 BLOCK（6 项 P0 + 5 项 P1）。本轮先
在 loops/index.md 把 0248 从 closed reopen 为 in-progress，先补
`tests/unit/routing-rework.test.ts` 离线失败断言（9 例红：缺
`runWithRoutingScope` 导出即整体失败），再逐项修复转绿。

### 每项修复证据

- P0-1 claim 复用：`sqlite-governor.ts` reserve 对 settled/retained/
  dispatched 同 id 拒绝；`routing.ts` 按 binding 签发
  `randomUUID` dispatch id。测试 `routing-rework` 的 governor 三态拒绝
  与 wrapper 三次独立 dispatch 在 daily=2 下只发两次（dailyUsed=2）。
- P0-2 后台/串扰：`background.ts` register 在缺路径/账本失败时返回
  false，submit 对有限额 route fail-closed 并 commitTerminal；成功
  finalize 路径 unregister 并关闭 governor；`routing.ts` 以 scopeId +
  AsyncLocalStorage 隔离，session ask 标 main scope。测试：rework 的
  main 未计数/scoped 计数、background 注册 fail-closed/成功/清理。
- P0-3 上游对账：`sqlite-governor.ts` effectiveDaily = 基线（观测日）+
  seq 大于 observedSeq 的本地 claim。测试：49/50 只再通过一次、过期
  （次日）、账号隔离、DST（America/New_York 春季拨快）。
- P0-4 首租约：`routing.ts` resolveRoutingRoute claimFirstLease 循环
  （输了试下一候选，decision 带 firstRequestId/policyRev）；
  `delegate.ts` preflight 结构化+静态、reserve 对 fresh 租约做补偿
  释放、replay 校验 decision 完整性。测试：输租约选下一候选、两次
  新 dispatch 租约不同、preflight 不查动态配额而 planning fail-closed。
- P0-5 花费边界：`delegate.ts` 集中优先级 + roleShadowed +
  configuredRoute；CLI 补 resolveTierRoute/validateRequest/
  releaseRoutingLease；`agent-impl.ts` 补 tierRoute。测试：role 双配置
  无显式 model 也 concrete 胜出、显式 tier 不被 role 覆盖、legacy
  配置耗尽 fail-closed。
- P0-6 账号映射：decision.providerId 携带已检查物理注册，delegate/
  recipe/guard 按 providerId 分发与匹配。测试：双账号 distinct
  registration 的 providerId 正确、共享注册被拒绝。
- P1 准入/规则：`resolve.ts` pin 成员+transport 校验；适配器按实际
  `models.getModel(...).api` 做 admission；OpenRouter free 按
  source/:free 语义；`parseRetryAfterMs` 支持 HTTP date，429 settle
  带 resetAt 并触发去重 refresh；DeepSeek 折扣过 validUntil 后按原价。
  测试覆盖 pin、free 判定、429 date、DeepSeek 过期。
- P1 Explain/定价：explain 只读快照（文件不存在不建账本），展示按序
  候选（selected/skipped/remaining）、quota/cooldown/reset、报价；
  缺失价格标未知不按 0，估算与 provider cost 以 cost_source 区分。
  测试：explain 无副作用/候选/配额/cooldown。
- P1 校验：`policy.ts` normalize 前过滤畸形 discounts/candidates。
  测试：`discounts:[{}]` 与 null candidate 均抛 PolicyValidationError
  且带路径，不再 TypeError 崩溃。
- P1 验收证据：`routing-governor.test.ts` 新增 worker_threads +
  SharedArrayBuffer 栅栏真并发（只剩 1 名额恰好一胜）；dispatch 测试
  改为真实 delegate 前景路径（父 faux、子 guarded HTTP，只计子发送，
  不再两次 completeSimple 冒充）；两个 mock host 同输入同决策、
  crash/reopen、取消经 commitTerminal 清理（代码路径）等均有断言。

### 验证（实际输出）

- 红：`node --test tests/unit/routing-rework.test.ts` 先因缺
  `runWithRoutingScope` 导出整体失败（SyntaxError）。
- 绿：`node --test 'tests/unit/routing-*.test.ts'` 110/110 通过。
- `npm run test:unit` 791/791、`npm test` 801/801、
  `npm run test:spec` 10/10、`npm run typecheck` exit 0、
  `npm run check:comments` PASS、`npm run check` exit 0、
  `git diff --check` clean。
- 范围：仅已声明 globs（route-core、harness routing/delegate/session/
  background/run、runtime/agent-impl、cli、tests routing-*、loop 记录、
  phase1 文档未改内容）；无 spec/package 改动、无运行文件/密钥、
  未 push。改题 0 设计变更见 design.md 返工节。
- 模型/费用：全程离线 faux/合成 registry，无真实模型/真实 auth/联网，
  无费用发生。

### 剩余限制

- 后台子会话的守卫作用域靠 activeScope + ALS 尽力隔离；同一进程内
  两个后台子会话在 scheduler 交错时仍以 job scope 为准（文档化限制）。
- fetchDeferred poll 仍不在逐次预留内（Phase 1 既有限制不变）。
- 本地账本仍为本地估算，上游观测与 429 兜底。

## Second-round rework (Reviewer P0+P1 again, 2026-12-19)

独立 Reviewer 再次 BLOCK（6 项 P0 + 多项 P1）。本轮先把
`loops/index.md` 0248 从 closed reopen 为 in-progress，先补
`tests/unit/routing-rework2.test.ts` 失败断言（37 例），再逐项修复转绿。
返工原因：首租约可绕过当前窗口、上游对账丢未发送 claims、全局 scope 串扰、
CLI roleless 被拒、重放身份缺 route、优先级/费用来源/解释字段多处不一致，
以及验收测试多为 stub/发前耗尽而非真实续调与竞争。

### 每项修复证据

- P0-1 后台串扰/fail-open：`routing.ts` 删除进程全局 activeRoutingScope，
  bindingFor 只匹配同 ALS scope，未 scope 调用只匹配 unscoped binding，
  有界 span 在异 scope 模型上 fail-closed；`background.ts` 对有限额
  background route 直接拒绝（register 返回 false，真实 submit 阶段
  commitTerminal failed、零投递）；unlimited 后台不受影响。测试：rework2
  两 job 异账本互不串扰、unscoped main 不计数、scoped miss 零发送、
  真实 task submit fail-closed、含路径也拒绝。
- P0-2 首租约：`sqlite-governor.ts` promote 时原子重验当前 RPM/日窗与
  quarantine 并排除自身，timestamp 重置为 dispatch 时间（seq 推进）；
  测试 RPM=1 61s 场景、quarantine 场景、自身 slot 保留。
- P0-3 上游对账：effectiveDaily 区分 sent（已反映）/unsent（仍需叠加），
  limit override 与 observation 同日过期；测试 unsent 49/50、
  sent 反映、1000 override 次日回 50。
- P0-4 CLI roleless：`delegate.ts` preflight 只对结构化任务做 role 校验；
  `cli.ts` 抽出 `createProductionDelegateRuntime`（生产入口共用），
  validateRequest 对非结构化任务直接放行；preflight 不查当前 route
  存在性，reserve 先读 stored bindings 再只对 fresh 校验；测试生产
  runtime 有/无 tier binding 下 roleless 均通过、删除 route 的重放不被拒。
- P0-5 重放身份：`delegateSlotKey` 与 fingerprint 含 req.route；
  测试只改 route 则 slotKey/fingerprint 均不同。
- P0-6 优先级集中：`routing.selectRoutePriority` 单一函数，delegate 与
  recipe（agent-impl）共用；测试冲突矩阵、显式 tier 压 per-task/role、
  无 tierRoute 的显式 tier 静态、free 耗尽到 paid、耗尽 fail-closed、
  recipe 显式 node tier 压 with.route。
- P1 租赁补偿：governor 仅 dispatched=0 可 unsent 释放；delegate 前景
  failed、background commitTerminal/成功/取消、recipe finally 均释放；
  测试 dispatched/undispatched 释放与取消路径。
- P1 费用 provenance：`providerReportedCost` 只认 totalFromProvider；
  aggregate 保留 provider/estimated 分量、无成本为 unknown；缺价对已用
  tokens 为 unknown；测试 catalog/mixed/no-cost/缺价。
- P1 解释：CLI 与 TUI（cli routes）透传 candidates+health；snapshot 给
  resetAt（只读日重置）与 health；测试候选顺序、health 跳过 free、
  reset/健康/报价字段。
- P1 policy：数值 weekdays/windows 与畸形均给路径诊断不崩溃；测试。
- P1 验收：真实前景/Recipe 工具续调各 2 次 HTTP 发送并计数、retry/中断保留、
  interleaved 双 scope、取消、changed-quota 重放、refresh 去重、两 host
  同决策、DST 跨 transition、快照后竞争、真实 background task 拒绝。

### 验证（实际输出）

- 红：`node --test tests/unit/routing-rework2.test.ts` 首跑 7 例失败
  （promote 未重验、paid 回落未耗尽、DST 租约过期、background 误注册、
  续调未计数等均为新断言与旧行为差异）；`routing-*.test.ts` 另有
  upstream 发送语义与 background 注册两例需同步更新。
- 绿：`node --test 'tests/unit/routing-*.test.ts'` 147/147 通过；
  `npm run test:unit` 827/827、`npm test` 837/837、
  `npm run test:spec` 10/10、`npm run typecheck` exit 0、
  `npm run check:comments` PASS、`npm run check` exit 0、
  `git diff --check` clean。
- 范围：仅已声明 globs 与 runtime/impls tierExplicit（内部接口，非 spec）；
  无 spec/package 改动、无运行文件/密钥、未 push。改题 0 设计变更见
  design.md 第二轮节。
- 模型/费用：全程离线 faux/合成 registry，无真实模型/真实 auth/联网，
  无费用发生。

### 剩余限制（未验证/ Phase 1 明确不做）

- 有限额 background route 现为 fail-closed 拒绝：已在提交前升级前排队
  的有限额 job 需 drain/cancel，重启后不补派发（未单独动态验收）。
- fetchDeferred poll 仍不在逐次预留内；除 openai-completions 外的
  transport 仅拒绝准入，未动态证明 per-request。
- TUI `/routes` 走与 CLI 共用 formatter（已测），交互式终端渲染未验收。
- 本地账本仍为本地估算，上游观测与 429 兜底。
## Phase 1 收尾（用户批准收窄范围，2026-12-19）

用户已明确批准收窄 Phase 1 范围，架构复核结论为：不要求跨崩溃/恢复的逐
HTTP 强制证明；有限额 background/不安全恢复 fail-closed 拒绝并文档化；
Reviewer 转为验证产品行为与无虚假声明。本轮按任务卡 A1–A8 只修真实缺陷，
不改 spec/package/lock，不联网/真实模型/真实 auth，不 push。

### 每项修复证据（新增 tests/unit/routing-phase1-closeout.test.ts 14 例）

- A1：background finalize 新增有限额拒绝（零发送）；session 在
  `harness.resume()` 前 abort 未完成有限额 background 作业；delegate
  `withRouting` 无 hook 时有限额 decision 发送前抛错零 submit。测试：
  finalize 拒绝、no-hook 零 submit。
- A2：governor refresh 在 probe 前捕获 seq/重置日/resource，apply 用捕获
  边界；reconcile 同日作用域先验值，remaining-only（含 0）按同日 limit/
  fallback 归一化。测试：probe 中派发 A 后 49/50 基线下 B 被拒、过期
  1000 override 不复活、remaining 10→used 40 / remaining 0→耗尽。
- A3：无 route 时 slotKey 与旧格式逐字节一致，fingerprint 为新 digest
  但 legacy fingerprint 经 fallback 接受；interim 格式
  alternate key 已验证查找；工具路径 preflight
  defer 配置校验，reserve 先读 binding；静态 replay 复用存储物理 ref。
  测试：旧身份等式、route 改变身份不同、routed roleDef.prompt 保留、
  preflight 纯（租约即时释放）。
- A4：runDelegate 非抛错失败路径补 releaseLease；governor unsent 仅
  dispatched=0。测试：undispatched 释放、dispatched 保留。
- A6：routing 健康查询改 resourceKey，与 explain/写入一致。测试：
  key-scoped cooling 时生产解析与 explain 一致跳过 free。
- A7：withDecisionCosts 保留完整聚合 + provider/estimated 分项，混合不标
  provider；session deltaCost 显式 provider 0 证据；background finalize
  用 ledger 聚合优先。测试：provider 0、混合 0.07+0.05 分项、factor 一次、
  缺价 unknown。
- A8：explain 候选/配额/冷却/reset/健康完整输出且账本字节不变；malformed
  policy 路径诊断。测试：完整输出 + 字节不变 + discounts:[{}] 诊断。

### 验证（实际输出）

- `node --test 'tests/unit/routing-*.test.ts'`：161/161（首次组合运行出现
  1 例失败后重跑全绿，属既有 runtime 计时抖动，未改相关测试）。
- `npm run test:unit` 通过；`npm test` 852/852；`npm run test:spec` 10/10；
  `npm run typecheck` exit 0；`npm run check:comments` PASS；
  `npm run check` exit 0；`git diff --check` clean。
- 范围：src/route-core/sqlite-governor、src/harness/{routing,delegate,
  background,session}、tests/unit/routing-phase1-closeout.test.ts、
  phase1/plan/design/notes/index 文档；无 spec/package 改动、无运行文件/
  密钥、未 push。Commit hash 见本次提交。
- 模型/费用：全程离线 faux/合成 registry，无真实模型/真实 auth/联网，
  无费用发生。

### 未验证限制（不夸大）

- 中断的有限额 generation 跨崩溃逐 HTTP 守卫未证明：按收窄范围 fail-closed
  拒绝 + 文档化，不提供硬保证；已完成 replay 保留。
- 有限额 background 不支持（新建/finalize/resume 前均拒绝）；仅无配额
  background 受支持。
- fetchDeferred poll 不在逐次预留内；除 openai-completions 外 transport
  仅准入拒绝，未动态证明 per-request。
- TUI 交互终端渲染未验收；本地账本为本地估算，上游/429 兜底。

## Phase 1 收尾返工（Reviewer PASS WITH REQUIRED FIXES，2026-12-19）

先补失败断言再修。新增/强化 `tests/unit/routing-phase1-closeout.test.ts`
（现 21 例）。红阶段：P1-1（limit-only 观测后 used=49，B 被放行）、
P1-2（outcome cost=1.5 而非 0.75；catalog 0 时 cost=0 而非 unknown）、
P1-3（queued 有限额前台仍 ok）均失败，符合缺陷描述；另有 A3 fingerprint
测试自身先把「新 digest 与 legacy digest 不同」误写成逐字节相等，已按
真实语义修正（见下）。修后全绿。

### 每项修复（在收窄范围内，不重引跨崩溃逐 HTTP 门槛）

- P1-1 (`sqlite-governor.ts reconcileUpstream`)：只有携带 fresh usage
  （`dailyUsed`，或可归一化的 `dailyRemaining`）的观测才推进 usage
  边界/`observedSeq`；limit-only 只更新 limit，保留 previous usage
  boundary。回归：49/50 基线 + 已派发 A + `{dailyLimit:50}` 后 B 被拒。
- P1-2 (`delegate.ts withDecisionCosts`)：非 provider-reported 的 model
  usage 用 decision pricing/factor 算一次（catalog total 不再覆盖、
  `cost_estimated` 不再被抑制）；全 provider 证据（含显式 0）仍为
  provider；mixed 保留 provider/estimated 分项、总额不标 provider；
  缺价时 unknown（catalog 0 不掩盖）。实际 `runDelegate` outcome 测试：
  catalog 1.5 → cost 0.75/estimated；缺 output 价格 + catalog 0 →
  unknown；provider 2 保留；mixed 0.07+0.05 分项保留。
- P1-3 (`delegate.ts runBoundDelegateSlot`)：等待已有前台 submission 前
  读存储 decision（`plan.decision` 来自 stored binding）与既有 submission
  状态；有限额且未 settle（queued/placed）明确拒绝（`submits=0`、
  `waits=0`、abort 子会话，零新发送）；done/unanswered 已结算 replay 保留
  （done 仍 ok，unanswered 仍终端失败）；无配额照旧 resume。测试用与
  生产 hook 等价的 limited rt（带 `withRoutingDecision`），不再以
  no-hook 检查代替。`session.ts` resume 前只 abort 有限额 background
  任务（注释已写明前台不在此处置）。
- P2：A3 增加 fingerprint 语义断言（routeless 新 digest 与 legacy digest
  不同，但 legacy fingerprint 经 fallback 仍验过）与 alternate-key
  stored-binding lookup（`reserveDelegateSlots` 真实调用、零创建、复用
  id 42）；A6 断言 explain 的 `result.decision.offer` 与 candidates
  selected/skipped 及格式化输出均为 paid-offer；A7 改测实际 delegate
  outcome（见 P1-2）。

### 验证（实际输出）

- `node --test 'tests/unit/routing-*.test.ts'`：168/168。
- `npm run test:unit`：849/849；`npm run test:spec`：10/10；
  `npm test`：859/859；`npm run typecheck` exit 0；
  `npm run check:comments` PASS；`npm run check` exit 0；
  `git diff --check`（提交前见最终检查）clean。
- 范围：`src/route-core/sqlite-governor.ts`、`src/harness/{delegate,session}.ts`、
  `tests/unit/routing-phase1-closeout.test.ts` 以及 loop/design/notes 与
  plan/phase1 文档；`loops/index.md` 保持 closed（全绿）。无 spec/package/lock
  改动、无真实模型/auth/联网、未 push。Commit hash 见本次提交。
- 模型/费用：全程离线 faux/合成 registry，无真实模型/真实 auth/联网，
  无费用发生。

### 剩余限制（含本次收窄）

- P1-3 为 delegate 点拒绝：它阻止本轮 wait/submit 与之后的 scheduler
  续跑（abort 子会话），但不声明阻止 delegate 检查前 scheduler 已启动
  的跨崩溃发送；跨崩溃逐 HTTP 硬保证仍在 Phase 1 收窄范围外。
- 前台 P1-2 仅修 delegate 通路；background/run 的费用聚合语义未一并重写
  （background 有限额已拒绝，run 已单独给 `cost_estimated`）。
- 其余 Phase 1 限制不变：fetchDeferred poll 不逐次预留、有限额 route
  仅 openai-completions、TUI 终端渲染未验收、账本为本地估算。

## 架构复核升级（2026-12-19）

- 同一验收目标三轮修复后独立 Reviewer 仍 BLOCK；主会话按协作约定升级架构复核。
- 架构复核建议：接收取消原计划的无限额后台/中断恢复承诺（改为 fail-closed 拒绝有限额后台作业与不安全恢复），并完成配额状态机/对账/旧重放兼容/成本来源等 P0/P1 修复；该范围变更需用户明确批准。
- 已保留修复前的实现；loop 状态改回 in-progress，等待用户决定范围。

## Phase 1 最后小修（Reviewer 仅剩 P1+P2，2026-12-19）

不改范围：不改 spec/package/lock，不联网/真实模型/真实 auth，不 push。

- P1（`src/harness/delegate.ts`）：`conversationUsage` 保留
  `modelUsage`/`toolUsage` 两个 bucket 子账（合并 `cost.total`/
  `providerTotal`/`estimatedTotal` 语义不变）；`withDecisionCosts` 按
  bucket 分开定价——仅 non-provider model usage 套 decision
  价格×factor 一次，tool usage 保留自身实报/估算，model bucket 内
  自身 mixed 时保留 catalog 分项（tokens 不可按 provenance 拆分），
  缺价/无成本证据为 unknown。新增 2 例真实 `runDelegate` outcome
  断言：estimated model + estimated tool = $0.80（$0.75+$0.05，非
  $0.90）；provider-reported tool + estimated model = $0.80，
  `cost_estimated` $0.75。
- P2（`tests/unit/routing-phase1-closeout.test.ts`）：A3 标题/注释
  改为 slotKey 逐字节 legacy、fingerprint 为新 digest + legacy
  fallback（与断言/design 一致）。

### 验证（实际输出）

- `node --test 'tests/unit/routing-*.test.ts'`：170/170（较上轮 168
  新增 2 例）；`npm test`：861/861（较上轮 859 新增 2 例）；
  `npm run test:spec`：10/10；`npm run typecheck` exit 0；
  `npm run check:comments` PASS；`npm run check` exit 0；
  `git diff --check` clean。
- 范围：`src/harness/delegate.ts`、
  `tests/unit/routing-phase1-closeout.test.ts`、本 notes；无
  spec/package/lock 改动。Commit hash 见本次提交。

### 剩余风险

- 仅修 delegate 前台通路；background/run 的费用聚合语义未一并重写
 （前轮已记录的限制不变）。
- model bucket 内自身 mixed（部分 provider、部分估算同一 bucket）
 时仍保留 catalog 估算分项，tokens 不可拆分故未重定价。
