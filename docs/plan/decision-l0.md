# Decision L0：离线决策观察器

> 第一版，只读回放真实 pi-durable 投影事件，输出三项判断。
> 默认关闭：不接入 Harness、Goal、CLI/TUI、守卫或任何自动路径；
> 只有显式运行回放脚本才产生判断。判断和失败都不得影响原任务的
> 执行、权限、恢复、费用和交付。

## 1. 契约

三项判断都走共用的可注入 `DecisionModel`，默认内置确定性本地 fake
（`fake-decision` / `l0-fake-v1`，无网络、无随机、无时间依赖）。
模型只收到脱敏、限长摘要，以及该判断的证据引用集合。

| 判断 | 值 |
|---|---|
| `turn-outcome` | `completed` / `partially-completed` / `blocked` / `failed` / `unknown` |
| `completion-evidence` | `supported` / `insufficient-evidence` / `contradicted` / `not-applicable` / `unknown` |
| `progress-stagnation` | `progress` / `stagnated` / `unknown` |

- **不能仅凭 `ok` 或自述完成**：`run.finished.status` 从不参与
  轮次判断；`node.succeeded` 必须再核对答案与工具结果。
  `run.finished` 为 `ok` 但轮次终端是 `node.failed` → `failed`。
- **证据、归属或窗口不足一律 `unknown`**，不猜测：
  缺输入、缺终端事件、答案为空/不可读、归属不明确（终端标注
  其它轮次或缺轮次标识）、窗口内 <2 个可读轮次、窗口含不可读
  轮次 → `unknown`。轮次终端绝不借用其它轮次的（无回退）。
- **错误 ≠ 未知**：坏行、缺 blob、非法 blob 引用、跨轮引用、
  非法模型输出、异常、超时逐项隔离为 `value: 'error'`
  （带 `error_kind`），其余判断继续；业务 `unknown` 独立记录。
  运行中取消是控制流中断，不落盘取消记录（见 §3），恢复后可重试。
- **脱敏覆盖所有来源字符串**：输入/答案/工具名/调用 ID/终端
  原因/工具正文/节点标识 `node_id`/异常文本与模型理由统一脱敏
  + 限长；失败签名只用脱敏后的稳定摘要哈希，不含原文。输出
  记录的 reason、turn 标识同样脱敏限长；注入模型的版本号统一
  归一为安全格式并截断到 64 字符（`[A-Za-z0-9][A-Za-z0-9._-]*`），
  原版本只参与去重哈希。

### fake 的确定性规则（只供 L0 离线验证）

- 任务动作按所属任务的 `task_input` 识别：修改类（fix/patch/
  edit/write/…）、测试/运行类（test/run/build/…）、读取类（read/
  search/grep/…）；复合任务需每类动作都有匹配证据，信息类问题
  不需工具。`injection` 轮继承所属任务的 `task_input` 文本与动作
  意图（注入中明确的动作词只增加要求，不放宽继承要求）；只有明确
  的提问形态才视为信息类问题；无法识别任务意图（词表外
  `task_input`、无动作词的注入且无任务输入）保守返回 `unknown`，
  不当作信息类问题。
- 失败与通过事实的来源限定：`is_error` 显式失败对所有工具生效；
  文本失败标记只从执行/测试类工具（`bash`/`test`）的全结果文本
  提取（`read`/`grep` 等读到 `FAILED`/`not ok` 不算失败），并排除
  `0 failed`、`fail 0`、`0 failing`、`no failing` 形态；测试通过
  事实同样只取执行/测试类工具。
- `turn-outcome`：终端 `node.failed`（reason 为 `timeout` /
  `aborted_by_user` → `blocked`，其它 → `failed`）；终端
  `node.succeeded` 且答案非空：有工具失败（`is_error` 或执行/测试
  工具全文失败标记）
  → `partially-completed`。无工具失败时，执行类输入须满足对应的
  动作证据（修改类→写/编辑/artifact；测试类→成功 shell/测试工具
  且全文有通过事实；读取类→读/搜索工具）才判 `completed`，否则
  `unknown`（不凭自述完成，普通 shell 成功不算执行事实）。归属非
  `ok`、无终端、缺输入、答案空/不可读、任务意图无法识别 →
  `unknown`。
