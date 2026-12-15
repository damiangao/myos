# 60 分怎么算：基础功能对标 pi

> 触发（2026-12-10，用户）：**「你这全部做完可能只有 40 分，你基础功能要对标 pi 才能够 60 分。」**
>
> 所以 60 分不是"把我列的 6 项修完"，而是**基础功能与 pi 逐项对齐**。
> 这份文件定义那个清单和判据，等你点头再开工（验收标准要你批）。

---

## 1. 打分结构（合计 100）

| 段 | 分值 | 含义 |
|---|---|---|
| **A 基础功能对标** | **60** | pi 有、我们没有的东西；这是及格线 |
| B 打磨 | 20 | 已有能力的质量（滚动、过滤、补全、主题、状态行细节） |
| C 差异化 | 20 | MYOS 独有的：事件流、rubric/judge/配对比较、recipe/固化 |

**A 段全部达成 = 60 分。** 我现在 20 分，差的是整个 A 段，不是那 6 项打磨。

## 2. A 段清单（60 分，按"没有就没法日常用"排序）

### A1 会话与上下文（20 分）

| 项 | pi 的行为 | MYOS 现状 |
|---|---|---|
| `/resume` 选择器（可搜、可跨目录） | `SessionSelectorComponent` + `fuzzyFilter`，Tab 含其它目录 | 有选择列表，无过滤、无跨目录 |
| `/name` 会话命名 | 设置显示名 | ✅ meta 文件，选择器与 `/session` 都显示 |
| `/session` 会话信息与统计 | 当前会话的模型/token/成本 | ✅ 模型/档位/上下文/累计用量与成本 |
| `/compact [指令]` 手动压缩 | 可带自定义指令 | ✅ 三态按本次任务结果判定：成功（摘要进入下一轮，已验）/ 无内容可压缩 / 失败（报错误原因）；重复执行不再假报成功 |
| `/fork` 从某条消息分叉 | 新会话，从该消息起 | ✅ durable 原生 `fork(at)`，父子关系进索引 |
| `/tree` 会话内导航 | 分支树 | 🟡 会话级选择器（缩进父子、Enter 切到该会话）；分支折叠与逐条消息定位未做，界面已写明 |
| `/clone` 复制当前分支 | 新会话副本 | ✅ 在末尾 fork |
| `/copy` 复制上一条回答 | | ✅ |
| `/export` 导出 | HTML / JSONL | 🟡 Markdown（对话 + 用量）；HTML/JSONL 未做 |
| **resume 后看到完整历史**（含工具调用） | 回放整段 | 部分（只有正文，无工具） |
| `/btw` 旁问（Claude Code 有） | 用当前上下文回答，不写进历史、不占上下文 | ✅ 一次直连模型调用，答案走浮层，事件流里无记录 |

### A2 输入（10 分）

| 项 | pi 的行为 | MYOS 现状 |
|---|---|---|
| `@file` 引用文件 | 命令行参数 + 输入框内 @ 补全 | ✅ 输入 `@` 有文件补全（走 `fd`），提交时带内容进消息并记 `task_input.files` |
| 图片输入 | 粘贴图片（ctrl+v）+ `@pic.png` | ✅ 剪贴板读图（pi-tui）、`@图片` 直接带图、`read` 工具原生读图、缩放用 pi-durable 的 Photon 实现 |
| 多行输入 | shift+enter / ctrl+j | ✅（Editor 自带，但提示里没写） |
| 粘贴大段文本 | 括号粘贴、paste marker | 未验证 |
| 命令 + 文件双补全 | `CombinedAutocompleteProvider` | ✅ 直接用 pi-tui 的实现（需 `fd`） |

### A3 模型与设置（8 分）

| 项 | pi 的行为 | MYOS 现状 |
|---|---|---|
| `/model` 选择器 | 列表选择、Ctrl+P 循环 | ✅ 列表 + 打字筛选（Ctrl+P 循环未做） |
| `/settings` | 图形化设置 | 🟡 只读视图（模型/档位/上限/信任/模板数）+ 说明改哪里；不做万能面板 |
| `/thinking` | 按模型校验 | ✅ |
| `/login` `/logout` | 凭据管理 | ❌ **拒绝**：env + `~/.pi/agent/auth.json` 是唯一凭据来源，再做一套就是第二个凭据库 |

### A4 可见性（12 分）— 决定"信不信它"

