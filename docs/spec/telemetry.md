# Trace 导出（OTLP）v0.1

> 触发（2026-12-09）：用户提供火山引擎 TLS Trace 的 OTLP 接入方式（Langfuse SDK → OTLP/HTTP）。
>
> 决定：**不接 Langfuse SDK，只实现 OTLP 导出。** 理由见 `deps.md` §2.2——
> 绑厂商 schema 会让「可观测性的形状」反过来决定核心数据模型。

---

## 1. 为什么自己写 100 行而不用 `@langfuse/*` + `@opentelemetry/*`

| 方案 | 依赖 | 换来什么 |
|---|---|---|
| 装 SDK | `@langfuse/tracing` `@langfuse/otel` `@opentelemetry/sdk-node` `@opentelemetry/exporter-trace-otlp-http` 等 ~20 个包 | 自动埋点（我们不需要，事件流已经是结构化的） |
| 自写 OTLP JSON | 0 | 同一份数据可发往 Langfuse / Jaeger / Phoenix / 任意 OTLP 后端 |

我们的事件流**已经是**要发的东西；SDK 帮不上忙，只会增加体积与版本耦合。

---

## 2. 映射

| MYOS 事件 | OTLP |
|---|---|
| `run.started` → `run.finished` | 根 span（`run <id>`），带 model / memory / status |
| `node.succeeded` | 子 span，带 token 用量 |
| `tool.called` | 子 span（`tool <name>`，带 `tool.call_id`） |
| `tool.result` | 子 span（`tool <name> result`，带 `tool.call_id` / `tool.is_error` / `tool.result.bytes`；正文只在 `sendContent` 时发） |
| `judgment.recorded{kind:'verdict'}` | 根 span 的 **event**（人的判断要能直接在 trace 上看） |

**id 稳定**：`traceId = sha256("trace:"+run_id)[0:32]`，`spanId = sha256(...)` 类推。
重发同一 run 不会产生重复 trace 树，便于后端去重与回放。

---

## 3. 三条硬规则（沿用 deps.md §3）

1. **旁路**：导出失败不抛、不重试阻塞、不影响 run。默认静默，`MYOS_OTEL_VERBOSE=1` 才打错误。
2. **不产生数据**：后端里的一切都能从本地事件流重建。
3. **默认不发正文**：只发长度与 id；`MYOS_OTEL_CONTENT=1` 才发 prompt/输出/参数原文。

第 3 条是隐私默认值——你的对话里有客户信息、也有生活内容。

---

## 4. 配置

```bash
export OTEL_SERVICE_NAME=myos
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="https://tls-cn-shanghai.volces.com:4318/v1/traces"
export OTEL_EXPORTER_OTLP_TRACES_HEADERS="x-tls-otel-tracetopic=...,x-tls-otel-apikey=...,x-tls-otel-region=cn-shanghai"
```

- 变量名沿用 OTEL 标准，所以换后端只改 endpoint + headers。
- 未配置时完全禁用（零开销、零网络）。
- 可选：`MYOS_OTEL_CONTENT=1`（发正文）、`MYOS_OTEL_TIMEOUT_MS`（默认 3000）。

---

## 5. 实测

用真实 TLS 端点发一条合成 run（1 根 span + 1 节点 span + 1 judgment event）→ `{"ok":true}`。

**未验证**：数据是否在 Langfuse 里正确显示（需要他的账号面板确认）。
这里必须诚实：HTTP 200 只证明"送达"，不证明"后端能正确解析我们的 JSON"。

**2026-12-10 实况：已连通，并在面板里亲眼看到。**

- 之前的失败：`HTTP 400 MissingAuthField`——`x-tls-otel-apikey` 为空、tracetopic 用的是旧值
- 修正后 `myos otel check` 返回 200 并打印 traceId（`5cad39b721a2c6c184eafa057b0eb70c`），
  用户在该 TLS 面板里搜到对应 trace = **端到端确认**，不只是"送达"
- 自检：`myos otel check` 先查配置（端点后缀、空 header），再发最小 trace；
  失败时带后端原始错误，会话内每会话提示一次（不再静默）

---

## 6. 还没做的

1. **不在 trace 里带完整对话**：现在只有节点级输出与工具名/参数。要看整段上下文还得去本地事件流 + 转写。
2. **没有 session 级关联**：同一会话的多轮 run 之间没有共同父 span（可以加 `session.id` 属性）。
3. **没有采样策略**：每轮都发，量大时要加。
