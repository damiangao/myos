# Agent 模型路由策略（草案 v2，产品视角）

> 这是早期设计记录。实际行为见 [MYOS 实施说明](./flexible-model-routing-phase1.md)、[Pi 扩展说明](./flexible-model-routing-phase2.md) 和[配置示例](../../examples/model-routing/README.md)。Pi 独立运行，不共享 MYOS 配额。早期列出的免费 Ember 端点已下线，不适用于当前配置。
> 2026-12-18

## 1. 产品问题与用户价值

用户的模型使用环境天然是动态的：同一类任务在不同时间、不同渠道上的价格、免费额度、限流和可用性不同；免费额度和折扣又常常是**账号级**的，会被用户的所有 agent、所有进程一起消耗。静态地给每个 agent 绑定一个模型，会让用户陷入两难：要么一直用贵/慢的稳定模型，要么手动盯着时间和额度切换。

产品要提供的能力是：

- **agent 配置绑定策略，而不是绑定模型**：每个角色/会话声明一条 route，运行时按规则选出具体 offer。
- **自动利用价格与可用性窗口**：如闲时半价、免费额度未用尽时优先免费，额度耗尽后按策略回落。
- **可控且可解释**：候选列表即花费边界；不静默升级；每次选择都能说明原因；用户随时可以 pin 到具体模型。
- **跨宿主一致**：MYOS 内置该能力；Pi 扩展作为独立宿主使用同一套路由内核。用户同时使用多个宿主、多个进程或多个工作区时，不会因为各自为政而重复消耗同一份账号配额。

当前三种常用模型只是初始预设，不是产品硬编码：

- **Astra 6.3**：质量档，用于主会话、Planner、Reviewer；无时段折扣，通常不参与省钱路由。
- **Ember**：Worker/Scout/Researcher 常用；OpenRouter 有付费 `meta/muse-ember:floor` 和 `meta/muse-ember-1.1:free`。免费端点 $0 但限流，且可用性会变化，数据条款可能与付费不同。
- **DeepSeek Flash**：官方时段定价（2026-12-18 核对）：周一至周五 UTC 01:00–04:00、06:00–10:00 为峰时（中国法定节假日除外），其余时间、周末和节假日全天闲时半价。

关键判断：**价格、限流、折扣、数据条款属于具体的 provider offer 和账号资源，不属于模型家族，也不属于某个宿主或某台机器。**

## 2. 产品原则

1. **声明式策略，宿主执行**：路由由确定性规则的宿主代码计算，不让 LLM 决定自己用哪个模型；额度、时段、预算等硬约束不能交给模型判断。
2. **候选列表就是花费边界**：一个 route 只可能在显式列出的 candidates 里选。没有任何候选可用时失败并解释原因，绝不静默换到未声明的模型或更贵模型。
3. **每个 turn 粘住，只在轮次边界重新决策**：一次用户轮、一个委派子会话、一个 recipe 节点内不因工具调用反复换模型，避免 prompt cache 失效和上下文不一致；新的 turn 开始时重新评估。失败重试是唯一例外（见 §6）。
4. **配额是账号级共享资源**：产品按 provider 账号而不是按进程/应用/工作区建模配额；同一账号下的所有参与客户端通过统一的配额治理契约协调。共享不是环境特例，而是产品语义（详见 §5）。
5. **宿主解耦**：路由内核、策略 schema、provider 规则和配额治理不依赖 MYOS 私有目录或 Pi 的实现细节；MYOS 和 Pi 扩展是同一能力的两个独立消费者。
6. **规则与数据分离**：策略文件不写密钥；凭据由各宿主解析；价格/限额/日历等规则数据带版本，可由 provider 预设提供并允许用户覆盖。
7. **不确定时保守**：未知价格按原价、过期日历按非节假日、未知配额不假设免费无限；上游实际扣费和 429 是最终权威。

非目标（首版不做）：

