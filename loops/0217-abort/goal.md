# H17 中断（Ctrl-C 不丢事件）

## 验收
1. 触发中断后调 `conversation.abort()`，不是硬杀进程
2. `run.finished` 恰好一条，status 为 `aborted`
3. 中断前产生的事件仍在（usage 也能拿到）
4. CLI 的 Ctrl-C 接到同一个信号
