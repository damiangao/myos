# host 适配契约 v0.1（pi）

> L04 已实测完成（2026-12-08）。本文件现在是**已验证**的契约，不再有「待实测」条目。

---

## 1. 职责边界

驱动层做三件事：**起进程**、**转发输入**、**消费事件流**。
驱动层 **不实现** agent loop：不决定调哪个模型、不管理上下文、不做工具调度。

---

## 1.5 边界落在哪：AgentDriver（`src/agent/`）

```
src/agent/driver.ts          接口 + MappedEvent / TokenUsage 类型
src/agent/drivers/pi-cli.ts  唯一认识 pi 的文件（args、JSONL 切分、事件映射）
src/agent/session.ts           不认识任何具体 agent：只发 run.started / run.finished 并落盘
```

**换 agent = 新增一个 `drivers/<name>.ts`，其余零改动。**
driver 返回的是**已映射成 MYOS 事件**的结果，不是原始记录——否则每种原始格式都会泄漏到 host 里，边界形同虚设。

代价（必须承认）：现有 `mapPiStream` 仍在 `adapters/pi.ts`，它是 pi 专有的，随 driver 一起换。

## 2. 调用方式（已验证）

```bash
pi --mode json --session-dir <MYOS_HOME>/pi \
   --session-id <project>-<task> \
   --tools "read,bash,edit" \
   --thinking medium \
   -- "<user message>"
```

要点：

| 关心的事 | 怎么落地 |
|---|---|
| 结构化事件 | `--mode json` → 严格 JSONL 到 stdout |
| 会话可续 | `--session-id` + `--session-dir` → 我们持有会话文件 |
| 工具范围 | `--tools` allowlist / `--exclude-tools` denylist / `--no-tools` |
| 档位 | `--model provider/id` 或 `--thinking level` |
| 启动不发网络 | `--offline`（测试用；真实运行需联网） |
| 一次性执行 | `--print`（`--mode json` 已隐含一次性，见 pi docs cli.md） |

**stdout 只有 JSONL，诊断在 stderr。** 解析必须按 LF 切分——pi 文档明确说 `readline` 不适用（它还会认 U+2028/U+2029）。

---

## 3. 事件映射（已验证）

pi 的 JSON 模式按固定顺序发事件。映射到 MYOS（`event-model.md`）：

| pi 事件 | MYOS 事件 | 备注 |
|---|---|---|
| `session`（首条） | `run.started` | 取 id / cwd / version |
| `turn_start` | — | 不单独落，turn 是 pi 的概念 |
| `message_start`（assistant） | `node.started` | resolved_with 留空，参数在 message_end 里 |
| `message_update` | — | 只有增量，不入事件流（体积） |
| `message_end`（assistant） | `node.succeeded` | **带 usage**（见 §4） |
| `message_end`（tool） | `node.succeeded` | `toolCallId` / `toolName` |
| `turn_end` | — | 不单独落 |
| `agent_end` | — | **不是结束**：pi 还会重试、压缩、跟进 |
| `agent_settled` | `run.finished` | **唯一的结束信号**；`aborted` 决定 status |

**关键判断：`agent_end` 不是结束。** pi 文档写明：自动重试、溢出恢复、压缩重试、steering、follow-up 都会在 `agent_end` 之后继续。只有 `agent_settled` 表示「没有剩余自动工作了」。
这一条直接回答了原 §4.3 的断言，也解释了为什么不能用「进程退出」当 run 边界。

---

## 4. usage：已确认存在，细节比预期好

一条 assistant 消息的 `usage` 长这样（真实样本）：

```json
{"input":16919,"output":119,"cacheRead":1280,"cacheWrite":0,"reasoning":80,
 "totalTokens":18318,
 "cost":{"input":0.0050757,"output":0.0001428,"cacheRead":7.68e-06,"cacheWrite":0,
         "total":0.00522618,"totalFromProvider":false}}
```

全库统计（8538 条带 usage 的 assistant 消息）：

| 项 | 覆盖 |
|---|---|
| `usage` 存在 | 8538 / 8538 |
| `cacheRead > 0` | 7988 |
| `reasoning > 0` | 3756 |
| `cost.total` 存在 | 5325 |
| `cost.totalFromProvider` | 全为 `false`（或缺失） |

**结论**：成本维度成立。但有两条必须记住：

1. **`cost` 是 pi 用本地价格表算的，不是供应商回报的**（`totalFromProvider: false`）。
   所以：**tokens 是事实，钱是计算**。MYOS 只信 tokens，金额按自己的 profile 价格表重算，并把 pi 的 `cost.total` 记为 `cost_reported` 仅供对账。
2. **`cacheRead` / `cacheWrite` 分开记**。这正好解决「缓存会让成本对比失真」的问题——现在能直接看出一次运行命中多少缓存，而不必靠推断。

其余可用字段：`model`、`provider`、`api`、`stopReason`、`responseId`、`toolCallId`、`toolName`、`toolCall.arguments`。

---

## 5. 中途插话（原 §4.2，已可判定）

JSON 模式下 `message_start`（role=user）出现在流的**确定位置**，所以「第几步之后插了一句」是可定位的。

规则：`interactive` 模式里出现的 user message（除首条外）→ 记 `judgment.recorded(kind=injection)` 并带位置。
`unattended` 模式下不应出现；出现了说明有人干预，该 run 不能进评测（`modes.md` §2）。

---

## 6. 失败与重放

| pi 字段 | 用途 |
|---|---|
| `stopReason` | `stop` / `length` / `toolUse` / `error`；`length` 说明被截断，不能当成功 |
| `responseId` | 重放与去重 |
| `aborted`（agent_settled） | run 被中止 → `run.finished.status = aborted` |
| `willRetry`（agent_end） | 记日志；不影响 run 边界 |

---

## 7. 本版已知不确定

1. `--session-dir` 指向 MYOS_HOME 后，pi 自己的会话文件与我们的事件流是两份数据。是否需要双写，等 L05 实测后定。
2. 中断（用户 Ctrl-C）时 `agent_settled` 是否一定出现：待实测；若不一定，需要 host 侧兜底。
3. claude code 的适配：不在 v0.1。
