# 扫包结果：pi 提供了什么，我们用了多少，错在哪

> 触发（2026-12-10，用户）：**「你应该先扫一遍 pi 的包，然后再看你自己做了多少蠢事情。
> 我打回这个试用，如果阈值是 60 分，我现在只打 20 分，因为我连最基本的 resume 都无法正常使用。」**
>
> 这份文件是自查，不辩解。评分 20/100 接受。

---

## 0. 先说结果

| 包 | 导出能力 | 我们用到的 | 比例（粗算） |
|---|---|---|---|
| `pi-tui` | 组件 20+ / 工具函数 10+ | `Editor` `Markdown` `Text` `Container` `SelectList` `Loader` `ProcessTerminal` `TuiMainScreen` `matchesKey` | ~1/3 |
| `pi-durable` | 会话/任务/文档/用量/转录 | `Harness` `Conversation` `createRegistry` `defineExtension` `defineTool` `hook` `AssistantEntry` `DEFAULT_COMPACTION_POLICY` | 底座用了，**观测层完全没用** |
| `pi-ai` | 模型/凭据/成本/重试/溢出判断 | `createModels` `createProvider` `envApiKeyAuth` `getSupportedThinkingLevels` `clampThinkingLevel` `uuidv7` | ~1/4 |

## 1. 我做的蠢事情（按严重度）

### S0 · resume 回放是坏的（用户直接打回的原因）

**症状**：`myos --resume <id>` 进去看不到之前的对话。

**根因两层，都是我的错**：
1. **回放功能压根不存在**——我先做了"退出时打印 resume 命令"，却没做"resume 后把对话显示出来"。
   一个功能只做了一半就宣布完成。
2. **STATE.md 被塞进用户消息**（为了保 prompt cache）。于是即使回放，第一条也是几千字的
   STATE 全文，真正的提问被淹没。应该进系统提示。

**已修**：STATE.md 进系统提示；用户消息只带记忆召回；`submit` 时用 `entry.data.text`
存"用户原话"，回放取它。验证：
```
── 之前的对话（最近 4 条） ──
 你 ▸ 记住数字 7391，只回复 OK
 好的
 你 ▸ 刚才的数字是多少？只回复数字
 7391
```

**教训**：**"状态持久化"和"状态可见"是两件事。** 只做前者等于没做。

### S1 · 费用恒为 0，等于没有成本维度

`relayModel()` 把 `cost` 写死 `{0,0,0,0}`，`calculateCost()`（pi-ai 导出）从未调用。
所以你说"这次花了 30 美元"，MYOS 一分钱算不出来；`docs/ops/budget.md` 的闸门永不触发。

### S2 · 转录区不是滚动区

pi 用 `ScrollView` + `VStack`（`chat-viewport.js`）；我们用裸 `Container`。长输出只能顶屏、翻不回去。
`ScrollView` / `VStack` 都在 `pi-tui` 里，我没用。

### S3 · 状态行是手写的阉割版

pi 的 footer 有：`↑↓R W CH%` 累计用量、`$47.584` 成本、`56.9%/1.0M (auto)` 上下文占用、
`visibleWidth`/`truncateToWidth` 做右对齐与超宽截断、分级配色。
我写的是 `目录 · 档位 · 会话id` 一行文本，宽度一超就折行。

### S4 · 回放没走 `ConversationTranscript`

pi-durable 导出 `ConversationTranscript`，负责分页、gap、"加载更早"。我写的是"取最近 N 条拼文本"。
压缩一旦真的触发（老条目被摘要替换），我的回放会是错的。

### S5 · 会话选择没有模糊过滤

`SelectList` + `fuzzyFilter`（都在 pi-tui）是 pi 的做法。我只用了 `SelectList`，只能方向键挪。

### S6 · 命令补全只补斜杠

`CombinedAutocompleteProvider`（pi-tui）连文件路径一起补。我自写了 `SlashAutocomplete`。

### S7 · 用量与上下文占用没有任何展示

`UsageDoc` / `estimateContext` / `settings.retry` / `maxTurns` 都没接。
用户看不到"这次花了多少、上下文还剩多少、还会不会重试"。

### S8 · 用 JSONL 事件流自己记了一份

`pi-durable` 的 `UsageDoc`、`LiveDoc`、`InboxDoc` 已经是"可订阅的会话状态"。
我们又用 jsonl 记了一套 `run.*` / `tool.called`，两套并行。这不是立刻要改，但**是重复的**。

## 2. 为什么会连续做蠢事（不是借口，是模式）

1. **只看"功能清单"，不看"实现怎么来的"**。所以要你提醒才发现 ScrollView / footer / 补全。
2. **验证靠自己的脚本，不靠真实路径**。resume 我"验过"，但验的是 `openSession` 的
   `history()` 返回值，没验"用户重开终端后看到什么"。这就是 20 分和 60 分的差距。
3. **半成品当完成品报**。resume 只做了"打印命令"，没做"显示历史"就宣布可用。

## 2.5 批 1 已完成的部分（2026-12-10）

| 项 | 结果 |
|---|---|
| 模型元数据 | 改从 pi-ai 目录取（成本/窗口/输出上限/档位），手写的那份全错 |
| 成本 | `calculateCost` 接入：sol 一次 12k/400 ≈ `$0.0288`，deepseek ≈ `$0.0041` |
| footer | 两行、右对齐、超宽截断（`visibleWidth`/`truncateToWidth`），字段照 pi：`↑↓R W CH% $ 上下文 (auto)` |
| 工具可见 | `⏺ grep "pattern":"createRegistry"`、`⏺ read "path":…` 出现在对话流里（含快工具补报） |
| 滚动 | ✅ 已做：默认全屏（`TuiAltScreen.setLayoutRoot` + `ScrollView` + `VStack`），PageUp/PageDown 翻；`--inline` 保留主屏模式 |
| 主题 | ✅ 改用 pi 的 `getMarkdownTheme` / `getSelectListTheme` / `initTheme` |

## 3. 修复顺序（先做能用，再做好看）

| 顺序 | 修什么 | 验收方式（必须是用户可见的现象） |
|---|---|---|
| 1 | **费用**：`calculateCost` + profile 真实单价 | `myos show <run>` 打出本次 `$0.0xx`；与账单同量级 |
| 2 | **状态行**：照 pi footer 两行布局 | 右对齐、超宽截断、含 `$` 与 `↑↓RW CH%` |
| 3 | **滚动**：`ScrollView` 包转录区 | 长输出可上下翻，翻到顶不丢内容 |
| 4 | **会话选择**：`fuzzyFilter` | 打字能筛会话 |
| 5 | **补全**：`CombinedAutocompleteProvider` | 打文件名能补 |
| 6 | **回放**：`ConversationTranscript` | 压缩之后回放仍然对 |

前 3 项做完才算摸到 60 分；4–6 是"不输给 pi"的部分。
