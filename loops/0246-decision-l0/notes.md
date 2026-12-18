# Decision L0 离线决策观察器（damiangao/research-decision-model）

## 目标

默认关闭、显式启动后只读回放真实 pi-durable 投影事件的三判观察器；
判断与失败均不得影响原任务执行、权限、恢复、费用和交付。

## 做了什么

- `docs/plan/decision-l0.md`：契约、三判值域与 unknown 规则、范围、
  窗口规则（默认 5 轮滑窗）、路径安全、去重键、错误隔离、回滚。
- `src/decision/`（types、redact、summarize、model、fake-model、replay）：
  解析 `events/<run>.jsonl` 与 `blobs/`（不另造格式），按 seq 与
  `node.started` 轮次标识归属（覆盖 watch 直报与 transcript 补全
  两种写入时序）；只给模型脱敏限长摘要（预览 ≤500 字、reason ≤200 字）。
  共用可注入 `DecisionModel`（版本/取消/超时/结构校验统一收口），
  内置确定性本地 fake `l0-fake-v1`（纯函数，无网络无随机）：
  turn-outcome 按终端+答案+工具结果判定（`run.finished` 的 ok
  从不参与），completion-evidence 核对声明与证据
  （口头完成→insufficient、工具错误/测试失败→contradicted），
  progress-stagnation 在有界窗口内区分 progress/stagnated/unknown。
- `src/store/decision.ts`：唯一写盘处，`<out>/decisions.jsonl` 追加，
  以 run+轮次/窗口+判断类型+输入指纹+版本去重（重复回放零增量）。
- `scripts/decision-replay.ts`：显式入口（snapshot-root/run/out 必填）。
  源目录只读（不构造 EventStore/Index），拒绝 run/blob 路径越界
  与 out↔源重叠；坏行、缺 blob、非法输出、跨轮引用、异常、超时、
  取消逐项 error 记录后继续，与业务 unknown 严格区分。
- 单测（红→绿）：`tests/unit/decision-*.test.ts` 初始 30 条，第一轮 45、第二轮 61、第三轮 75 条，
  含 faux provider + 真实 Harness + SQLite 生成真实事件再回放的
  端到端用例（tool 轮→completed/supported、口头完成→
  insufficient、单轮窗口→unknown、provider 零调用、源文件字节不变）。

## 红绿证据

- 红：实现前 5 个测试文件全部 `ERR_MODULE_NOT_FOUND`（0/30 全红）。
- 绿：实现后 `decision-*` 30/30 通过；`npm run typecheck` 退出 0；
  `npm run spec:verify` 五项全 PASS（含 `npm test` 26.2s 全量与
  tsc 闸门）；`check-comments` 全英文通过。
- CLI 实跑：写 3 条记录（completed/supported/unknown），重跑 0 增量，
  越界 run id 退出 2。

## 缺口

- 真实 Harness 每 run 只有一个 `turn-1`，多轮窗口（progress 正例）
  只能用 pi adapter 形状的多轮事件验证；Harness 多轮 run 上线后
  需补一次真实回放。
- fake 的完成声明词表是启发式，适合离线验证，不适合做真实判据；
  接网络模型前必须改词表与规则并重新验收。
- 观察器未接入任何自动路径；除回放脚本外无入口（结构性默认关闭）。

## 依赖说明

本 worktree 无 `node_modules` 且禁安装。只读复用同提交
`../snailfish/node_modules`（依赖与锁文件经核对一致），以 APFS
clone copy 制成临时独立副本（保留相对链接、不共享可写目录），
验证后仅清理本次临时副本；`package.json`、锁文件与兄弟工作区
均未改动。

## 第一轮返工（对应只读评审 BLOCK，4 P0 + 3 P1）

评审要求逐项先红后绿。本轮先补反例断言再改实现：45 条中
11 条在修复前以真实断言失败（illegal-output 以外的回退归属、
口头完成判 completed、read-only 证据、符号链接、错误键不稳、
blob 尾部失败、未脱敏 payload.error 等）。修复后 45/45 通过。

逐项结果：

- **P0-1 符号链接绕过**：建目录/读取前对源根、`events/`、
  `blobs/`、事件文件、输出目录做实际路径核查（最近父目录
  真实路径 + 重组），拒绝越界链接；`decisions.jsonl` 别名在
  存储层拒收（改为 ReplayError）。链接回归测试覆盖输出
  链接、事件文件链接、输出文件别名，源文件哈希不变。