- 不做全局成本最优求解器，也不内置「哪个模型更便宜」的猜测；候选顺序由 route 明写。
- 不做按任务质量/难度的自动模型评测路由；这与时段/配额/健康路由正交。
- 不做跨机器强一致配额账本；本地只保证参与客户端之间的协调，跨机器/外部客户端靠上游配额接口与 429 兜底。
- 不自动启用 DeepSeek；只有显式写进 route 的候选才会被用到。
- 不放宽 judge 异族约束：judge / judge_calibrate 首版保持显式具体模型；若将来参与路由，必须对 route 的所有候选检查族别。

## 3. 产品概念与数据模型

- **Account（账号）**：用户在一个 provider 下的账号/凭据身份，例如 `openrouter-main`、`deepseek-main`。一个用户可以有多个账号。政策文件只引用账号别名，不保存密钥；宿主负责把别名解析为凭据。
- **Offer**：一个具体可调用的模型入口：`provider`、`account`、`model`、默认 `thinking`、价格（可能带折扣）、可选配额引用。
- **Schedule**：带 IANA 时区和假日日历的命名时段规则，例如 `deepseek-offpeak`。
- **Limit**：账号级资源约束，例如免费模型请求配额。Limit 挂在账号/凭据范围上，可被多个 offer 引用（例如同一账号下所有 `:free` 模型共享同一份每日额度）；作用域（account 或 key）由 provider 规则声明。
- **Route**：命名路由，包含有序候选列表；每个候选引用 offer，并可选 `when` 条件。解析时取第一个条件成立且资源可用的候选。
- **Binding**：角色/档位/recipe 节点到 route 的绑定，写在宿主配置里。
- **Decision**：解析结果 `{ route, offer, provider, account, model, thinking, reasons[], priceFactor, policyRev }`。
- **Provider rule pack（provider 规则包）**：内置/可更新的数据与适配器，描述某 provider 的计费日历、价格修正、配额来源与限额语义。引擎本身不含 provider 专用逻辑。

共享核心接口（伪代码）：

```ts
type ResolveInput = {
  now: Date;                         // injectable clock for tests
  quota: QuotaSnapshot;              // account-scoped snapshot
  health: HealthSnapshot;            // per offer/account short-term health
  pinned?: { offer: string; thinking?: string };
};

resolveRoute(policy: Policy, routeName: string, input: ResolveInput): Decision | NoCandidateError;
```

`resolveRoute` 是纯函数；网络探测、账本读写由配额治理层完成。

## 4. 策略文件（产品默认位置 + schema 草案）

默认使用宿主中立的配置位置（如 `$XDG_CONFIG_HOME/model-router/policy.yaml`，可由每个宿主配置覆盖），不写死某个产品的私有目录。MYOS 可以在自己的配置里引用/加载它，Pi 扩展也可以独立读取它；两者不需要知道对方的存在。

```yaml
version: 1
timezone: Asia/Shanghai

accounts:
  openrouter-main: { provider: openrouter }
  deepseek-main: { provider: deepseek }
  nexus-main: { provider: nexus-codex }

calendars:
  cn-2026:
    # Calendar timezone; unknown or expired calendars parse as "not a holiday"
    # with a warning, never as a holiday.
    holidays: ["2026-01-01", "2026-01-02", "2026-02-16"]

schedules:
  deepseek-offpeak:
    timezone: UTC
    peak:
      weekdays: [Mon, Tue, Wed, Thu, Fri]
      windows: ["01:00-04:00", "06:00-10:00"]
      holidaysExcluded: cn-2026
    # Outside peak (including weekends and holidays all day) is active.

limits:
  openrouter-free:
    account: openrouter-main
    scope: account        # account | key, depending on the provider
    type: request-quota
    rpm: 20
    daily: 50             # 50 or 1000 after >= $10 credits; keep in sync with the account
    dailyResetTimezone: UTC
    source: openrouter-key   # optional upstream quota adapter
    on429: quarantine-until-reset

offers:
  astra:
    provider: nexus-codex
    account: nexus-main
    model: gpt-6.3-astra
    thinking: low
  astra-high:
    provider: nexus-codex
    account: nexus-main
    model: gpt-6.3-astra
    thinking: high
  ember-free:
    provider: openrouter
    account: openrouter-main
    model: meta/muse-ember-1.1:free
    thinking: max
    limit: openrouter-free
    price: { input: 0, output: 0 }
  ember-paid:
    provider: openrouter
    account: openrouter-main
    model: meta/muse-ember:floor
    thinking: max
    price: { input: 0.10, output: 0.50 }
  deepseek-flash:
    provider: deepseek
    account: deepseek-main
    model: deepseek-flash
    thinking: max
    price: { input: 0.30, output: 1.20, cacheRead: 0.006 }
    discounts:
      - when: { schedule: deepseek-offpeak }
        factor: 0.5

routes:
  worker:
    candidates:
      - { use: ember-free }
      - { use: deepseek-flash, when: { schedule: deepseek-offpeak } }
      - { use: ember-paid }
  scout: { extends: worker }
  researcher: { extends: worker }
  strong:
    candidates: [{ use: astra }]
  planner:
    candidates: [{ use: astra-high }]
  reviewer:
    candidates: [{ use: astra-high }]
```

