# Decision OpenRouter 免费模型 Adapter（damiangao/sargassum，Worker B）

## 目标

独立分支实现显式启用的 OpenRouter Decisions 免费模型适配器：
默认 fake 不变，仅允许 `perplexity/pplx-decider-v1.3:free`，
离线完成实现、测试、文档与本地提交；不推送、不建 PR、不跑真实烟测。

## 开工核对

- 分支 `feat/decision-l0-offline-observer`，HEAD `a9f0183`，工作区干净；
  目标分支 `feat/decision-openrouter-model` 不存在，新建于基线之上。
- `loops/` 最高 0246，核对 0247 目录与索引均未占用，本轮用 0247。
- 未读真实 `~/.pi/agent/auth.json`；读取器按
  `{ "openrouter": { "key": "..." } }` 实现，测试用注入假凭据。

## 依赖说明（一次已记录偏差）

- `../snailfish` 不存在；`../manta` 的 `package-lock.json` 字节一致、
  `dependencies`/`devDependencies` 完全一致、已安装版本与锁一致，
  仅 5 个 test 脚本缺 `MYOS_OTEL_ENABLED=0` 前缀。
- 已上报主会话并获批一次有记录偏差：只读 `cp -cR` APFS clone
  `../manta/node_modules` 到本工作区供验证（非符号链接，内部相对链接
  保留，未改兄弟工作区与清单/锁文件）。完成前删除本级
  `node_modules` 并确认（见交付小节）。

## 做了什么

- 新增协议模块 `src/decision/openrouter-protocol.ts`：冻结允许模型、
  固定主机与端点、请求形状（`model`/`state`/`questions`，每允许值
  一问题）、阈值 0.5、零价与额度解析、`usage.cost` 严格校验、
  `model_version` 归一（协议/规则/提供方/规范响应模型）。
- 新增适配器 `src/decision/openrouter-model.ts`：异步工厂在回放前
  完成认证/额度与端点/定价/提供方预检并固定两者；推理串行、间隔
  ≥3.2s、无重试；HTTP 预算 `maxRequests+3`（默认 23 / 最大 103）；
  非 2xx/网络/超时/成本/身份问题锁停后续调用；
  仅显式选择后读凭据，凭据/头/正文不进错误与记录；可选单次后检。
- 修改 `scripts/decision-replay.ts`：新增 `--max-requests` 并扩展
  `--model` 显式 opt-in；模型/上限/超时在读凭据与联网前校验；
  fake 路径同步构造、零凭据读取、零网络。
- 新增 `tests/unit/decision-openrouter.test.ts`（27 条，返工后 30 条）：
  全部注入 fetch/假凭据/假时钟/假等待，不访真实端点；注入 fetch
  内部断言固定主机，任意用例都不会误触真实端点。
- 新增 `docs/plan/decision-openrouter.md`，并对
  `docs/plan/decision-l0.md` 做最小扩展说明（§7）。

## 红绿证据

- 红：实现前新测试 `ERR_MODULE_NOT_FOUND`（0/27）。
- 绿：实现后 `decision-openrouter` 27/27、`decision-*` 102/102；
  `npm test` 718/718；`npm run typecheck` 退出 0；
  `npm run check:comments` 全英文通过；
  `npm run spec:verify` 五项全 PASS；`git diff --check` 无问题。

## 缺口与已知限制

- 冻结的 `noul` 包络未对真实端点验证；真实免费模型烟测需独立授权、
  只发一条合成请求。真实响应不符应直接失败上报、不得改写。
- 可选后检不由 CLI 自动执行；预算仅预留其 1 次上限。
- `state` 限长 500 字；`refs` 恒为空（协议无自由文本/引用）。
- 0 价与额度判定以预检时可读字段为准；额度异常在推理期反映为
  对应 HTTP/耗尽错误，适配器锁停且零新请求。

## 独立复核返工（2026-12-18，P0×1、P1×2 全部修复）

- **P0 额度字段**：`parseOpenRouterQuota` 改回合同字段 `limit - used`
  （此前误读 `usage`）；`remaining`/`free_model_daily_requests`
  存在但非法时直接判不可信、永不回退；文档 §2 与测试同步
  （含 `usage` 不得算额度的负向断言与工厂层无回退用例）。