| 项 | pi 的行为 | MYOS 现状 |
|---|---|---|
| footer：↑↓ 用量、缓存命中率 | 两行布局、右对齐、超宽截断 | 无 |
| footer：`$` 成本 | `calculateCost` | ✅ 已接（sol 12k/400 ≈ $0.0288） |
| footer：上下文占用 | `estimateContext` + 窗口 | ✅ 用最近一次 usage 推算，显示 `%/窗口 (auto)` |
| 工具调用渲染 | 名称 + 参数 + 结果折叠，含 diff | ✅ `⏺ grep …` + `\|_ 首行(+N 行)`，Ctrl+O 展开全文；事件按 call_id 成对记录，>2000 字节落 blob |
| 长输出滚动 | `ScrollView` | ✅ 默认全屏（alt screen）+ ScrollView，PageUp/PageDown 翻 |
| 重试/压缩过程可见 | 状态提示 | ❌ 仍缺 |
| 上下文压缩自动触发 | 阈值 + `modelOverrides` | 从未触发过 |

### A5 项目与扩展（10 分）

| 项 | pi 的行为 | MYOS 现状 |
|---|---|---|
| 项目信任 | 启动询问，默认不信任 | ✅（刚补） |
| skills 作为 `/skill:name` 命令 | | ✅ 与 `skill` 工具共用一份 discovery |
| prompt 模板 | | ✅ `~/.myos/prompts/*.md`，文件名即命令，替换语法同 pi |
| MCP 管理 `/mcp` | 含 OAuth、工具暴露控制 | ❌ |
| `/reload` | 重载 keybindings/extensions/skills/templates/themes | 只有扩展与 skills |
| `/hotkeys` | 列出当前键位 | ✅（显示常用键与冲突） |
| keybindings 自定义 | | ❌ 未做（pi-tui 有 KeybindingsManager，接线即可） |
| 主题 | 内置多套 | 极简一套 |

> 注：subagent 与 MCP 在 pi 里是扩展/内置能力，但对你是**日常主力**，所以 subagent 归 A 段
> （见 `docs/plan/m2-subagent.md`），MCP 排在 A5 末位。

## 3. B 段打磨（20 分）

S2–S7 那些：ScrollView 之外的行距/对齐、`fuzzyFilter`、`CombinedAutocompleteProvider`、
状态行配色分级、`ConversationTranscript` 的分页与 gap、外部编辑器、`/changelog`。

## 4. C 段差异化（20 分，已有）

事件流与 `run.*` 语义、rubric / judge / 配对比较（α 0.89）、recipe 执行、覆盖率。
**这段现在就该有分**——它是 MYOS 存在的理由；但因为 A 段没及格，用不上。

## 5. 判据写法（每项一条，用户可见）

举三个例子，其余同格式：

- `/resume`：打 `/resume` 出现列表；输入 `ab` 只剩 id 含 `ab` 的会话；Tab 能看到其它目录的会话
- footer 成本：跑一次真实问答后，`myos show <run>` 与 TUI footer 都显示非零金额，波动与账单同量级
- `@file`：输入 `看下 @src/cli.ts` 时出现文件补全；发送后模型读到的是该文件内容

## 6. 批次（每批做完让你打分，不一次推完）

| 批 | 内容 | 完成后预估 |
|---|---|---|
| 1 | A4 可见性（footer 用量/成本/上下文 + ScrollView + 工具渲染 + 重试可见） | 20 → ~35 |
| 2 | A1 会话（选择器过滤、name/session/compact/copy/export、fork/clone/tree） | ~45 |
| 3 | A2+A3 输入与模型（@file、图片、选择器、settings、login） | ~55 |
| 4 | A5 扩展（skill 命令、prompt 模板、hotkeys、keybindings、主题）+ 首批 subagent | ~60 |

## 7. 需要你点头的两件事

1. **A 段这 18 项是不是"基础"？** 有没有该加/该删的（比如 `/tree` `/clone` 你平时用吗）
2. **批次顺序**：先可见性（1）还是先会话（2）？

---

## 8. 每项的 durable 判断（2026-12-10 补）

> 用户要求：**「对这些功能要有自己的 durable 判断，不要照抄。」**
>
> 判断标准只有三条：
> 1. 这份数据在 durable 里已经有归宿吗？有就用它，**不许另存一份**
> 2. 断线/崩溃/换机之后，这个功能还能恢复吗？（durable 的第一性：事件与状态可重放）
> 3. 它是为"测量"服务，还是只是手感？——只服务手感的不许污染事件流