说明：

- 候选条件首版保持少量内置谓词，可读、可测试：`schedule`、offer 自带的 `limit`/health 自动检查；后续可扩展 `budget`、`taskClass` 等。不引入脚本表达式。
- `when` 不成立则跳过候选，不算错误；全部候选不可用时返回 `no-available-candidate`，列出每个候选的跳过原因。
- 候选顺序是用户可配置的策略，不自动按价格排序。按 pi-ai 目录价，Ember 1.1 付费约 $0.07/$0.35、DeepSeek Flash 闲时约 $0.15/$0.60；DeepSeek 闲时不一定更便宜，哪条优先由用户决定。
- provider 规则包提供开箱即用的预设（如 DeepSeek 官方时段表、OpenRouter 免费配额读取器）；用户可以在策略里覆盖价格/限额/日历。规则数据带版本和有效期，过期给出警告并按最保守口径处理。
- 免费候选是否长期存在取决于上游；免费不可用或额度耗尽时自然落到下一个候选，不需要预先假设它永远存在。
- 策略校验在加载时报告具体问题（未知 offer/limit/schedule/account、候选为空、thinking 不支持、extends 循环），默认拒绝该 route，不静默忽略。

宿主绑定示例：

- MYOS：profile 的 `roles` 支持 `route` 字段（例如 `worker: { route: worker }`），与现有 `model` 共存；显式 `model` / `thinking` 仍覆盖 route。`tiers`、recipe 节点同样可引用 route。
- Pi：扩展为每个 route 注册虚拟模型 `route/<name>`（见 §7），`subagents.agentOverrides.<role>.model` 写 `route/worker` 等；显式 thinking 档位优先并裁剪到支持范围。

## 5. 配额治理：账号级共享，而不是环境的特例

这是 v2 的核心修订。配额不是一个文件、一个进程或一个应用的私事，而是 **provider 账号下所有请求共享的资源**：

- 同一个账号可能被同一宿主的多个进程、多个子代理、多个 worktree 同时使用；同一台机器上的另一个宿主（例如 Pi 扩展）也可能使用同一账号；外部工具甚至在另一台设备上使用同一个 key。
- 产品必须明确自己的保证边界，而不是假设「只有我在用这个账号」。

### 5.1 抽象与作用域

- 配额资源用 `account`（或 provider 声明的 key 作用域）+ `limit` 名称标识；路由决策按账号取快照。
- 权威归属在 provider：当 provider 提供配额查询接口（例如 OpenRouter `/api/v1/key` 的 `free_model_daily_requests`）或响应头/429 信息时，以它校正本地账本；本地账本是预留与估算层，不宣称比 provider 更准。
- 同一账号的不同客户端只要接入同一配额治理实现、引用同一账号记录和同一状态存储，就会共享同一份账本；这是**产品契约**，不依赖“恰好 MYOS 和 Pi 装在一起”。

### 5.2 治理接口与实现

