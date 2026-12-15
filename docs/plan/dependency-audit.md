# 依赖审计：哪些能力该直接 import，别再自己写

> 触发（2026-12-09，用户）：**「你其他功能到底有没有用上 pi 自己的东西啊？先看看有什么能力可以直接 import 的，然后再开发吧。」**
>
> 结论先说：**一半的自研是重复劳动**。有三个包摆在依赖里（`pi-tui` / `pi-durable` / `pi-ai`），
> 我们只用了它们最表面的部分，然后自己写了本该由它们提供的东西。

---

## 1. 已经正确用上的

| 能力 | 来自 | 用在哪 |
|---|---|---|
| `Harness` / `Conversation` / `openNodeSqliteStorage` | pi-durable | 会话与任务底座 |
| `createRegistry` / `defineExtension` / `defineTool` / `hook` | pi-durable | 工具与权限装配 |
| `createReadTool` 等四个内置工具 | pi-durable/tools | read/write/edit/bash |
| `AssistantEntry` / `getSupportedThinkingLevels` / `clampThinkingLevel` / `uuidv7` | pi-ai / durable | 答案落库、档位校验、会话 id |
| `createModels` / `createProvider` / `envApiKeyAuth` | pi-ai | 模型与凭据 |
| `Editor` / `Markdown` / `Text` / `Container` / `SelectList` / `Loader` | pi-tui | TUI 基础件 |

## 2. 自己造了轮子：该换的（按影响排序）

### 2.1 费用一律是 0（最严重）

`relayModel()` 把 `cost` 写死成 0，`calculateCost()` 从来没被调用。结果是：

- `run.finished.usage.cost` 恒为 0
- 你说"这次 sol 花了 30 美元"，**MYOS 自己一分钱都算不出来**
- 预算闸门（`docs/ops/budget.md` §4）永远不可能触发

pi-ai 导出 `calculateCost(model, usage)`，只要模型的 `cost` 字段填对（中转的真实单价），
就能算出每次调用的钱。这条不做，测量链在成本维度上是空的。

### 2.2 转录区不是 ScrollView（体感最差）

`chat-viewport` 在 pi 里是 `ScrollView` + `VStack`，我们是裸 `Container`：内容只增不减、
翻不回去。长输出顶满屏幕就是这个原因。`ScrollView` 直接可 import，还带 `follow: 'end'`（跟随末尾）
和滚动条。

### 2.3 历史/转录是自己拼的

`pi-durable` 导出 `ConversationTranscript`：负责分页、缺口（gap）、"加载更早"，
并且和 `watch()` 的窗口语义对齐。我们的 `history()` 是「取最近 N 条、反向、拼文本」，
没有 gap 概念——一旦压缩过（老条目被摘要替代），我们回放出来的东西是错的。

### 2.4 命令补全只补斜杠

`pi-tui` 导出 `CombinedAutocompleteProvider`：命令 **+ 文件路径** 补全。我们自写的
`SlashAutocomplete` 只补命令。打字时想补一个文件名做不到。

### 2.5 会话选择没有过滤

pi 的会话选择器用 `SelectList` + `fuzzyFilter`（都在 pi-tui 里）。我们只用了 `SelectList`，
只能用方向键一条条挪。会话多了就难用。

### 2.6 手写的文本提取

`textOf()` / `toolCallsFrom()` 这类函数在 pi-ai/durable 里有对应能力
（`contentText` 等导出）。不是bug，但重复。

## 2.9 已升级到 pi 1.9.0（2026-12-10）

`pi-tui` / `pi-durable` / `pi-ai` / `pi-coding-agent` 全部 1.8.0 → **1.9.0**，
142 断言 + 全部 TUI 冒烟通过。

1.9 的变化对我们有用的：
- `/model` 与 `/scoped-models` 支持模型的 `label` / `rank`（带搜索与排序）——我们做模型选择器时可以直接用
- `ProviderModelConfig` 补了 `samplingParamsByThinkingLevel`（中转模型细化档位参数时能用）
- 无效 `keybindings.json` 现在会告警而不是静默忽略——我们接键位配置时可以沿用这个行为

1.9 的主要新增（Google AI Ultra 登录、codemode `api()` 查询、llama.cpp 模型排序）与 MYOS 当前阶段无关。

## 3. 建议的替换顺序

| 顺序 | 换什么 | 为什么这个顺序 | 风险 |
|---|---|---|---|
| 1 | `calculateCost` + 填真实单价 | 直接回答"花了多少钱"，预算闸门才有意义 | 单价要准，否则数字也是假的 |
| 2 | `ScrollView` 包转录区 | 试用体感第一项（长输出能不能翻） | 布局要跟着改成 VStack |
| 3 | `fuzzyFilter` 进会话选择 | 会话一多就必需 | 小 |
| 4 | `CombinedAutocompleteProvider` | 补全体验 | 会把文件路径塞进建议，需确认不干扰"只发一句话" |
| 5 | `ConversationTranscript` | 压缩后回放才对 | 较大，等压缩真的触发过再说 |

**不做**：`textOf` 这类重复不急着换——换它不改变任何可见行为。

## 4. 这句话背后的规矩（要写进开发约定）

> **加能力之前，先确认依赖包里有没有。** 有就直接 import，没有才自己写，并在 notes 里写清为什么。

这条和「与既有产品对位要先做能力对照」是一对：一个管**产品行为**别自创，一个管**实现**别自创。
