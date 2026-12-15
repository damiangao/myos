# H14 设计

## 数据来源
durable 的 `conversation.watch()` → `value.docs['pi.live']`：
- `generation.message`：节流的在途回复（增量）
- `tools[]`：当前工具轮次

不自己造流：pi-ai 的 delta 事件在 durable 内部被节流后写入 `pi.live`，直接读它就够了。

## 三个坑（实测踩到）
1. **watch 的增量落后于最终提交**：末尾几个字没打出来。
   → 结束时用 `answer.startsWith(streamed)` 补差量；不匹配则整段重打。
2. **没有回调时不能挂 watch**：否则每次 chat 多一份开销。用 `o.onProgress` 存在与否做开关。
3. **CLI 里 `streamed` 初值写成 boolean**：导致「有没有增量」和「打了什么」混在一起。
   改成累积字符串，两个问题一次解决。

## 已知偏差
- 增量粒度受 durable 的节流策略限制，不是逐 token。
- 工具调用只报名字，不报参数与输出（后续可加）。
