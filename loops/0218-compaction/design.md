# H18 设计

## 关键决定
1. **不重写压缩策略**：durable 已有 `DEFAULT_COMPACTION_POLICY`（reserveTokens 16384 /
   keepRecentTokens 20000 / backgroundTokens 32768）。我们只做「可配置 + 可观测」。
2. **压缩必须可见**：否则「为什么这一轮突然变贵/变笨」无法解释。
   新增事件 `context.compacted`，带 trigger（threshold/overflow/manual）与 blocking。
3. 识别逻辑抽成纯函数 `newCompactions(live, seen)`，便于单测——因为端到端触发不了。
