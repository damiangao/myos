# Collab（多 agent 协作）v0.1

> 立场：**这是待验证的假设，不是要交付的功能。**
> 先例证据倾向保守，所以默认不做；要做得先测出好处。

---

## 1. 三条先例（决定了我们为什么保守）

| 来源 | 结论 |
|---|---|
| **MAST**（Berkeley 2025, arXiv 2503.13657，1600+ 轨迹 / 7 框架） | 多 agent 相对单 agent 的提升常常很小；给出失败分类学 |
| **Cognition《Don't Build Multi-Agents》**（2025-06） | 失败集中在两处：缺乏共享上下文、上下文溢出。真正跑通的是**写入单线程**的那类 |
| **Anthropic 多 agent research system**（2025-06） | agent 约 4× chat 的 token，**多 agent 约 15×**；只在高价值任务上划算 |

推论：**多 agent 是拿 15 倍成本换不确定收益。** 所以本项目不把「支持多 agent」当目标，
把它当一个必须用数据说服人的假设。

---

## 2. 允许的形态（只有三种，且都受限）

### 2.1 `delegate`：子 agent 只读，回结构化结果

```
主 agent（唯一写者）
   ├─ 派发子任务 → 子 conversation（独立上下文、独立 store）
   └─ 子 agent 只能 read / 只返回 {result, evidence_refs}，不得写文件
```

- **单写者**：只有主 agent 能写。这是 Cognition 那条结论的直接落地。
- 子 agent 的输出必须结构化并带证据引用（`rubrics.md` §5 同一条规则，防编造）。
- 子 agent 的 token 计入主 run 的成本（否则成本归因会漏）。

### 2.2 `peer`：跨机器/跨人的消息

用 **durable signal**（`defineSignal` / `deliverSignal` / `readSignal`）而不是长轮询：

| 现在的 peer_bridge | 用 signal 的差别 |
|---|---|
| `wait(timeout=50)` 长轮询 | 消息落库后唤醒，不需要轮询 |
| 重启只重放最近 200 行 | 消息即状态，不依赖重放 |
| 无幂等 id | `requestId` 去重 |
| 无会话线 | 用 `correlation_id` 串起一轮对话 |

边界：peer 只用于**跨机器**。同机协作用 `delegate`，不走网络。

### 2.3 `shared-memory`（共享上下文的多 agent）

**不做。** 这是 MAST 与 Cognition 都点名的失败源，而且我们没有任何证据说它值得 15 倍成本。

---

## 3. 上线门槛（这条是硬规则）

任何 collab 形态要进主线，必须先跑一次对照实验：

```
同一批 case × 同一 rubric
  A 臂：单 agent
  B 臂：单 agent + delegate（或 peer）
比较：Δ 质量（三值判定） + Δ 成本（冷缓存口径）
```

判据（不需要领域知识，只需要算术）：

- 质量**显著变好**且成本增量在预算内 → 可以上
- 质量在噪声内且成本更高 → **拒绝**
- 测不出（判别力不足）→ 先扩 case，不许「凭感觉先上」

这条规则的意义：把「要不要多 agent」从技术品味问题变成算术问题。

---

## 4. 第一代明确不做

- 自由对话的多 agent（agent 之间互相聊）
- 并行写同一份产物
- 共享上下文（同一 conversation 多 agent 并发）
- 15 倍成本换不明确收益的任何方案

---

## 5. 与「覆盖率」的关系

collab 不提高覆盖率；它只在已有任务上换质量或速度。
所以它的优先级**低于**「能日常用」的基础能力——覆盖率上不去，collab 连实验数据都没有。

---

## 6. 本版已知不确定

1. 子 agent 的上下文注入多少：全量 fork 还是摘要。Cognition 的警告在此处最相关。
2. peer 的身份与鉴权：单用户跨机场景下可能只需要一个共享 token。
3. delegate 的深度（子 agent 能否再派子 agent）：先限死 1 层。
