# Recipe 格式 v0.1

> P0。取代旧的 `workflow-format.md`（那份是在「四类并列」的旧模型下写的）。
> 本版只支持第一代需要的东西：无环、单档执行、tier 可声明。

---

## 1. 一句话

```
Recipe = 节点集 + 数据引用（流由此推导） + harness + 断言引用
```

四类形态（workflow / skill / harness 调优 / collab）共用这一个结构，区别只在节点数与节点类型（DESIGN §4）。

---

## 2. 示例

```yaml
recipe: 1
id: req-to-delivery
rev: 3
description: 客户需求 → 设计与实现交付

harness:
  tier: strong            # 默认档位，节点可覆盖
  tools: [bash, edit, read]
  context_budget: 120k

state:
  request:  { type: text }              # 无写入者 = 输入
  design:   { type: markdown }
  diff:     { type: json, optional: true }

nodes:
  - id: clarify
    uses: agent.session@1
    with:
      prompt: prompts/req-to-delivery/clarify.md
      input: "${request}"
    outputs: [design]

  - id: implement
    tier: strong
    uses: agent.session@1
    when: "design != ''"
    with:
      prompt: prompts/req-to-delivery/implement.md
      design: "${design}"
    outputs: [diff]

asserts:
  rubric: delivery-check@2     # 引用外部的 rubric bundle

out:
  design: "${design}"
  diff: "${diff}"
```

---

## 3. 字段规则

| 字段 | 必填 | 说明 |
|---|---|---|
| `recipe` | 是 | 格式版本，当前 `1` |
| `id` / `rev` | 是 / 否 | `rev` 只是人读标签，**不参与版本哈希** |
| `harness` | 否 | `tier`、`tools`、`context_budget`；节点可覆盖 |
| `state` | 是 | 数据面；一个字段最多一个写入者 |
| `nodes` | 是 | 见 §4 |
| `asserts` | **是** | 无断言的 recipe 不可演进（DESIGN §4.1） |
| `out` | 是 | 只做投影，不允许计算 |

未知字段 → 校验失败（拼错被静默忽略是"改了没生效"类事故的主因）。

---

## 4. 节点

| 字段 | 说明 |
|---|---|
| `id` | 唯一 |
| `uses` | `<impl>@<ver>`，entered into 版本哈希 |
| `tier` | `strong` / `weak` / `local`；**写档位不写模型**（DESIGN §4.2） |
| `when` | 布尔表达式，只能引用上游可达字段；为假 → `node.skipped` |
| `with` | 参数；字符串可引用 `${field}` 或文件路径（文件按**内容哈希**进版本） |
| `outputs` | 写入哪些 state 字段 |
| `after` | 纯控制依赖，无数据传递；99% 场景不需要 |

**引用表达式只有三种**：`${field}`、`${field.path}`、`${field ?? fallback}`。不做函数、不做算术、不做条件。
需要复杂逻辑 → 写一个 impl。表达式一旦图灵完备，recipe 就变成代码，全部设计约束作废。

**边不显式写**：由 `${}` 引用推导。两份真相必然不同步，这是图格式的头号 bug 来源。

---

## 5. 版本哈希

```
sha256(canonical_json({
  recipe: 1, id, harness,
  state:  [{name,type,optional}...],            # 按名排序
  nodes:  [{id, uses, tier, when, after, resolved_with, outputs}...],  # 按 id 排序；文件引用替换为内容哈希
  asserts, out
}))
```

不参与：`rev`、`description`、文件路径、空白、节点书写顺序。
参与：prompt 内容（一个字符也算）、impl 版本、档位、全部参数。

**没有版本短码的 trace 不许用于对比。**

---

## 6. 第一代明确不支持（报错，不静默降级）

- 循环 / 重试（`retries > 0` → 报 "v0.1 不支持"）。process discovery 能发现 loop，但执行器先不做。
- 子 recipe 调用。
- 并行 fan-out（节点顺序执行）。

---

## 7. 本版已知不确定

1. `agent.session@1` 这类 impl 的 input/output schema 怎么声明：先用 zod 在代码里，v0.2 再考虑进 yaml。
2. `asserts` 引用外部 rubric 文件 vs 内联：先外部（便于跨 recipe 复用与独立版本化）。
3. `context_budget` 的单位与语义（token？轮数？）：待第一代实测后定。