```ts
interface QuotaGovernor {
  reserve(account: string, limit: string, requestId: string, now: Date): Reservation;
  settle(reservation: Reservation, outcome: RequestOutcome): void;
  snapshot(account: string, limit: string, now: Date): QuotaSnapshot;
  quarantine(account: string, limit: string, until: Date, reason: string): void;
}
```

- 默认实现：用户级、账号作用域的本地 SQLite（WAL，busy timeout）或等价的原子存储；状态位置在 XDG 数据目录下、权限 0600、可由宿主配置覆盖；只存账号别名、计数、时间戳、预留/健康状态，不存密钥或 prompt。
- 原子「预留 → 结算」：请求发送前在锁/事务内检查并预留一个名额；响应后结算。进程崩溃遗留的 in-flight 预留按 TTL 过期回收。
- 计数：RPM 用 60 秒滑动窗口（已结算 + in-flight）；每日额度按配置时区重置；每日上限优先来自 provider 配额源，取不到时用配置值。失败请求按上游实际行为保守处理：明确 429/网络失败/5xx 释放预留并记录；是否占每日额度不确定时不释放。
- 429：记录 `Retry-After`/重置时间，隔离对应 limit 至重置/冷却结束；触发一次后台配额刷新。
- 健康状态与配额分开：offer 级短冷却（网络/5xx/overloaded）与配额耗尽（等到重置）语义不同。

### 5.3 保证边界与跨宿主协作

- **能保证**：所有接入同一 governor、同一账号记录的本地客户端不会因为彼此并发而超额消耗——包括 MYOS 的多进程/子代理、Pi 扩展，或未来其他使用同一内核的宿主。
- **不能保证**：不合作的客户端、另一台设备上的同一账号、provider 修改额度或计费规则。对这些情况产品通过上游配额源、429/响应头、适当安全余量和保守降级兜底；UI 把本地剩余额度标注为「本地估算」，不把它包装成全局真相。
- **实现耦合**：MYOS 与 Pi 扩展各自独立使用同一路由内核/协议即可共享账号账本（相同账号别名 + 相同状态位置）；它们不互相 import，也不读对方的私有配置文件。若用户只安装其中一个，单独工作正常。
- **可选集中模式**（后续）：如果需要在同一台机器上约束所有不合作的客户端，可把 governor 暴露为本地 Unix socket / 本地代理服务，作为明确的产品模式；首版不强制 daemon，不把它作为前提。
- **状态路径与测试隔离**：路径由宿主配置/环境变量覆盖；测试使用临时目录和注入时钟，不污染真实账号账本。

## 6. 决策时机、粘性与失败切换

统一「派发单元」：一次用户消息触发的 turn、一个 delegate 子会话、一个 recipe 节点。

1. **新 turn 开始**（Pi `reason === "user"`；MYOS 新用户轮/新子会话/新节点）：运行 `resolveRoute`，使用当前时间、账号配额快照、健康状态，记录 Decision。
2. **同一 turn 内的继续请求**（工具结果后的 `continuation`、子会话内工具循环）：**粘住**已选 offer，不重新评估，保留 prompt cache、thinking 签名和上下文一致性。
3. **失败重试**（Pi `reason === "retry"`，且失败请求没有产生已接受的 assistant 内容）：仅当错误属于可重试类别（429/402 额度、5xx/overloaded、网络超时）时，按同一 route 尝试下一个健康且额度可用的候选；把失败 offer 标为短期冷却/配额耗尽，新候选粘住本 turn 剩余部分。认证失败、参数错误、上下文溢出、地区拒绝等不静默换模型：地区拒绝保持 fail-fast 语义。
4. **MYOS v1 说明**：MYOS 现有 durable 生成路径没有暴露逐次重试换模型的钩子，首版覆盖「新 turn/子会话解析 + 记录 + 手动切换」；自动失败切换待确认 pi-durable 重试接口后接入，语义与 Pi 相同。
5. **显式覆盖**：`/model provider/model` 固定 pin，后续 turn 不再被路由改写，直到 `/route auto` 或选择 route；delegate 的显式 `model` 只影响该次子任务。选择 `route/<name>` 表示启用策略。Pin 与当前 route 状态随会话持久化。
6. **跨时段边界**：按请求开始时间判定并记录；不因执行中跨过峰谷边界中途换模型。账单以 provider 实际结算为准，估算标注为估算。
7. **主会话**：若主会话档位绑定 route，在新用户轮开始时解析；同一轮内不切换。首版可让主会话继续固定 Astra，只让 delegate/recipe 角色参与路由，减少对现有 session 行为的扰动。

