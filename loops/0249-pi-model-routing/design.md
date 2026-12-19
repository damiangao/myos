# 0249 设计（Pi 独立可选模型路由扩展）

## 1. 碰哪些模块

新增 `src/pi-route/**`，全部新文件，不改现有代码：

- `index.ts`：扩展工厂（`default export (pi: ExtensionAPI)`），加载策略、注册 `route/<name>` 虚拟模型、`thinking_level_select` 显式标记（模型切换清除）、`/routes` 命令。冷却不使用无身份的响应钩子。
- `policy-adapter.ts`：把策略 YAML（`PI_ROUTE_POLICY` 环境变量，缺省 `<agentDir>/model-routing/policy.yaml`）编译为 route-core 纯策略，并为当前 registry 构建 availability/health 快照。只从 `route-core/policy.ts|resolve.ts|types.ts|schedule.ts` 逐文件导入，不经过会导出 SQLite 模块的聚合入口 `route-core/index.ts`。
- `router.ts`：四类请求状态机（`user/continuation/retry/direct`）的纯决策函数，依赖注入时钟、registry 查询、冷却和同意检查，可离线单测。
- `cooldown.ts`：进程内冷却记录（`provider/model` 键），窗口只延长不缩短，缺失时用有限默认冷却 60 秒，过期自动恢复，不落盘。`Retry-After` 解析保留供工具使用，归因只在已验证的 retry 上发生。
- `consent.ts`：免费候选同意的读写（`<agentDir>/model-routing/consent.json`，作用域 = 当前工作目录 + route 名；`PI_ROUTE_FREE_CONSENT=1` 为显式环境同意），撤销写带时间的撤销记录并优先于环境同意，直到下一次显式同意。
- `diagnostics.ts`：`/routes` 文案组装（当前选择、最近分发、thinking、策略版本、候选顺序、跳过原因、冷却剩余、付费回退说明），不发请求、不改状态、不输出凭据/prompt/响应正文/完整敏感头。

测试：`tests/unit/routing-pi-*.test.ts`（纯函数边界）+ `tests/fixtures/pi-routing/`（假 provider 扩展、假策略 YAML、假模型工厂）+ `scripts/pi-routing-smoke.mjs`（真实 Pi CLI RPC 子进程）。

## 2. 动哪些接口

- 扩展工厂只用已核实的宿主 API：`pi.registerVirtualModel`（字段 `provider: "route"`、`id: <name>`、全部 thinking 档位）、`pi.registerCommand("routes", ...)`、`pi.on("thinking_level_select")`、`pi.on("model_select")`。版本基线：已安装 `pi-coding-agent@1.9.0`（`docs/virtual-models.md`、`examples/extensions/jev-router.ts` 实测核对）。
- 虚拟模型 id 为 route 名，完整选择为 `route/<name>`。
- 分支 state（JSON 可序列化）字段：`route`、`offer`、`candidateIndex`、`provider`、`modelId`、`thinking`、`policyRev`、`retried`、`failoverFrom`、`explicitThinking`。不存 prompt、响应、凭据。
- 策略复用 route-core 的 `parsePolicy` + `resolveRoute`（候选顺序、时段、可用性、健康/cooldown、thinking 支持）。`resolveRoute` 的 `limit`  guarded-transport 检查在 Pi 无 transport 声明时通过；带 `limit` 的 offer 在 `/routes` 中报告诊断警告（Pi 不做额度治理）。
- `direct` 不返回 state（宿主忽略），也不污染进程内「本轮选择」记录。
- 手动固定物理模型：Pi 原生路径，扩展不干预；重新选择 `route/<name>` 恢复路由。

## 3. 为什么这么切

- 纯决策函数与宿主适配分离：四类请求行为在 router.ts 里离线可测；index.ts 只做注册、事件观察和命令渲染。
- 429 回退严守宿主边界：仅在真实 `retry` 请求、失败身份与分支候选位置一致、无 state 失配、无已接受部分输出且本链未回退过时，沿候选顺序向前推进一次；失配/无 state/重复失败明确失败，不重新分发旧模型；非限流错误、取消、上下文溢出、部分输出一律黏住原模型。
- 冷却归因：只用失败消息里的物理模型（已验证 `retry`）记冷却，不猜响应钩子；窗口只延长。进程重启后冷却清空（文档说明）。
- 隐私：免费候选判据 = 模型 id 以 `:free` 结尾或 offer 价格输入/输出均为 0；未同意/已撤销时作为可解释的跳过原因继续下一个候选，所有重发路径每次重检。示例配置、免费候选存在、历史成功调用均不构成同意。
- thinking：只有不伴随模型切换的 `thinking_level_select` 算显式设置；钳制与宿主同一算法，state 与实际分发一致。

## 4. 怎么回滚

扩展未加载（不传 `-e`）时 Pi 原生行为不变；已加载时切回物理模型即退出路由；卸载 = 移除设置中扩展条目/取消 `-e`。不改 MYOS、全局设置、依赖和锁文件。

## 5. 修订说明（2026-12-19，保留历史）

> 本节追加于 2026-12-19，依据架构复核后返工任务单 R1–R5（基线 Pi 修订三）。以上第 1–4 节为历史设计原文，不倒签；当前实现与历史描述不一致之处以本节为准。

- 冷却归因已从「仅已验证 retry」扩展为：已完成的限流 assistant 消息（`message_end`，自带物理身份）观察记冷却，与宿主是否重试无关；retry 仅在未观察时补记默认冷却。响应钩子仍只提供最近 429 的 `Retry-After` 时长（30 秒 TTL），不单独写冷却。
- 时长校验、观察幂等、虚拟准入与固定解释均为既有设计内的实现边界细化（R1–R5），未改变模块切分、接口与回滚方式，未修改 `spec/**` 与 route-core 内核。

## 6. 已核实的宿主事实（基线 第一阶段交付版，pi 1.9.0）

- `registerVirtualModel` 后 `route/<name>` 出现在模型列表；`route()` 每请求调用并可返回 `state`，state 按会话分支保存，失败也保留。
- Pi 在自动重试时以 `reason: "retry"` + `failed`（含 `stopReason`/`errorMessage`）再次调用 `route()`；`retry.enabled/maxRetries/baseDelayMs` 由设置控制（默认 3 次、2s 指数退避）。
- `after_provider_response` 含 `status` 与 `headers`；无模型字段，不用于冷却归因（手动固定/direct 后会误伤）。
- 助手消息记录物理模型与 thinking，可供 `/routes` 展示实际分发。