- `completion-evidence`：答案含完成声明（见 `fake-model.ts` 词表）
  才核对：声明 + 终端失败 / 工具失败 → `contradicted`；声明逐项
  核验——测试声明需全文通过事实，修改声明需写/编辑/artifact，
  复合声明须每项都满足；泛化声明按任务动作核对证据。缺输入、无
  答案/无终端/归属不明 → `unknown`；无声明 → `not-applicable`；
  声明 + 缺任一匹配证据 → `insufficient-evidence`（口头完成；仅读
  文件不能证明已修复或测试通过）。任务意图无法识别且声明未被观察
  到的失败直接矛盾时 → `unknown`，与 `turn-outcome` 保持同一保守
  结论（不会出现 `completed` + `insufficient-evidence` 的自相矛盾）；
  信息类任务在答案非空且无失败时，泛化完成声明可由答复本身支持。
- `progress-stagnation`（同任务窗口内 ≥2 个可读轮次）：末轮须为
  证据核验完成（与 `turn-outcome` 共用同一完成判定：成功终端 +
  输入 + 非空答案 + 无工具失败 + 归属 ok + 动作证据匹配 + 任务
  意图可识别）→ `progress`；末两轮失败签名相同、窗口内零成功工具
  结果、无完成轮 → `stagnated`（重复失败且无新增证据）；其它混合
  情形 → `unknown`。失败签名 = 脱敏终端原因哈希或首个失败工具名 +
  摘要哈希。

## 2. 范围

允许改动仅限：

- `src/decision/`（types、redact、summarize、evidence、model、
  fake-model、replay）
- `src/store/decision.ts`（输出存储，唯一写盘处）
- `scripts/decision-replay.ts`（显式回放入口）
- `tests/unit/decision-*.test.ts` 与 `tests/unit/decision-helpers.ts`

禁改：Harness、Goal、workflow、主 CLI/TUI、守卫、事件协议、
spec、依赖与锁文件。实现不被任何生产代码 import（默认关闭是
结构性的，不是开关判断）。

## 3. 回放契约

```
node scripts/decision-replay.ts \
  --snapshot-root <dir> --run <run_id> --out <dir> \
  [--model fake] [--window 5] [--timeout-ms 30000]
```

- `--snapshot-root`、`--run`、`--out` 三者显式必填，无默认指向
  真实 home。源沿用 `events/<run_id>.jsonl` 与 `blobs/<hash>.txt`，
  不另造格式；只读，不启动会话、恢复或工具。
- 路径安全：`run_id` 与 blob 引用必须匹配安全形状（无路径分隔、
  `..`）；建目录或读取前对源根、`events/`、`blobs/`、事件文件
  与输出目录做实际路径核查（最近已存在父目录的真实路径），
  符号链接越界与输出文件别名直接拒绝；输出目录与源根双向
  不得包含另一个（含相等）。输出 `decisions.jsonl` 只能是不存在
  或单链接的普通文件：以 `O_NOFOLLOW` 打开后绑定文件描述符追加，
  拒绝悬空/既有符号链接、硬链接及目录身份变化；事件文件同样
  读取已解析的真实路径描述符；源目录绝不建目录、不写入
  （不构造 `EventStore` / `Index` 于源根）。
- 归属只用 `seq` 与轮次标识：`node.started` 开启轮次段，直到下
  一次 `node.started`；工具事件落在段内即归属该轮（覆盖 watch
  直报与 transcript 补全两种写入时序）。轮次保留本轮最近输入的
  `inputKind`/`inputPreview` 与所属任务的 `taskInputPreview`：新
  `task_input` 开启新任务并更新任务输入，`injection` 继承该任务
  输入与动作意图。终端按类型归一后挂载到携带本轮标识的事件：
  同型重复终端（真实 pi adapter 的 assistant/tool 两条
  `node.succeeded` 共用同一轮次 id）视为同一终端类型——
  `succeeded` 取带非空 `output` 且内容一致的终端（均无 output
  时取最后一个，答案缺失仍判 `unknown`），`failed` 取原因一致的
  终端；`succeeded`+`failed` 混合、同型但 output/原因不一致、
  外轮与本轮终端混合、携带冲突 `node_id` 的事件记 `conflicting`；
  纯外轮终端记 `mismatched`，缺标识记 `missing-id`。非 `ok` 归属
  即判 `unknown`。事件自带 `node_id` 与段冲突时不纳入该轮。其余
  类型不参与判断。
