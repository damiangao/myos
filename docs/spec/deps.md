# 外部依赖与插件契约 v0.1

> 回答两个问题：MYOS 依赖哪些外部东西；接他们的时候边界在哪。
> 核心原则（写在最前面，因为它决定所有接口的形状）：
>
> **本地写入是主路径，外部上报是旁路。任何外部依赖断开，核心功能不退化，数据不丢。**

---

## 1. 依赖清单

| # | 依赖 | 第一代 | 必需性 | 断开后的降级 |
|---|---|---|---|---|
| 1 | agent CLI（pi） | ✅ 接 | **必需** | 无降级：host 模式不存在，只能退回 ingest |
| 2 | 模型端点（OpenAI 兼容） | ✅ 接 | **必需** | 无降级：判据与 agent 都跑不了 |
| 3 | judge（用模型） | ✅ 接 | **必需** | 退化为确定性检查（见 `rubrics.md`） |
| 4 | 本地磁盘 + sqlite | ✅ 内置 | **必需** | 无降级 |
| 5 | OpenViking（记忆/上下文） | ✅ 接（薄） | 可选 | 退化为本地 `memory/` 目录 |
| 6 | 可观测后端（Langfuse 等） | ⚠️ 只导出，不接 SDK | 可选 | 完全不发；本地事件流仍是唯一真相 |
| 7 | 沙箱（容器 / 远端） | ❌ 不接 | 可选 | 退回 `local-proc` |

---

## 2. 四个插件接口（最小契约）

### 2.1 `Memory`（上下文/记忆）

```ts
interface Memory {
  // 会话开始时注入：返回若干条目，纯文本，无版本语义
  recall(query: string, opts: { project?: string; limit?: number }): Promise<Entry[]>
  // 会话结束后写入：只写「事实/偏好/决定」，不写 recipe/case/rubric
  remember(entries: Entry[]): Promise<void>
}
type Entry = { text: string; kind: 'fact'|'decision'|'preference'; project?: string; ts?: string }
```

**边界（重要）**：**资产不进 Memory。**

| | 记忆（Memory） | 资产（Recipe / case / rubric） |
|---|---|---|
| 有版本吗 | 无 | 有，且要能比较、能回滚 |
| 需要回归测试吗 | 不需要 | 必须 |
| 存哪 | OpenViking 或本地 `memory/` | 本地 store（jsonl + sqlite） |
| 检索方式 | 语义检索 | 按 id / 版本精确取 |

把 recipe 存进记忆库，就等于让"可回滚"这件事失去保证。这是两套语义，不能合并。

### 2.2 `Telemetry`（可观测）

```ts
interface Telemetry {
  span(name: string, attrs: Record<string, unknown>, fn: () => Promise<T>): Promise<T>
  event(name: string, attrs: Record<string, unknown>): void
}
```

**三条硬规则**：

1. **旁路、fire-and-forget**：telemetry 失败不抛、不重试阻塞、不影响 run 的结果。
2. **不产生数据**：外部后端里的一切都必须能从本地事件流重建。它只是另一个视图。
3. **不要求专用 SDK**：第一代只做 **OTLP 导出**，不绑任何厂商 SDK。

> 为什么不直接接 Langfuse SDK：我们的核心模型是**事件流**（append-only、可重放），不是 span。绑到某个厂商的 schema 上，等于让可观测性的形状反过来决定核心数据模型。OTLP 是公共形状，Langfuse / Phoenix / Jaeger 都能吃。

### 2.3 `ModelProvider`

```ts
interface ModelProvider {
  chat(req: { model: string; messages: Msg[]; temperature?: number; maxTokens?: number }): Promise<{
    text: string
    usage: { in: number; out: number }      // 必须返回，否则成本维度失效
    raw?: unknown
  }>
}
```

一个 `openai-compatible` 实现覆盖 Ollama / LM Studio / mlx-lm / vLLM / 任意云 API。

**`usage` 是硬要求**：拿不到就必须显式标 `usage_estimated=true`，不允许静默填 0（`effects.md` §2 的同类问题：把"测不到"记成 0）。

### 2.4 `Judge`

```ts
interface Judge {
  score(input: { case: Case; artifacts: Artifact[]; rubric: Rubric }): Promise<{
    verdicts: { item_id: string; value: 'met'|'partial'|'not_met'|'unknown'; evidence_refs: string[] }[]
    meta: { model: string; rubric_hash: string; attempts: number }
  }>
}
```

**`evidence_refs` 必填**：引不到任何允许来源的判定要丢弃并计 `hallucinated_claim`（`rubrics.md` §5）。

---

## 3. 三条全局规则

**3.1 先落本地，再发外部。**
任何事件/判断/产物，先写本地 store 并 fsync，然后才异步上报。顺序反了，一次网络抖动就会丢数据。

**3.2 外部失败必须可见但不阻塞。**
`myos doctor` 要能报告每个插件的连通状态与最近一次失败；但一个插件挂了不能让 `run` 失败。

**3.3 凭据按用途分离，且评测模式下不注入业务凭据。**
模型 key 允许进评测进程（不然跑不了）；`GITHUB_TOKEN`、云厂商 key、DB 串一律不进（`effects.md` §4）。插件凭据各管各的，不共享一个全局 env。

---

## 4. 第一代的接入深度

| 依赖 | 第一代做到什么 | 不做什么 |
|---|---|---|
| pi | host 承载会话 + 消费事件流 | 不做第二个 adapter |
| 模型端点 | 一个 openai-compatible provider + tier 映射 | 不做重试/路由/降级链 |
| judge | 一个 judge 实现 + α 观测 | 不做多 judge 交叉验证 |
| OpenViking | `Memory` 接口 + 一个实现（recall/remember） | 不存资产、不做检索质量调优 |
| 可观测 | 本地事件流 + `myos show` + 报告 | ~~不做 OTLP 导出~~ → **已接**（`telemetry.md`，2026-12-09） |

**注意**：可观测在第一代是**不接外部后端**的。理由：`myos show` + 代报告已经足够，而接后端会引入一个与"本地自足"相冲突的路径。先用本地视图把需求跑出来，再决定要不要导出。

---

## 5. 本版已知不确定

1. OTLP 导出的粒度（每个 node 一个 span，还是每个 run 一个）：等接的时候再定。
2. `Memory.recall` 的注入预算（多少 token）：第一代固定，不做动态分配。
3. OpenViking 不可用时的本地 `memory/` 要不要参与语义检索：第一代不，纯文件名 + 关键词。
4. `Judge` 是否需要支持"多轮追问"（judge 主动要求补充证据）：不做，会引入不可控成本。