- **P0-2 虚假完成**：执行类输入无相关执行证据 → outcome
  `unknown`，完成证据 `insufficient-evidence`；测试声明须
  shell/测试证据，修复声明须写/编辑/artifact，读文件不再
  支撑之。已修正 `decision-harness.test.ts` 的反向断言，
  新增无关工具、测试失败声明对应的真实用例。
- **P0-3 跨轮借用**：终端回退与合成 ID 移除；轮段终端仅
  接受同标识事件，冲突/缺失记 `mismatched`/`missing-id`，
  两判 `unknown`；窗口改用证据核验完成（终端+输入+答案+
  无失败+归属 ok）。新增错轮终端/缺输入/工具失败后仍有
  成功终端反例。
- **P0-4 脱敏**：工具名/调用 ID/终端原因统一脱敏限长，
  失败签名改稳定摘要哈希；fake 不再拼入原始 reason；
  异常文本与模型理由入库前脱敏。测试改为全序列化输入
  （含窗口）+ `node.failed` 注入秘密用例。
- **P1-5 错误键/重调**：成功/失败统一身份键（不含理由文本），
  回放先查存储，命中跳过且不调用模型；失败不重试。
  新增变化异常文本、版本变化用例及零调用重放断言。
- **P1-6 尾部失败**：本地从全文提取结构化失败标记
  （`hasFailureEvidence`）随摘要传递，截断预览不再遮蔽
  结尾失败。新增 blob 尾部 FAIL 用例。
- **P1-7 证据质量**：源比较改字节 sha256（含 SQLite）；
  跨轮引用改真实双轮 refs 交换；默认关闭新增行为断言
  （普通 Harness 运行不产生 decisions.jsonl）。
- 红绿证据：修复前 45 条中 11 条断言失败；修复后
  `decision-*` 45/45 通过；`npm run typecheck` 退出 0；
  `npm run spec:verify` 五项全 PASS（全量 26.2s）；
  真实 Harness→CLI 回放：completed/supported，
  重跑 0 增量。

未改：Harness/Goal/workflow、事件协议、spec、依赖、锁文件、
主 CLI/TUI/守卫；仍未接入任何自动路径；未联网安装、未提交、
未递归委派。临时依赖副本沿用主会话已批方案，验证后清理。

## 第二轮返工（对应第二轮只读评审 BLOCK，4 P0 + P1 残留）

逐项核实第二轮评审意见，均成立并修复；先修正/补充测试再改实现。
红阶段：61 条中 19 条失败（18 条为行为断言失败，1 条为新测试常量改名笔误，
当场修正），覆盖源别名/硬链接/悬空链接与目录替换、复合声明与纯 shell
成功、混合/重复/冲突归属、窗口虚报进展与任务边界、允许引用可变、
节点 ID 与版本脱敏、尾部计数失败与通过事实、输入变化重放。
绿阶段：`node --test tests/unit/decision-*.test.ts` 61/61；
`npm run typecheck` 退出 0；`npm run check:comments` PASS；
`npm run spec:verify` 5/5 PASS（全量 `npm test` 26.1s）；
真实 Harness→CLI 隔离回放 run `r-9506223e`：turns=1 written=3
completed/supported/unknown，重跑 written=0 duplicates=3，源字节哈希不变，
provider 调用仍 2 次（回放 0 次）。

逐项：

- **P0-1 源只读隔离/别名/检查使用竞态 — 成立，已修复。**
  `DecisionStore` 拒绝输出目录符号链接/别名，要求真实目录（`realpathSync`
  一致），以 `O_NOFOLLOW` 打开 `decisions.jsonl`，拒绝悬空/既有符号链接、
  非普通文件与 `nlink>1` 硬链接；追加写入绑定打开后的文件描述符，异步模型
  调用期间替换文件或目录都不会把记录写进源快照。事件文件改为读取已解析
  真实路径并以 `O_NOFOLLOW` fd 打开；blob 按真实路径核查边界并以
  `O_NOFOLLOW` fd 读取，越界符号链接直接 `ReplayError`，且摘要构建在打开
  输出存储之前完成。新增测试覆盖：输出/事件/blob/输出文件别名、悬空符号
  链接、硬链接、模型调用中替换文件与目录、每组快照独立哈希不变。
