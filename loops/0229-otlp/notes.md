# H29 OTLP 导出（Langfuse / TLS Trace）

## 用户给了什么
火山引擎 TLS Trace 的接入方式：Langfuse SDK → OTLP/HTTP。
我看到的真正关键信息是 **endpoint + 三个 header**，而不是 Langfuse SDK。

## 决定：不装 SDK，自写 100 行 OTLP
- 我们的事件流**已经是**要发的东西；SDK 的自动埋点帮不上忙
- 少 ~20 个依赖，符合「零原生依赖」
- 同一份数据可发 Langfuse / Jaeger / Phoenix / 任意 OTLP 后端（换后端只改 endpoint + headers）

## 映射
run → 根 span；node → 子 span（带 token）；tool → 子 span；
**人的判断 → 根 span 的 event**（判断要能直接在 trace 上看，这是它与普通日志的区别）。

## 隐私默认
默认只发长度与 id，不发正文。`MYOS_OTEL_CONTENT=1` 才发。
理由：对话里有客户信息，也有生活内容。

## 实测
真实 TLS 端点，合成 run（1 根 + 1 节点 + 1 judgment event）→ `{"ok":true}`。

**诚实边界**：HTTP 200 只证明"送达"，不证明后端解析正确——
需要在 Langfuse 面板上确认才能说"能用"。

## 没做
session 级父 span（多轮关联）、采样策略、完整对话导出。
