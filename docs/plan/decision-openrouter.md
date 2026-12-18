# Decision OpenRouter：免费模型 Adapter（显式 opt-in）

> 仅在显式 `--model openrouter:perplexity/pplx-decider-v1.3:free` 时启用；
> 默认与 `--model fake` 仍走本地 fake，不读凭据、不联网。
> 本文档冻结的是离线实现与线外验证的协议；真实免费模型烟测须另行授权，
> 不属于本任务或 PR 的验收。

## 1. 启用与默认关闭

```bash
node scripts/decision-replay.ts \
  --snapshot-root <dir> --run <run_id> --out <dir> \
  [--model fake|openrouter:perplexity/pplx-decider-v1.3:free] \
  [--window 5] [--timeout-ms 30000] [--max-requests 20]
```

- `--model` 缺省或 `fake`：同步构造本地 fake，零凭据读取、零网络。
- `--model openrouter:<id>`：仅当 `<id>` 精确等于
  `perplexity/pplx-decider-v1.3:free`（唯一允许模型）时启用；
  其余值在读凭据与任何网络之前报用法错误（exit 2）。
- `--max-requests`（默认 20，整数 1..100）：仅影响 OpenRouter 行为，
  计所有推理尝试（含失败）；提供时一律校验范围（范围外在联网前
  拒绝），fake 路径不使用其值。
- OpenRouter 模式下 `--timeout-ms` 必须 ≥ 10000ms；过低会把限速等待
  误判为网络超时。fake 路径的 `--timeout-ms` 保持原有行为。该超时
  只约束回放内的推理调用，预检与后检 GET 自身不设截止时间。
- 结构性默认关闭：生产代码仍不 import 观察器；适配器模块只在显式
  选择时被调用，导入本身不读凭据、不发请求。

## 2. 冻结协议

固定 HTTPS 主机 `https://openrouter.ai`，无 base URL 覆盖、无代理、
无跟随重定向（所有请求 `redirect: manual`）。端点：

| 用途 | 方法与路径 |
|---|---|
| 预检 1（认证 + 额度） | `GET /api/v1/key` |
| 预检 2（模型/端点/定价） | `GET /api/v1/models/perplexity/pplx-decider-v1.3:free/endpoints` |
| 推理 | `POST /api/v1/decisions` |
| 可选后检（单次，不自动触发） | `GET /api/v1/key` |

预检 1 读取剩余量，顺序固定：`data.remaining` →
`data.free_model_daily_requests` → `data.limit - data.used`。
其中 `free_model_daily_requests` 可能是单值非负整数（兼容旧
夹具），也可能是真实嵌套对象 `{ used, limit, remaining }`
（如 bench 预检看到的 `{ used: 0, limit: 1000, remaining: 1000 }`）：
嵌套对象内有 `remaining` 时必须合法并直接采用；无 `remaining` 时
须 `limit`/`used` 均合法且 `limit >= used`，取差值。字段无论
外层还是嵌套层一旦存在但非法都不可信且不回退到其他字段；其余
形状推理前失败关闭。剩余量必须 ≥ 本次计划总 HTTP 上限 + 20
（默认 ≥ 43；`--max-requests 100` 时 ≥ 123）；不足时只完成已发生的
预检，零推理停止。

预检 2 必须同时成立（保留 `data` 包装的原始对象）：`data.id` 精确
等于允许的请求模型；`data.architecture.output_modalities` 含
`decisions`；`data.endpoints` 恰为 1 个且其 `model_id` 等于允许
的请求模型；该端点的 `provider_name` 非空（固定）；其 `pricing`
的 `prompt`、`completion` 必须显式存在且可解释为零，`request`
缺省按 0、出现必须为 0，`discount` 出现必须为 0；其余计费字段
即使为 0 也保守拒绝。