- **P0-2 无关成功工具/复合声明 — 成立，已修复。**
  新增 `src/decision/evidence.ts` 统一任务动作与证据规则：按输入识别修改/
  测试/读取动作；修改需写/编辑/artifact，测试需成功 shell/test 且全文提取
  到通过事实（裸 `ok` 不算），读取需读/搜索工具；多动作任务每项均需匹配。
  `completion-evidence` 增加缺输入→unknown；声明按项核验（`patched the file,
  all tests passed` 需同时有修改证据与测试通过事实），泛化声明按任务动作
  核对。修正反向断言：原 `bash` 正文 `ok` 要求复合声明 supported 改为
  insufficient-evidence，另补 write+测试通过正例与缺项反例。
- **P0-3 归属冲突/窗口边界/可变引用 — 成立，已修复。**
  轮次终端：纯外轮→`mismatched`，混合外轮或同轮重复终端→`conflicting`，
  携带冲突 `node_id` 的工具/artifact/输入事件污染整轮并排除该事件；非 ok
  一律 unknown。新增 `taskIndex`，`task_input` 开启新任务，`injection` 延续
  任务；`buildWindowSummary` 按同任务起点裁剪窗口，且 `completed` 复用
  `isVerifiedCompletedTurn`（与 turn-outcome 同一证据规则），口头完成不再
  虚报 progress。`callModel` 将 `allowedRefs` 冻结快照供校验、向模型传副本
  并深拷贝摘要，模型改写自己输入无法放宽校验或污染后续判断。新增混合/
  重复/冲突事件、`buildWindowSummary` 口头完成与任务边界、窗口跨任务、
  `allowedRefs` 变异测试。
- **P0-4 nodeId/版本脱敏限长 — 成立，已修复。**
  `buildTurnSummary`/`unreadable` 的 `nodeId` 脱敏并截断 64；记录 `turn`
  与之同源，模型输入与 `decisions.jsonl` 均不再出现原文。模型版本统一
  `redactText` + 安全字符归一 + 64 截断（不满足安全 shape 则 `unknown`），
  原始版本只进入去重键哈希；错误记录同样使用归一版本。新增 node_id/版本
  注入秘密与超长版本测试，断言完整序列化模型输入与输出文件不含秘密、
  字段长度/格式受限。
- **P1-5 去重覆盖缺口 — 已补。**
  新增输入变化重放断言：同 run 同轮改任务输入（`fix the bug`→`run the
  tests`）后 fingerprint 改变，写入 3 条新记录并重新调用模型；原有异常
  文本变化 0 增量、版本变化新记录、命中零调用断言保留。
- **P1-6 尾部失败误判 — 已修复。**
  失败标记区分大小写与计数：捕获 `FAIL`/`FAILED`/`not ok`/`1 failed`/
  `exited with code 1` 等，不误报 `0 failed`、`ℹ fail 0`；并新增全文测试
  通过事实提取（尾部 `Tests: 2 passed` 在长 blob 中仍可支持通过声明），
  摘要仍为脱敏限长预览。
- **P1-7 默认关闭直接证据 — 已补。**
  Harness 普通运行测试断言 provider 调用数恰为自身 1 次且 home/cwd 下无
  `decisions.jsonl`；结构测试扫描全部 `src/` 生产模块（排除 `src/decision/`
  与 `src/store/decision.ts`）确认无观察器 import；源字节比较继续使用
  Buffer sha256。

改动文件：`src/decision/{types,evidence,summarize,fake-model,replay}.ts`、
`src/store/decision.ts`、`tests/unit/decision-{turn-outcome,completion,stagnation,
replay,harness}.test.ts`、`docs/plan/decision-l0.md`、
`loops/0246-decision-l0/notes.md`（`scripts/decision-replay.ts` 无需改动）。

依赖说明（本轮）：任务单写的 `../snailfish` 在本工作区已不存在；同级工作区为
`../manta`，其 `package.json` 与 `package-lock.json` 与本 worktree 字节一致且
关键依赖版本匹配（pi-ai/pi-durable 1.9.0、typescript 7.0.2 等），按此前批准的
临时 APFS clone 方案克隆 `../manta/node_modules` 到本工作区验证，验证结束后
删除；未改动兄弟工作区、依赖与锁文件。

未改：Harness/Goal/workflow、事件协议、spec、依赖锁文件、主 CLI/TUI/守卫；
观察器仍只由显式回放脚本/测试调用；未联网、未提交、未递归委派。

## 第三轮收敛修复（对应第三轮只读评审 P0 Finding 1 + 3 项 P2）

