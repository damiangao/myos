# H17 设计

## 关键判断
中断不是「杀进程」，是「让 durable 自己收尾」。硬杀会丢：已产生的工具结果、usage、会话状态，
下次 resume 时上下文断裂。

## 实现
- `runInHarness({ signal })`：监听 AbortSignal → `conv.abort(context)`。
- 已 abort 的信号立即生效（不等到 submit 之后）。
- `run.finished.status = 'aborted'`，并补一条 `node.failed {reason:'aborted_by_user'}`，
  这样「为什么这次没有答案」在事件流里可查，而不是看起来像正常结束。
- CLI 用 SIGINT → AbortController，收尾后 `process.off`。

## 已知偏差
- 中断后仍然会等待 `settled` 返回（durable 的 abort 会等到 idle），所以不是一个瞬时返回。
- 没有做「中断后继续」的 UI（`chat --continue` 还没做）。