| 项 | 判断 | 在 durable 里对应什么 |
|---|---|---|
| `/resume` 选择器 | **改造** | 会话＝一个 sqlite 文件（已是 durable 存储），列表读文件系统元数据；`fuzzyFilter` 来自 pi-tui。不引入"会话索引表" |
| `/name` | **改造** | 名字是会话元数据，用 durable 的 `Conversation.createOptions`/文档存，**不写进事件流**（重命名不是发生过的事） |
| `/session` | **改造** | 统计从 `UsageDoc` + 事件流**算**出来，不存第二份 |
| `/compact` | **采用** | 直接用 `conversation.compact(instructions)`；结果落 `context.compacted` 事件，与自动压缩同一条路径 |
| `/fork` | **采用** | durable 原生 `forkConversation(parentId, at)`；分叉≠复制文件，且新会话继承父历史指针 |
| `/tree` | **采用（延后）** | 同上，durable 的分支语义本来就支持；但 UI 复杂，排在 fork 之后 |
| `/clone` | **采用** | durable fork at head 即 clone；不需要单独实现 |
| `/copy` | **采用（本地）** | 纯本地剪贴板，不落盘、不进事件 |
| `/export` | **改造** | 从**事件流 + 转录**导出，不是导出 pi 的 session 格式；导出内容可重放 |
| `/share` | **拒绝** | 上传到第三方 = 把客户代码发出去，且要钱。MYOS 是本地工具，不做 |
| `@file` | **采用** | 提交前展开文件内容，并在事件里记 `files: [...]`（轨迹要能看出"当时看的哪个版本"） |
| 图片粘贴 | **延后（有判断）** | pi-ai 支持 image content，durable 能存；但成本与隐私都放大。等有真实用例再做 |
| `/model` 选择器 | **采用** | 选择器是 UI，落到 `conv.configure({model})`——已被事件记录（`run.started.model`） |
| `/settings` | **改造（最小）** | 只暴露 durable 里真实存在的设置（compaction / maxTurns / retry），不做"万能设置面板" |
| `/login` `/logout` | **拒绝（有判断）** | MYOS 的凭据来源是 env 与 `~/.pi/agent/auth.json`；再做一套 OAuth 等于第二个凭据库，违背"单一真相" |
| footer 用量/成本 | **采用** | 用量来自 `UsageDoc`，成本用 pi-ai 的 `calculateCost`，上下文用最近一次 usage 推算。**不新增计数器** |
| 工具调用渲染 | **采用** | 渲染的数据来自事件流（`tool.called`），UI 只是呈现 |
| 滚动 `ScrollView` | **采用** | pi-tui 现成组件，纯 UI |
| 重试可见 | **改造** | 数据源是 `pi.live.generation.retry`（durable 的 live 文档），不额外记事件（重试是过程，不是结果） |
| 压缩自动触发 | **采用** | durable 出厂行为，只需把阈值放进 profile |
| skills as `/skill:name` | **采用** | 与现有 `skill` 工具同一份 discovery 结果，不新增索引 |
| prompt 模板 | **采用** | 文件即真相（`~/.pi/agent/prompts/*.md`），不建库 |
| `/mcp` | **暂不做（M2 外）** | 需要进程管理与 OAuth；先把基础功能做完 |
| `/hotkeys` + keybindings | **采用** | pi-tui 有 `KeybindingsManager`，直接 import，配置走文件 |
| 主题 | **采用（最小）** | pi-tui 的 `styleText`；先只保证深色可读 |
| `/changelog` `/bug` | **拒绝** | 属于 pi 的产品运营，MYOS 不做 |

### 三条由此得出的硬规矩

1. **不进事件流的东西**：重命名、主题、键位、UI 开关——这些是"配置"，不是"发生过的事"。
2. **不另存一份的东西**：用量、成本、会话列表、会话统计——全部从 durable 的文档与事件**算**。
3. **不做的功能要写理由**：`/share`、`/login`、`/changelog` 明确拒绝，理由写在这里，避免下次又讨论一遍。

## 改题记录

| 日期 | 改动 | 理由 |
|---|---|---|
| 2026-12-10 | 图片输入从「延后」改为 **A 段基础**（用户：「图片肯定要做啊，基础功能」「btw 也是我想要的功能」） | 多模态是日常需求，不属打磨 |
| 2026-12-10 | 主题、keybindings 自定义从 A5 移到 **B 段打磨**（待用户确认） | 不改变「能不能干活」；默认主题与默认键位够用 |