## 7. 宿主集成

### 7.1 共享内核

- 纯 TypeScript 核心：策略加载/校验、schedule/calendar 计算、route 解析、provider 规则包接口、QuotaGovernor 接口与默认实现。无 provider SDK、无宿主目录假设、无 UI 依赖。
- 适配器只做三件事：把宿主凭据/账号映射到策略里的 account；把决策落到宿主的模型调用；把事件/usage/response 回传给 governor 和可观测层。
- 策略/决策/状态 schema 有版本号；内核升级保持向后兼容，策略错误显式报告。

### 7.2 MYOS

- 新增路由模块：`resolveDelegateRoute`/`resolveTier` 在派发前调用解析器，把返回的具体 `ModelRef + thinking` 交给现有子会话创建路径；未绑定 route 的 profile 行为完全不变。
- 所有 MYOS 进程/子代理/后台任务/recipe 节点共享账号配额治理；同一账号的并发委派在发送前原子预留，只有抢到免费名额的请求走 free，其余立即走下一候选。
- 子会话实际物理模型仍记在 `outcome.model`/durable 记录中；事件/stream 额外记录 `route`、`offer`、`reasons`、`policyRev`、`priceFactor`。
- 费用估算使用路由携带的有效价格/折扣因子（目录价格无法表达闲时半价和 `:floor` 价格），区分估算与 provider 实际返回 cost。
- 命令：`myos route explain <route> [--at <iso>]`、TUI `/routes` / `/route`（查看当前决策/配额/健康，切换 pin/auto）。
- judge 校验：judge 与其对照的 agent route 候选集合需保持异族；跨族 route 用于 judge 对照配置时校验失败或明确警告。

### 7.3 Pi 扩展

Pi 已有 `registerVirtualModel`（`docs/virtual-models.md`）：虚拟模型在每次请求前由 `route(request, ctx)` 决定物理 `{model, thinkingLevel}`；会话记录选择，assistant 消息记录物理模型，恢复/压缩/分叉都能工作。正好作为独立适配器：

- 扩展读取自己配置的策略文件（默认与 MYOS 相同的宿主中立位置，也可独立指定），为每个 route 注册 `route/<name>` 虚拟模型。它不依赖 MYOS 是否安装。
- `route(request, ctx)`：
  - `reason === "user"`：注入当前时间 + 账号配额快照调用共享 `resolveRoute`，`ctx.modelRegistry.find(provider, model)` 取物理模型；返回 `{ model, thinkingLevel, state: { route, offer, thinking, policyRev } }`。
  - `continuation`：使用 previous/state 上的 offer，保持粘性。
  - `retry`：按 §6 分类错误并切换；失败 offer 隔离。
  - `direct`（压缩/旁问等非 agent 循环调用）：用 route 默认候选或 previous，不触发新用户轮决策。
- 响应观测：在 `after_provider_response`（状态码、rate-limit 头、`Retry-After`）和消息/usage 事件里回传 governor；`route()` 内不做同步网络检查阻塞首 token；OpenRouter 配额在启动/后台刷新并缓存，429/headers 覆盖缓存（复用 `src/decision/openrouter-protocol.ts` 对 `free_model_daily_requests` 嵌套对象解析的经验）。
- 候选模型不存在或 provider 无凭据时跳过候选；全部不可用时报清晰错误（列出候选与原因）。
- UI：Pi footer 显示虚拟选择 → 物理模型；扩展状态行/命令补充原因与配额，例如 `worker → ember-free (free 37/50)`、`worker → deepseek-flash (off-peak -50%)`。提供 `/routes`。

### 7.4 两个客户端的产品关系