逐项核实第三轮评审意见，均成立并修复；先补/改测试，再改实现。
红阶段（实现前）：
`decision-turn-outcome` 3 条断言失败（injection 继承动作意图、词表外
`task_input` 保守 unknown、同型重复终端归一）；`decision-stagnation`
2 条失败（注入轮口头完成虚报 progress、词表外任务虚报 progress）；
`decision-replay` 4 条失败（注入轮口头完成、词表外任务、真实 pi adapter
多条 `node.succeeded` 被判 conflicting、read/grep 的 `FAILED` 被判失败）
并暴露取消用例在旧实现下因 abort 监听晚注册而挂起（同步 abort 后
race 不拒绝）；`decision-completion` 新增用例首跑因漏写 `async` 的
测试笔误报语法错误，当场修正后进入实现（其中词表外输入被支持、
信息类声明被判 insufficient、`0 failing` 被误报失败等断言按旧规则
本应失败）。修复后：
`node --test tests/unit/decision-*.test.ts` **75/75** 通过；
`npm run typecheck` 退出 0；`npm run check:comments` PASS；
`npm run spec:verify` 5/5 PASS（全量 `npm test` 26.2s）。

逐项：

- **Finding 1 P0（注入轮/词表外输入下口头完成仍判 completed 并使窗口
  报 progress）— 成立，已闭合。**
  - 不扩词表，改为保留任务输入意图：`GroupedTurn`/`TurnSummary` 新增
    `taskInput`/`taskInputPreview`/`inputKind`；每个任务的
    `task_input` 文本随任务 cohort 保存，`injection` 轮继承所属任务
    的 `task_input`（同一窗口内多条输入时取最后一条 `task_input`，
    本轮 `inputPreview` 仍取最近输入）。指纹包含这些字段，任务输入
    变化会生成新记录。
  - `evidence.ts` 新增 `taskIntentOf`：动作词只从所属任务输入（及注入
    中明确的动作词，只增不减）识别；只有显式提问形态才判信息类问题
    （不再以未命中动作词默认信息类）；其它情况返回 `unknown`。
  - `turn-outcome`：任务意图无法识别 → 保守 `unknown`；
    `isVerifiedCompletedTurn`/窗口 `completed` 复用同一
    `actionEvidenceSatisfied`/`taskIntentOf` 规则，窗口对同任务末轮
    使用相同判定。
  - `completion-evidence`：任务意图无法识别且声明未被观察到的失败
    直接矛盾 → `unknown`（与 `turn-outcome` 一致，不再出现
    `completed` + `insufficient-evidence` 自相矛盾）；信息类任务在
    答案非空且无失败时泛化声明由答复本身支持；特定声明（`fixed`/
    `tests passed`）仍逐项核验证据。
  - 回归测试覆盖：injection 文本 `'please continue'`、`'等等，改一下'`
    下口头完成不 completed/不进 progress（正例：继承的修改/测试动作
    仍要求对应证据）；词表外 `task_input`（`'debug the crash'`、
    `'等等，改一下'`、`'please continue'`）两判均 unknown 且窗口不
    progress；原有测试中重复动作词的 injection（`'fix the bug'`）
    全部改为 `'please continue'`/`'等等，改一下'`，不再掩盖继承问题。
  - 同类审计：逐处核对仍可能凭口头完成翻正的路径——任务动作识别、
    `turn-outcome` 的 `errors>0` 与意图检查顺序、`completion-evidence`
    泛化声明/复合声明/信息类分支、`isVerifiedCompletedTurn`、
    `buildWindowSummary` 的 `completed`、失败签名与 `toolSuccess`。
    结论：除“显式信息类问题且答案非空”和“具体声明有匹配工具证据”
    两个契约允许分支外，其余口头完成均落 unknown 或
    insufficient-evidence。
- **P2（同型重复终端被判 conflicting）— 已修复。**
  `groupTurns` 新增 `selectOwnTerminal` 按类型归一：同型重复
  `node.succeeded` 视为一个终端类型（真实 pi adapter 同轮 assistant
  `message_end` 带 output 与 tool `message_end` 不带 output 共用
  `turn-N`），优先选择唯一/内容一致且带非空 `output` 的终端作为答案
  （均无 output 取最后一个，答案缺失仍是 unknown）；同型重复
  `node.failed` 原因一致时取该终端。`succeeded`+`failed` 混合、同型
  但 output/失败原因不一致、外轮与本轮混合、事件带冲突 `node_id` 仍
  记 `conflicting` 并判 unknown。测试覆盖同型重复/完全重复、
  output 不一致、failed 原因不一致，以及直接用真实 `mapPiStream`
  生成事件回放：turn-outcome 为 `completed`（不再因 conflicting 变
  unknown）。
