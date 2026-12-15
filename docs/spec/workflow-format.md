# Workflow 格式规范 v0.1

> **已废弃（2026-12-08）。** 本文档写在「四类做法 并列」的旧模型下，已被 `recipe-format.md` 取代。
> 保留原因：其中「无代码定义 / 参数可哈希 / 改动是一等公民 / 先证明再解释」几条原则仍有效，实现时仍可参照。

> **状态（2026-12-08）：本文档属于 L4 实验层，适用 M3 之后，不是路线图起点。**
> 其中「定义里没有可执行代码 / 所有参数可哈希 / 改动是一等公民」三条原则，在 L2 的技能与 prompt 资产上同样成立，可提前复用。

> 规范版本字段为 `myos: 1`。本文档描述 MYOS 用来承载「会被反复修改的 workflow」的声明式格式。
> 设计前提见 [DESIGN.md §2](../DESIGN.md)：**凡是不能被哈希的东西，都不能作为可调变量存在。**

---

## 1. 设计约束（先读这段，再看语法）

| 约束 | 为什么 | 违反的后果 |
|---|---|---|
| 定义里没有可执行代码 | 代码不可 diff、不可消融、不可哈希 | 归因漏变量，版本不可复现 |
| 所有参数显式声明 | 藏在代码里的默认值 = 影子变量 | 改动影响面算不准 |
| 数据面（state）必须先声明 | 隐式字段让「谁依赖谁」不可静态推导 | 拓扑算不出来，缓存失效 |
| prompt 是独立文件 | 一次改一个字也要能被算成一个 change | 无法表达「只改 prompt」 |
| 一个字段只有一个写入者 | 两个节点写同一字段，依赖图有歧义 | 调度顺序不确定 |

---

## 2. 完整示例

```yaml
myos: 1
id: refund
rev: 3
description: 处理退款请求

defaults:
  model: local/qwen3-4b
  temperature: 0
  timeout: 60s

state:
  request:  { type: text }                      # 输入字段，无写入者
  label:    { type: enum, values: [refund, other] }
  order:    { type: json, optional: true }
  reply:    { type: text }

nodes:
  - id: classify
    uses: llm.classify@1
    with:
      prompt: prompts/classify.md
      labels: [refund, other]
      input: "${request}"
    outputs: [label]

  - id: lookup
    uses: tool.order_lookup@1
    when: "label == 'refund'"
    with:
      order_id: "${request.order_id}"
    outputs: [order]

  - id: reply
    uses: llm.compose@1
    with:
      prompt: prompts/reply.md
      evidence: "${order ?? {}}"
    outputs: [reply]

out:
  reply: "${reply}"
```

跑起来后的拓扑（**推导得到**，不写在文件里）：

```
request → classify → label ─┬→ lookup → order ─┐
                            └───────────────────┴→ reply
```

---

## 3. 顶层字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `myos` | 是 | 规范版本，当前固定 `1` |
| `id` | 是 | workflow 标识，`[a-z0-9-]+`，项目内唯一 |
| `rev` | 否 | 人类可读的修订号，**只作标签，不参与版本哈希** |
| `description` | 否 | 一句话说明这个 workflow 干什么 |
| `defaults` | 否 | 节点参数的默认值，可被节点 `with` 覆盖 |
| `state` | 是 | 数据面声明，见 §4 |
| `nodes` | 是 | 节点列表，见 §5 |
| `out` | 是 | 运行结果的投影，见 §7 |

未知顶层字段 → **校验失败**（不是警告）。原因：拼错字段名被静默忽略，是「改了半天没生效」类事故的主要来源。

---

## 4. `state`：数据面

```yaml
state:
  request:  { type: text }
  label:    { type: enum, values: [refund, other] }
  order:    { type: json, optional: true }
  score:    { type: number, default: 0 }
```

| 字段 | 说明 |
|---|---|
| `type` | `text` / `number` / `bool` / `json` / `enum` / `file` |
| `values` | `enum` 必填 |
| `optional` | 允许运行时缺失（默认 false） |
| `default` | 缺失时的默认值 |

规则：

- 一个 state 字段**最多一个节点写入**（通过 `outputs`）。零写入者 = workflow 输入，必须由调用方提供。
- 写入者的类型由节点实现的 `output` schema 决定，与 `state.type` 必须兼容（`myos check` 校验）。
- 字段一旦被 `out` 或任何 `when` / `with` 引用，就不可删除（除非同时改引用）→ 这是 `node.add` / `state.remove` 类 change 的合法性检查。

---

## 5. `nodes`

```yaml
- id: classify              # 必填，项目内唯一
  uses: llm.classify@1      # 必填，<impl>@<implVersion>
  when: "label != 'other'"  # 可选，布尔表达式
  after: [some_node]        # 可选，纯控制依赖（不带数据）
  with: { ... }             # 可选，节点参数
  outputs: [label]          # 必填，写入哪些 state 字段
  timeout: 30s              # 可选，覆盖 defaults
  retries: 0                # 可选，v0 只允许 0
```

### 5.1 `uses`

`<impl>@<implVersion>`，例如 `llm.compose@1`、`tool.order_lookup@2`。
`implVersion` 由节点实现者手动 bump，是**版本哈希的一部分**（见 §6）。这是有意的取舍：hash 源码会把无关重构卷进版本，手动 bump 更可控，代价是可能忘记——由 `myos check --strict-impl` 在开发模式下比对源码哈希兜底。

### 5.2 `with`：参数解析

`with` 的值可以三种形态：