- **P1 CLI 工厂 try/catch**：工厂构造移入统一 try，缺凭据/预检
  失败走 `decision-replay: <message>` + exit 2；新增 CLI 空 HOME
  缺凭据回归（断言 exit 2、无栈痕、无密钥）；评审者复现命令
  已从 exit 1 堆栈变为干净 exit 2。
- **P1 body 锁停竞态**：`response.json()` 改包 `withAbort`，
  且 `decide` 在 abort 时同步置锁、sleep 返回后复查 `locked`；
  新增「body 挂起 + replay 超时」回归：仅 1 次推理请求，
  后续 `decide` 立即锁停且零新请求。
- **P2**：后检失败统一锁停（含 429/网络/不可信载荷用例）；
  文档明确预检/后检 GET 无截止时间、不受 `--timeout-ms` 覆盖；
  `--model ""` 判非法；pricing 出现未知键保守拒绝；
  `--max-requests` 文档澄清（提供时一律校验、fake 不用值）；
  文档回滚补 §7 与索引行删除；`fakeFetch` 强制固定主机断言。
- 红绿：返工后 `decision-openrouter` 30/30、`decision-*` 105/105、
  `npm test` 721/721，typecheck / check-comments / spec:verify /
  `git diff --check` 全过。

## 协议修正（最终版，2026-12-18）

- **修正原因**：按最终任务契约，把自造 Chat Completions 协议
  （`/api/v1/chat/completions`、`questions` 数组、响应
  `questions[{value,probability}]`、自造 pricing 校验）改为官方
  OpenRouter Decisions API；无 Chat Completions 回退保留。
- **变更文件**：`src/decision/openrouter-protocol.ts`、
  `src/decision/openrouter-model.ts`（推理 URL 切换）、
  `tests/unit/decision-openrouter.test.ts`（34 条）、
  `docs/plan/decision-openrouter.md`、
  `docs/plan/decision-l0.md`（§7 一处）、本记录。
- **协议**：请求建模 `model`/`state`/`questions` 对象（单请求
  覆盖 5/5/3 候选，中文模板冻结在代码与 golden）；预检按真实
  `data.id`/`architecture`/`endpoints[].model_id`/`provider_name`
  与 pricing 可选 `request`/`discount` 收紧；响应先查 `usage.cost`
  （费用异常第一锁停），快照规则基名/`-YYYYMMDD`、provider
  严格校验、`answers` 新尔概率，阈值/弃权映射不变。
- **版本**：`or-proto-v1 → or-proto-v2`，规则 `r1 → r2`；版本串
  用固定 provider 与去 `:free` 基名，不依赖快照后缀。
- **红绿**：新测试对旧实现 0 通过（红）；新实现对新测试 34/34
  （绿）；`decision-*` 109/109、`npm test` 725/725，
  typecheck / check:comments / spec:verify / `git diff --check`
  均退出 0。
- **额度预检**：维持既有 `/key` 字段读取与门槛（`used`），
  本次无未证矛盾，未重构。
- **嵌套额度小修（同日紧随）**：bench 真实预检与研究记录确认
  `free_model_daily_requests` 为嵌套对象 `{ used, limit, remaining }`
  （如 `{ used: 0, limit: 1000, remaining: 1000 }`）；此前只接受
  单值整数会把真实对象判 null 并零推理失败关闭。已按顺序
  补齐嵌套读取（对象内 `remaining` 优先、无则 `limit-used`
  差值、存在但非法不回退，单值兼容保留），补真形状 factory
  夹具与非法/越界用例。门禁更新为 decision-* 109/109、
  npm test 725/725（仍为 34 个 openrouter 用例，新增为嵌套
  断言）、各命令退出 0；删除未使用导出
  `OPENROUTER_QUESTION_KEY_SHAPE`。

## 交付小节

- 本地分支 `feat/decision-openrouter-model`，基线 `a9f0183`；
  代码提交 `2545215`（初版）+ `022a361`（返工）+ 本轮协议修正
  提交（见 HEAD）；不推送。验证后已删除本级 `node_modules`
  并确认不存在；`package.json` 与 `package-lock.json` 无差异。
  PR #8、PR #9 分支未改动。
- 待主会话处理：独立重新评审、draft 堆叠 PR（base 先为
  `feat/decision-l0-offline-observer`）、真实免费模型烟测授权。
  任务 §11 边界：PR #8 合并后 rebase 到 main、重跑门禁、改 base。
