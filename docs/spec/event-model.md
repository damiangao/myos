# 事件模型 v0.1

> P0。第一批代码就要照它落盘。字段可以加，语义不能随意改。
> 本版刻意只定「什么必须存在」，不定序列化细节。

---

## 1. 一条铁律

**事件是不可变的、只能追加的。** 任何"更新"都是再追加一条。

原因只有一个：归因要求每一步都能重放。可变的行没有历史，就没法回答"这一版为什么不一样"。

---

## 2. 信封

每条事件必须有：

| 字段 | 说明 |
|---|---|
| `seq` | 单调递增，store 内唯一。**顺序的唯一权威** |
| `correlation_id` | 贯穿「页面操作 → 后端请求 → 模型/工具调用」的同一个 id。来源：agent CLI 提供则用之，否则 host 生成并注入环境变量 |
| `ts` | ISO 时间戳（记录，不用于排序） |
| `type` | 见 §3 |
| `run_id` | 属于哪次运行 |
| `node_id` | 可选，属于哪个节点 |
| `payload` | 类型相关的负载 |

**排序只用 `seq`，不用时间戳。** 并发写入时时间戳会乱序，把它当顺序用是最常见的隐蔽 bug。

**`correlation_id` 不是给 MYOS 自己用的**，是给「跨系统还原」用的：页面报错 → 哪个后端请求 → 哪个模型调用。只有 `run_id` 时这条链断在 MYOS 边界上。

---

## 3. 事件类型（v0.1 只允许这些）

| type | 何时 | payload 必须含 |
|---|---|---|
| `run.started` | 运行开始 | recipe_id, recipe_version, tier_profile, executor, input_hash |
| `node.started` | 节点开始 | resolved_with（**解析后的完整参数**，不是引用）, cache_key |
| `node.succeeded` | 节点成功 | output, usage{model, in_tokens, out_tokens, cost, cached}, duration_ms |
| `node.failed` | 节点失败 | error{kind, message}, attempt |
| `node.skipped` | 条件未命中 | reason |
| `artifact.written` | 产生了产物 | path, kind, sha256, base_ref? |
| `observation.captured` | 在可重复环境里观察到的证据 | kind（screenshot/dom/console/network/timeline）, sha256, meta |
| `judgment.recorded` | 人的判断 | text（原文，永不归一）, target, tags?, confirmed |
| `score.recorded` | 判据打分 | rubric_id, rubric_version, value, evidence_refs[] |
| `tool.called` | 模型发起一次工具调用 | name, call_id |
| `context.compacted` | 上下文压缩发生（三种状态都记：成功/失败；无内容可压缩不记） | trigger（threshold/overflow/manual）, blocking?, status（compacted/failed）, summary_chars?, error?, attempt? |
| `run.finished` | 运行结束 | status, out, total_cost, cache_hit_rate |

新增类型必须先加进本文件，再进代码。

---

## 4. 三个关键约束

**4.1 每个事件必须自带可重放信息。**
`node.started` 里写的是**解析后的参数**，不是 `${label}` 这种引用。否则重放时要重新解析，而当时的解析上下文已经没了。

**4.2 产物是一等事件，不是字符串。**
`artifact.written` 是判据的载体：分页、空态、部署顺序这些东西只存在于文件和 SQL 里，不在 agent 的文本输出里。没有 artifact 事件，「产物类判据」永远做不了。

大文件不进事件，进 `blobs/<sha256>`；事件里只留指针。

**产物与观察是两个东西**：产物是「做出来的东西」（diff / SQL / 文档），观察是「东西在这之后表现如何」（截图 / DOM / 控制台 / 网络）。前者能证明意图，后者能证明效果。只有前者时，判据只能测代码写了什么；有了后者，才能测它是不是真的能用。分离两种事件，是为了让「改了但没生效」和「没改」区分得开。

**4.3 人的判断是原文 + 绑定，不是结构化之后的东西。**`text` 存原话，永不改写、永不摘要覆盖。结构化标签是**附加字段**，可以为空。
理由：判断是 RSI 的燃料，归一化一次就再也还原不回来了。

---

## 5. 存储

- 每次运行一个 `events/<run_id>.jsonl`，追加写，写完即 fsync（durable 的最小实现）。
- `index.sqlite` 只是**索引**，可从 jsonl 全量重建。这保证「原始数据不可丢」不是口号。
- 崩溃恢复：读最后一个 `seq`，从最近一个 `node.started` 之后重跑。

---

## 6. 本版已知不确定

1. **`cost` 从哪来**：取决于 agent CLI 是否上报 usage。这是 adapter 的核心问题，必须先实测（见 `adapter-pi.md`）。
2. **是否需要哈希链**（每条带前一条哈希，防篡改）：v0.1 不做，先记录。
3. **压缩与分片**：单人使用量级下不需要，先不设计。
4. **`base_ref` 对 diff 的含义**：竞态与分支怎么定，等真跑起来再定。
