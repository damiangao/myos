# L05 记录

## 真实跑通
`myos host "只回复两个字：收到" --home /tmp/myos-h1` →
5 条事件：run.started → judgment.recorded(task_input) → node.started → node.succeeded → run.finished
usage 实测：input 12270 / output 2 / cacheRead 4992 / costReported 0.0037

## 两个发现
1. **一次简单问答 input 就有 12270 token**，其中 cacheRead 4992。这说明系统提示与工具定义占了绝大部分。
   → 对成本模型的含义：固定开销远大于内容开销，所以「省 token」的主要杠杆是减少工具与压缩提示，不是省用户的话。
2. `--tools ""` 传空串并不等于禁用工具。要禁用应该用 `--no-tools`。记下来，别踩第二次。

## gap
- gap-5：交互式（RPC）没有做，日常使用还需要它。单独排一个 loop。
- gap-6：`agent_settled` 在 Ctrl-C/超时场景是否一定出现，未实测；目前靠「没见到就标 truncated」兜底。

## 改题
无。