- 模型调用统一版本、取消、超时与结构校验：value 必须在枚举内，
  reason 必须为字符串（脱敏后 clamp 至 200 字），refs 必须是
  所给集合的子集；跨轮引用判为非法输出。每次调用前冻结独立的
  `allowedRefs` 供校验，模型拿到的是副本（摘要也按次深拷贝），
  模型改写自己的输入不能放宽校验集合或污染后续判断。
- 去重键 = sha256(run、轮次/窗口、判断类型、输入指纹、模型版本)，
  成功与失败同键；先查存储，已有记录跳过且不调用模型
  （失败不重试，改指纹或改版本才重试）；源新增事件改变
  指纹后按新记录处理。
- 取消与失败区分：运行中取消（signal abort）是控制流中断，立即
  停止后续判断且**不落盘**取消记录；已写入记录保留，下次重放对
  被取消及未判断的部分重新判定（可重试）。模型异常、超时、非法
  输出仍按错误记录落盘、同键不重试（改指纹或改版本才重试）。预中止
  在开始前抛 `ReplayError`，不写任何记录。
- 工具结果的失败与测试通过事实都在本地全文提取（结构化标记随
  摘要传递；文本失败标记与通过事实只取执行/测试类工具，见 §1），
  摘要仍为脱敏限长预览（前 500 字）。
- 记录落在 `<out>/decisions.jsonl`（追加），含判定值（标签）、
  短理由、可按 seq 回查的 refs、模型版本与输入指纹。

## 4. 窗口规则

- 默认窗口 `5` 轮，滑动锚定到当前轮：轮 i 的窗口为
  `[max(taskStart, i-W+1) .. i]`（i 为本 run 内 0 起轮序；
  `taskStart` 是同任务起点）。新的 `task_input` 开启新任务，窗口
  不跨任务；`injection` 延续当前任务。
- 窗口只包含同任务轮次；<2 个可读轮次（或窗口内含不可读/冲突
  轮次）→ `unknown`（理由 `insufficient-window` / 不可读），仍
  记录；`--window 1` 恒为单轮窗口，因而恒 `unknown`。
- 窗口中的 `completed` 复用与 `turn-outcome` 相同的证据核验判定
  （含任务输入动作意图：`injection` 继承所属任务的 `task_input`，
  词表外输入保守 `unknown`），口头完成、动作意图无法识别或缺少
  动作证据都不会让窗口报 `progress`。
- `progress-stagnation` 随每轮各记一条（与另两判同结构）。

## 5. 回滚

- 未接入任何执行路径：删除 `src/decision/`、`src/store/decision.ts`、
  `scripts/decision-replay.ts`、对应单测与本计划文档即可；
  无数据迁移。输出目录是独立 `decisions.jsonl`，删除即清理。
- 失败即停手：依赖不匹配、编号冲突、越界需求、无法隔离、验收
  不可修 → 保留证据停手上报，不跳过断言。

## 6. 实测记录

用法见 §3；用法、红绿证据、命令结果、缺口与回滚记录在
`loops/0246-decision-l0/notes.md`。设计未接入任何自动路径，
回放脚本为唯一入口。

## 7. 扩展：OpenRouter 免费模型（显式 opt-in）

回放的 `--model` 除缺省/`fake` 外还接受显式
`openrouter:perplexity/pplx-decider-v1.3:free`（唯一允许模型），
以及可选 `--max-requests 20`（整数 1..100）。显式选择时才读凭据、
跑额度/端点预检并发推理（`POST /api/v1/decisions`，`or-proto-v2`
协议，`r2` 规则）；其余路径与 §3 一致，零行为变化。
冻结协议、预算、锁停、版本与失败边界见
`docs/plan/decision-openrouter.md`，离线证据见
`loops/0247-decision-openrouter/notes.md`。回放核心、结构校验与
去重契约不变。