| 形态 | 示例 | 语义 |
|---|---|---|
| 字面量 | `labels: [refund, other]` | 原样传入 |
| 引用 | `input: "${request}"` | 从 state 取值 |
| 文件引用 | `prompt: prompts/classify.md` | 读取文件内容，**内容哈希进版本** |

引用表达式（`${...}`）只支持一个极小的安全子集，不做通用求值：

```
${field}                 取 state 字段
${field.path.to[0]}      取嵌套
${field ?? fallback}     缺省值
${field1 + field2}       字符串拼接（仅 text）
```

不支持函数调用、算术、条件。需要复杂逻辑 → 写一个节点实现。理由：表达式一旦图灵完备，workflow 就变成代码，全部设计约束作废。

**文件引用规则**：值为字符串、且形如相对路径、且文件存在 → 视为文件引用。歧义太大的写法必须显式：`${file: prompts/x.md}`。解析后的 `with` 只保留文件**内容的哈希 + 快照**，不保留路径语义（路径改名不应改变版本，除非内容变了）。

### 5.3 `when`

布尔表达式，只允许引用**上游可达**的 state 字段（`myos check` 校验可达性）。

- 语法同上：`==` `!=` `>` `<` `and` `or` `not`，字段引用 `${}` 可省略。
- `when` 为假 → 节点跳过，其 `outputs` 全部置为缺失（`undefined`），下游 `optional: false` 的字段缺失 → 下游节点跳过而不是报错。这是有意的：**分支未命中不是失败**。
- 运行 trace 里必须显式记录 `skipped` 及原因，否则解释阶段无法区分「节点没跑」和「节点跑了但空」。

### 5.4 `after`

只有当你需要**没有数据传递的顺序依赖**时才用（例：写审计日志后才允许回复）。
99% 的场景不需要它；`myos graph` 会标注「这条边是纯控制边」，便于发现滥用。

---

## 6. 版本哈希

```
versionHash = sha256(canonical-json({
  spec: 1,
  id,
  defaults,
  state:   [ {name, type, values, optional, default} ... ],
  nodes:   [ {id, uses, when, after,
              resolved_with,            # 文件引用已替换为 contentHash
              outputs, timeout} ... ]   # 按 id 排序
  out,
  runtime: <myos version>
}))
```

明确**不**参与哈希：`rev`、`description`、文件路径、空白与注释、`nodes` 在文件里的顺序。

明确**参与**哈希：prompt 文件内容（含一个字符的改动）、impl 版本号、模型 id 与全部采样参数、runtime 版本。

`versionHash` 取前 12 位作为人读短码，`myos run` 输出里始终打印短码。**没有版本短码的 trace 一律不能用于对比。**

---

## 7. `out`

```yaml
out:
  reply: "${reply}"
  label: "${label}"
```

只做投影，不做计算。任何 `out` 里出现计算逻辑 → 校验失败（需要计算就加一个节点，计算也是要被 diff 和归因的对象）。

---

## 8. 结构化改动（Change）

`myos diff` 的输出不是文本 diff，而是 change 列表。这是消融和归因的输入。

```json
[
  {"kind": "prompt", "node": "reply", "from": "sha:9f2c…", "to": "sha:41ab…"},
  {"kind": "node.param", "node": "classify", "key": "labels", "from": ["refund","other"], "to": ["refund","other","complaint"]},
  {"kind": "model", "scope": "node", "node": "classify", "from": "local/qwen3-4b", "to": "local/qwen3-8b"}
]
```

change 的完整种类（v0 必须全覆盖，否则归因有盲区）：

| kind | 可单独 apply | 影响面 |
|---|---|---|
| `prompt` | 是（替换文件内容） | 该节点及其下游 |
| `node.param` | 是 | 同上 |
| `node.model` | 是 | 该节点 |
| `node.when` | 是 | 该节点 + 拓扑（分支走向可能全变） |
| `node.add` | 是 | 新增子图 |
| `node.remove` | 是 | 被删节点下游重新绑定 |
| `state.add` / `state.remove` | 是 | 引用可达性 |
| `out` | 是 | 只影响最终输出，不影响中间 |
| `defaults` | 是 | 所有未覆盖该字段的节点 |

**可单独 apply 是硬性要求**：任何 change 若无法构造出「只包含它」的中间版本，归因就做不了。`node.remove` 是最难的一种（下游引用会断），因此规范要求：删除节点时，下游引用必须改成 `${x ?? fallback}` 或同步改 `when`——由 `myos check` 强制。

---

## 9. 校验清单（`myos check` 必须覆盖）

1. 未知字段（顶层、节点、state）→ 失败
2. `uses` 格式与实现存在性
3. DAG 无环（含 `after` 边）
4. 每个 `${x}` 引用：x 已声明、上游可达、类型兼容
5. `state` 字段写入者数量 ≤ 1
6. 无写入者字段：必须是 workflow 输入
7. 文件引用存在；`enum` 值在 `values` 内
8. `out` 引用可达且完整
9. `retries > 0` → 明确报「v0 不支持」
10. `node.remove` 后引用不留悬空（差异检查时）

---

## 10. 与「AI 生成 workflow」的关系

用户会让 agent 来改这些文件。所以格式必须做到：**机器改得动，人也看得懂。**

- 一行一个参数的写法（`with` 内联单行 ≤ 100 字符）优先。
- 不允许 YAML 锚点/别名/多文档：agent 改一处会静默改多处。
- `myos fmt` 保证 canonical 输出，diff 只反映语义变化，不反映格式噪声。
- 每个 change 的合法集合是封闭的（§8 表格），agent 只能在这些维度上改 → 天然限制了它改坏的半径。
