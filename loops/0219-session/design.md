# H19 设计

## 关键决定
1. **会话 = 一个 sqlite 文件**（`session-<n>.sqlite`），`--new` 只是序号 +1。
   不去猜 durable 的 `createConversation` 参数——文件级隔离更直白、可备份、可删、可 ls。
2. **项目级 home**：`~/.myos/projects/<slug(cwd)>/`。
   之前所有项目共用一个 `~/.myos`，A 项目上下文会污染 B 项目，且 `ls` 无从分组。
3. **`myos ls` 依赖 `judgment.recorded{kind:'task_input'}`**。
   发现之前 harness 路径没发这条事件（只有 pi 适配器发），导致 ls 显示不出「上次在做什么」。
   补上之后 ls 才有意义。
4. 恢复不需要新机制：同 home + 同 session 序号 → durable 的 `root()` 天然复用。