推理请求只含三字段：`model`、`state`（脱敏、限长 500 字的摘要序列化）、
`questions` 对象（模块内冻结、键为候选值，顺序与 `valuesFor` 一致；
每题 `type: noul` 带冻结中文 `instructions` 与 `criteria.true/false`）。
不发送 `messages` 或任何其他未确认字段。响应先校验 `usage.cost`
（有限数且严格等于 0；费用异常优先锁停）；`model` 仅接受请求模型
去 `:free` 的基名本身或基名加 `-YYYYMMDD` 8 位日期快照，二者之外
一律拒绝且不猜测扩展；`provider` 必需且等于预检固定值；`answers`
必须完整覆盖冻结问题键，每题 `type: noul` 且概率为 [0,1] 内有限
数。旧 Chat Completions（`choices`/数组 `questions`）响应直接拒绝。

阈值与映射（阈值 0.5）：恰有一个值概率 ≥ 0.5 时选中该值；
显式选中 `unknown` 记为 `explicit-unknown`（与弃权区分）；
无值或多个值达阈值时弃权，映射为业务 `unknown`（理由标 `abstain`）。
缺失、拒绝、类型错误、非有限或越界概率是模型错误，不映射为业务
未知，不伪造概率或标签。

## 3. 预算、锁停与间隔

- 每次回放的总 HTTP 上限为 `maxRequests + 3`（默认 23，最大 103）：
  预检 GET 至多 2 次、可选后检 GET 至多 1 次、推理次数至多
  `maxRequests`。发送前计数，达到上限不得再发；预检、后检与
  重定向响应都计入。
- 推理串行，相邻两次推理起点间隔至少 3.2 秒；单调用超时沿用回放
  的 `--timeout-ms`。
- 非 2xx、网络失败（含后检失败）、超时/取消（含响应 body 读取
  阶段）、响应缺失或模型/提供方不一致、`usage.cost`
  缺失/非法/非零，全部锁停后续调用（之后每次 `decide`
  立即失败、零新请求）。预检失败发生在模型构造阶段，无模型
  可锁。非 2xx 或网络失败时费用未知，绝不写成 0。
- 无自动重试、无降级、无付费模型、无备用提供方：预检任意失败
  都在推理前失败关闭。取消是控制流：回放不落盘取消记录，
  适配器同时锁停，后续回放须新开会话。

## 4. 认证、脱敏与版本追溯

- 凭据只在显式选择 OpenRouter 后从 `~/.pi/agent/auth.json` 的
  `openrouter.key` 读入内存；不读环境变量、不从参数或仓库读取、
  不写盘。fake/缺省路径不读该文件。在线验证所用的注入 fetch
  与假凭据仅存在于单元测试中。
- 异常、日志、理由与落盘记录只含静态标签与 HTTP 状态，
  不含凭据、请求头或原始响应正文。`reason` 由本地模板生成；
  本协议不返回自由文本与证据引用，故 `refs` 恒为 `[]`。
- `model_version` 形如 `or-proto-v2.r2.<provider>.<base-model>`
  （归一为现有安全格式，≤64 字符）：适配器协议版本 + 问题/规则版本
  + 固定提供方 + 请求模型去 `:free` 的基名（不依赖响应快照）。
  问题或判断规则变化必须递增规则版本，避免旧结果被错误去重。

## 5. 已知限制

- 冻结的 `noul` 请求/响应包络（顶层 `model`/`state`/`questions` 与
  概率响应）是本任务的线外实现与测试钉死形状；真实端点若不符，
  必须按停手条件失败上报、不得猜测改写。真实烟测是独立授权下
  只发一条合成请求的事，不作为离线任务的验收前提。
- `state` 限长 500 字，窗口/轮次摘要在序列化后截断；对齐现有
  回放的预览上限。
- 可选后检不由 CLI 自动执行；预算已预留其 1 次上限。
  后检单次使用，再次调用直接拒绝。

## 6. 回滚

删除 `src/decision/openrouter-model.ts`、
`src/decision/openrouter-protocol.ts`、
`tests/unit/decision-openrouter.test.ts` 与本文档，并把
`scripts/decision-replay.ts` 的 `--model` 恢复为仅 `fake` 即可；
同时删除 `docs/plan/decision-l0.md` 的 §7 扩展说明与
`loops/index.md` 中 0247 行及 `loops/0247-decision-openrouter/`。
观察器核心、回放与存储契约未改，无数据迁移。
