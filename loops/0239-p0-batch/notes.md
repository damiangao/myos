# H39 P0 收口：compact 实测、工具结果进事件、/tree 交互

## /compact（用户判定 P0）
之前只回「已开始压缩」，没有下文。现在：
- `harness.waitForTask` 等任务结束，从最新的 `pi.compaction` 条目读摘要正文
- 只在真的产出摘要时才记 `context.compacted{trigger:'manual'}`；短会话是 no-op，不记
- 短会话明确回「当前上下文还不需要压缩」
实测：8 段 × 6k 字的长会话产出摘要并记事件；真机短会话如实说不需压缩。

## 工具结果进事件（用户：粒度问题是否走火山云可观测？）
判断：**不能替代**。OTLP 是旁路，配错就丢（我们刚栽过 `MissingAuthField`）；固化要能重放「当时模型看到什么」。
分工：大内容本地落 `blobs/<hash>.txt`（内容寻址），事件只存引用；同一份数据再导 OTLP 供面板查看。
实现：`EventStore.blob()`、`toolResultsFrom()`、`tool.result` 事件（≤2KB 内联，超出落 blob）。

## 折叠显示
`⏺ grep "pattern":...` 下面一行 `|_ src/a.ts:1: ... (+N 行)`。完整内容在事件/blob，界面只放摘要。

## /tree
从文本树改成选择器：缩进父子、附首句与"当前"标记、Enter 切过去、Esc 取消。

## 断言
155 → 156；`npm run check:comments` 与 5 项 spec 验收全绿。

## 评审后返工（2026-12-10）

评审发现四类问题，逐条修：

1. **`/compact` 假成功 / 吞失败**：改为按本次 durable 任务 `outcome` 判定。成功→记 `status:'compacted'`；
   无内容→`noop` 且不记事件；失败→`status:'failed'` + 错误原因。摘要长度从本次写的条目里取，剥掉 durable 的
   `<summary>` 包装。去掉未经验证的"替换 N 条"。
   测试：第二次压缩无新轮次 → noop、零模型请求、零新事件；摘要模型报错 → failed；摘要确实进入下一轮上下文。
2. **工具事件漏记和乱序**：`toolEventsFrom` 一次遍历产出 call/result 交替序列，按 `call_id` 配对；
   `entriesSince` 分页到本轮边界（原来固定 30 条，36 个结果只记到 22 个）。空文本（图片）结果也记，带 `blocks`。
   内联阈值改按字节（1000 个汉字 = 3000 字节，不再内联）。
3. **工具折叠不可展开**：每个结果一个块，`Ctrl+O` 全局展开/收起（对齐 pi 的 `app.tools.expand`）。
4. **`/tree` 是会话级**：界面与验收表都改成"会话级"，分支折叠与逐条消息定位列为未做。
5. **火山云只看得到调用**：OTLP 增加 `tool.result` span（call_id / is_error / bytes / 可选正文），
   之前那条"结果已能在面板查看"的结论撤回。

验证：160 断言、5 项 spec 验收、注释英文检查全绿；PTY 实测 Ctrl+O 生效、4001 字节结果落 blob。