- MYOS 与 Pi 扩展都是共享内核的独立消费者；可以各自单独使用，也可以由用户把它们的策略文件和账号记录指向同一份配置/状态，从而共享路由规则和账号配额账本。共享是配置出来的产品能力，不是环境硬编码。
- 两者对同一策略、同一账号状态、同一注入时钟应解析出相同的 Decision；这是共享核心的验收项。
- 其他宿主未来可以复用内核；如果某宿主不想接入核心，则只能依赖 provider 上游配额信号，这是明确的产品边界。

## 8. Provider 规则包与费用

- **Provider 规则包**把 provider 特有知识从引擎中分离出来：
  - 计费日历与折扣：如 DeepSeek 官方时段规则（含日历有效期与过期告警）；用户可覆盖。
  - 配额来源与语义：如 OpenRouter 免费模型配额（RPM/RPD、账号档位、`/api/v1/key` 字段解析、响应头/429）。账号实际值以 provider 为准，配置值只是兜底。
  - 价格修正：目录价格缺失或需要覆盖的模型（如 `:floor` 后缀、免费促销、提供商加价）。
  - 数据条款/隐私标记：如免费端点的日志/训练差异，供 route 决定是否允许免费候选用于敏感工作。
- **费用可解释**：Decision 带有效价格/折扣因子；UI/事件记录估算费用与 provider 返回的实际 usage/cost，并明确标注差异。pi-ai 目录价格可能显示 `:floor` 为 $0 或缺少闲时半价，不能直接当真；账单对账是最终依据。
- **未知规则保守**：没有规则/规则过期时按原价、不假设折扣；日历过期警告并按非节假日处理（可能在节假日少算折扣，但不会错误假设半价）。
- 当前三种模型（Astra/Ember/DeepSeek）作为首批内置预设；新增 provider 或新促销应可通过更新规则数据/策略完成，不需要改路由内核。

## 9. 产品体验与可观测性

- **默认可用，进阶可控**：内置预设覆盖常见 provider（如 DeepSeek 闲时、OpenRouter free 配额）；用户只需选择/确认 route 与账号即可，不必手写时段表。策略编辑后校验并预览 `explain` 结果再生效。
- **可解释**：每次决策记录结构化 reasons，例如 `selected: ember-free (quota ok)`、`skipped: ember-free (daily quota 50/50)`、`selected: deepseek-flash (schedule deepseek-offpeak)`、`failover: ember-free 429 → ember-paid`。session/事件保存，支持复盘。
- **透明度**：显示当前模型 + 选择原因 + 本地账号配额估算（并注明本地估算的边界）；付费回落时温和提示；没有候选可用时给出可操作错误（哪个条件不满足/额度何时重置）。
- **手动控制**：pin 到具体模型、切换 route/auto、`/routes` 查看各 route 当前可用性与最近决策；pin 和 route 随会话恢复。
- **安全**：策略与账本不存密钥、prompt、原始响应；配额探测不记录 key/响应正文；状态文件权限 0600。
- **不静默消费**：付费候选必须在 route 中显式声明；免费候选的数据条款差异需用户显式接受才绑定到敏感任务。

## 10. 边界与风险

- **外部消耗与跨设备**：本地账本无法观测不合作客户端/其他设备的消耗；依赖上游配额源与 429/响应头兜底，并保留安全余量；UI 不承诺本地数字等于全局剩余额度。
- **并发预留**：原子预留避免本地并发争抢；如果上游配额比本地配置更紧，立即 429 → 隔离并回落下一候选，不重试同一免费 offer。
- **免费端点数据条款**：`meta/muse-ember-1.1:free` 等可能有日志/训练差异；不默认绑定给敏感仓库，按 route/candidate 显式选择。
- **日历过期/规则变更**：过期日历按非节假日处理并警告；规则数据可更新；用户配置可覆盖。
- **provider 差异**：同名模型走不同 provider 的价格/限流/折扣不同；offer 绑定具体 provider 与 account，不按 model id 合并。
- **地区限制**：OpenRouter 经 HK 出口被拒是已知问题；显式地区拒绝 fail-fast，不自动换模型掩盖。
- **judge 独立性**：judge 与 agent 的族别校验考虑 route 的全部候选，而不仅主候选。
- **凭据/账号**：账号别名由宿主解析到凭据；策略和状态只记别名；同一 provider 多个账号分别建资源记录。

