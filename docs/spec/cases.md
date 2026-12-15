# Case 与评测集 v0.1

> P1。rubric 决定「怎么算好」，case 决定「拿什么去算」。

---

## 1. case 是什么

开放任务没有标准答案，所以：

```
case = (input, rubric_ref) + 期望产物类型
```

不是 `(input, expected_output)`。指望给「写一份设计说明」配标准答案，会卡死在这里。

```yaml
case: 1
id: c-0007
rubric: delivery-check@2
input:
  request: |                    # 原始需求，原文，不改写
    客户说审核不给过，我看是 ark_content_moderation
  context:                      # 需求发生时的工作区状态快照
    repo: htinns-server-v2
    base_commit: 9f2c1ab
expects_artifacts: [design, diff, sql]     # 不允许出现的产物类型要在 recipe 里禁
source:                         # 溯源：这条 case 从哪场会话来
  session: 2026-12-02T10-34-15
  turn_range: [0, 8]
```

**`base_commit` 必须有。** 没有基准点的 case 无法重放——同一个需求在代码库变了之后，产出本来就不一样。

---

## 2. 评测集

```yaml
evalset: 1
id: req-delivery
version: 1
rubric: delivery-check@2
cases: [c-0001, ..., c-0012]
holdout: [c-0010, c-0011, c-0012]      # 显式标出，不参与日常迭代
```

三条规则：

1. **版本戳一旦发布不可修改**。加 case = 升 version，旧版本保留。
2. **跨版本分数不可比**：eval set 变了，基线必须重跑。报告里必须写明用的哪个版本。
3. **holdout 只用于判定，不用于选改动**。看了 holdout 再改，就等于把它变成了训练集。

---

## 3. 污染控制（原设计漏掉的）

同一批 case 反复用于迭代，策略会过拟合这套 case，分数学会涨、真实能力不涨。

机制：

- 每个 case 记录 `used_count`（被用于"选择改动"的次数）。
- `used_count > 5` 的 case 从主评测集移入 `overfit/`，只保留作诊断。
- 每次代结账，从真实新发生的任务里**补等量新 case**（这是评测集增长的唯一健康来源）。
- holdout 每个代轮换一次：旧的解锁、新的锁上。

**判据是：涨分主要来自 used_count 低的 case，才算真进步。**

---

## 4. case 的质量门槛

一条 case 进评测集前必须满足：

1. **可重放**：input 完整，外部依赖已快照（base_commit、必要的数据）。
2. **可判定**：rubric 里至少 70% 的权重能在其 `expects_artifacts` 上判定（否则 `unknown_rate` 会超门槛）。
3. **非重复**：与已有 case 的 input 相似度不过高（否则等于同一题考 8 遍，n 是假的）。
4. **有出处**：来自真实会话，不是编的。

---

## 5. n 的确定（先算，不要先跑）

```
先定 MDE（如 5pp）→ 用幂分析算所需 n → 看现有 case 数够不够
```

二值情形、α=0.05、power=0.8 时，检出 5pp 需要约 **n ≈ 780**；检出 10pp 约需 **n ≈ 200**。

**含义**：12 个 case 测不出 10pp 以下的差异。所以第一代的「判定」只能是三值里的「测不出」（DESIGN §2.3），这是正常的，不是失败。

如果一定要在第一代做出可判定的结论，唯一办法是**把 MDE 放大到 rubric 总分能分辨的量级**（比如接受只判 20pp 的大改）——这要明说，不能假装 5pp 的精度。

---

## 6. 案例库的演进（与 DESIGN §3 退役出口对齐）

- 新增：每代结账从新发生的真实任务补 case。
- 移出：`used_count > 5` → `overfit/`。
- 删除：任务本身消失（比如那个客户不做了）→ 标记 `retired`，不删文件（历史分数要能解释）。

---

## 7. 本版已知不确定

1. input 的「上下文快照」到什么粒度：base_commit + 关键文件？还是整个工作区 tar？
2. `used_count` 谁来记：执行器自动记，但"用于选择改动"这个语义无法自动判断，先由 loop 记录手工带。
3. case 相似度阈值与算法（embedding vs 文本）：等 case 数量上来再定。
