# H02 记录

## 一个需要注意的 catalog 事实
`claude-opus-5` 的 max output 是 16.4K，而 deepseek/glm/MiniMax 都在 131K~524K。
意味着 strong 档在长输出任务上可能先触顶截断。
→ 之后的判据要把 `stopReason === 'length'` 判为失败，不能算通过。

## 改题
无。四条断言与批题时一致。