## 11. 落地步骤与验收

**阶段 1：共享内核 + provider 预设 + 配额治理 + MYOS**

1. `route-core`：策略 schema/加载/校验、schedules/calendars/limits/offers/routes/extends、注入时钟的 `resolveRoute`；provider 规则包接口与首批预设（DeepSeek 闲时、OpenRouter free 配额、价格覆盖）。
2. `QuotaGovernor` 默认本地实现：账号作用域状态、原子预留/结算、RPM/每日窗口、429 冷却、in-flight 过期、后台上游配额刷新接口。
3. MYOS 接入：delegate/role/recipe 绑定 route，派发前解析并记录 Decision；`myos route explain`；未绑定 route 的 profile 行为不变。
4. 单测：时段边界（UTC 00:59/01:00/04:00/06:00/10:00）、周末、节假日缺失/命中；RPM/每日/并发预留/崩溃恢复；候选顺序与全部不可用；thinking 校验；judge 族别校验；过期日历保守行为；未知规则不假设折扣。

**阶段 2：Pi 扩展**

1. 读取同一套内核与策略格式，注册虚拟模型 `route/<name>`；实现 user/continuation/retry/direct 语义。
2. 接响应钩子回传 governor；提供 `/routes` 解释与状态查看；配置与状态路径独立可配，不依赖 MYOS 目录。
3. 验收：MYOS 与 Pi 在相同策略/账号状态/时钟下解析出相同 Decision；并发进程（含两个宿主指向同一账号）不超额消耗本地账号配额；429 只触发一次回落并隔离；没有候选时显式报错；会话恢复后 pin/粘性保留。

**阶段 3（后续，不在首版承诺）**

- MYOS 接入 pi-durable 重试钩子实现自动失败切换。
- 可选的本地 governor 服务/本地代理模式（约束不合作客户端）。
- 跨设备同步/对账、预算守卫联动、更细的任务/角色路由谓词、按实测质量调整预设顺序。

## 12. 需要确认的产品选择

1. **默认预设的候选顺序**：例如 `ember-free → DeepSeek（仅闲时）→ ember-paid` 还是 `ember-free → ember-paid → DeepSeek（仅闲时）`。内核不预设，由默认规则包/用户策略决定。
2. **免费额度与数据条款默认值**：免费额度按账号档位为 50/日还是 1000/日，以 provider 查询为准并允许配置兜底；免费端点是否默认允许用于工作仓库，需要产品默认策略明确（建议默认不允许敏感任务自动使用 free）。
3. **主会话是否参与路由**：建议首版主会话保持固定 Astra，只让 delegate/recipe 角色路由；需要主会话随时段切换时再纳入阶段 2。
4. **跨宿主共享的默认体验**：建议默认按账号+统一状态位置共享本地账本；用户只装一个宿主时零感知，两个宿主都配置同一账号时自动受益，可在设置中关闭/改路径。

## 参考

- DeepSeek API pricing（2026-12-18 核对）：周一至周五 UTC 01:00–04:00、06:00–10:00 为峰时（中国法定节假日除外），其余时间及周末/节假日全天半价。https://api-docs.deepseek.com/quick_start/pricing/
- OpenRouter free model limits（2026-12 检索）：20 RPM；50 RPD（累计购买低于 $10），累计购买 ≥ $10 后 1000 RPD；以账号/key 实际值为准。https://openrouter.ai/pricing
- Pi virtual models：`@earendil-works/pi-coding-agent/docs/virtual-models.md`。
- 相关实现：`src/harness/profile.ts`、`src/harness/tiers.ts`、`src/harness/delegate.ts`、`src/harness/models.ts`；`src/decision/openrouter-protocol.ts`（免费配额解析经验）。