- **P2（全文失败标记误判面）— 已修复。**
  失败/测试通过文本事实只在执行/测试类工具（`bash`/`test`）全文提取
  （`isExecutionTool`，`toolHasFailure` 使用点二次限定）；`read`/
  `grep` 等读到 `FAILED`/`not ok` 不再算失败。计数/分词正则排除
  `0 failing` 与 `no failing`（保留 `2 failing`/`10 failing`/`FAIL`）。
  新增测试：read/grep 含 `FAILED` 的干净修改轮仍 completed/supported；
  `Tests: 2 passed, 0 failing tests` 仍 completed/supported；
  `textHasFailureEvidence` 单测覆盖 `0 failing`、`no failing`、
  `2 failing`、`0 failed`、`FAIL`。
- **P2（取消记录不可重试）— 已修复。**
  规则：运行中取消是控制流中断，不是模型失败。实现：取消时立即停止
  后续判断且不落盘取消记录（已写入记录保留），下次重放只对被取消/
  未判断部分重新调用模型；模型异常/超时/非法输出仍落盘 error 且同键
  不重试。同时修复 `callModel` 的 abort 竞态：先建带 `aborted` 立即
  检查的拒绝 Promise 再与模型调用竞速，避免同步 abort 时监听器晚注册
  导致挂起。新增测试：第一次重放写 1 条后取消，无 error 记录；同版本
  重放命中旧记录 1 条并补写其余 2 条（cancelled 可重试）。

改动文件（本轮）：`src/decision/{types,evidence,summarize,fake-model,replay}.ts`、
`tests/unit/decision-{turn-outcome,completion,stagnation,replay}.test.ts`、
`docs/plan/decision-l0.md`、`loops/0246-decision-l0/notes.md`
（`src/store/decision.ts`、`scripts/decision-replay.ts`、`decision-harness.test.ts`
无需改动）。单测总数 61 → 75。

真实 Harness 隔离回放（离线 faux provider + SQLite）：run
`r-d7ac3a79`，`turns=1 written=3`（turn-outcome `completed`、
completion-evidence `supported`、progress-stagnation `unknown`）；
重跑 `written=0 duplicates=3`，`decisions.jsonl` 字节哈希不变；
源快照 6 个文件字节哈希不变；Harness 自身 provider 调用 2 次、
回放期间新增 0 次；默认关闭行为：普通 Harness 会话 provider 调用
1 次且 home/cwd 下无 `decisions.jsonl`。

依赖说明（本轮）：`../snailfish` 仍不存在；`../manta` 的
`package.json` 与 `package-lock.json` 与本 worktree 字节一致（`cmp`
确认，依赖版本随之匹配），继续按已批准方式 APFS clone 临时
`node_modules` 到本工作区验证并在验证后删除；未改动兄弟工作区、
依赖与锁文件。未改 Harness/Goal/workflow、事件协议、spec、
主 CLI/TUI/守卫；未联网、未提交、未递归委派。

## 主会话独立验收（2026-12-18）

- 独立读取第四轮 Reviewer 复核（PASS / OK with notes），确认无 P0/P1 阻断；
  评审残留的 4 项 P2 归为 fake 启发式边界（`can/could` 提问形态、动词
  屈折词表、未知意图+失败顺序、信息任务具体声明），不阻断 L0 放行。
- 主会话用 `../manta` 的等价依赖（`package.json` 与 `package-lock.json`
  经 `cmp` 确认字节一致）做临时 APFS clone，独立复跑：
  - `node --test tests/unit/decision-*.test.ts`：75/75 通过，0 失败、0 跳过
  - `npm run typecheck`：退出 0
  - `npm run check:comments`：PASS
  - `npm run spec:verify`：5/5 PASS（含全量 `npm test` 26.2s）
- 主会话命令行入口实跑（`scripts/decision-replay.ts`，隔离临时快照）：
  首次 `turns=1 written=3`（`completed` / `supported` / `unknown`），
  重跑 `written=0 duplicates=3`，快照文件 sha256 前后一致。
- 临时 `node_modules` 已清理；未提交、未改兄弟工作区。

## 回滚

删除 `src/decision/`、`src/store/decision.ts`、
`scripts/decision-replay.ts`、对应单测、本 loop 与计划文档；
输出目录为独立 `decisions.jsonl`，删除即清理。无数据迁移。
