# 判据（Rubric）v0.1

> P1。评分就是「变好了」的定义，所以它比任何功能都重要。
> 原则：rubric 只能从真实打回里长出来，且它自己要先被检验（DESIGN §6）。

---

## 1. 结构

```yaml
rubric: 1
id: delivery-check
version: 2
description: 一份「需求→设计与实现」交付产出是否合格

traits:                # 分面，只用于聚合与报告，不单独打分
  - { id: completeness, label: 功能完整性 }
  - { id: operability,  label: 可运维性 }
  - { id: clarity,      label: 可读性 }

items:
  - id: pagination
    trait: completeness
    weight: 2
    question: 列表类页面是否说明了分页与默认排序？
    anchors:
      met:      明确给出分页方式与默认排序
      partial:  提到分页但没给默认排序
      not_met:  完全没有提到
    evidence: [artifact.diff, artifact.design]   # 允许的证据来源

  - id: empty_state
    trait: operability
    weight: 1
    question: 空数据时界面/接口返回什么？
    anchors:
      met:      给出了空态表现
      partial:  只说了"返回空数组"这类最低限度
      not_met:  未提及
    evidence: [artifact.diff, artifact.design]
```

**哈希**：整个 bundle 规范化后算 sha256，前 8 位进报告。分数只在同一 rubric hash 下可比。

---

## 2. 判定只有四值，`unknown` 是一等公民

每一条打分结果是：`met` / `partial` / `not_met` / **`unknown`**。

`unknown` 的含义是「以当前证据无法判定」，**不是「不满足」**。

这条是硬要求，因为评测已截断到产出物（`effects.md`）：部署类条目在评测里天然无法判定。如果把 `unknown` 当 0 分：

- 所有 case 的分数会被系统性压低；
- 压低幅度还随 rubric 里部署类条目占比变化，跨版本不可比；
- 最糟的是，它会把「测不到」伪装成「做错了」。

**计算**：

```
score = Σ(weight × value) / Σ(weight)     只对 value ∈ {1, 0.5, 0} 的条目求和
unknown_rate = Σ(weight of unknown) / Σ(weight of all)
```

**有效性门槛**：`unknown_rate > 0.3` → 该 case 本次分数记为**无效**，不进统计。

**但阈值不是根因（2026-12-08 实测）**：3 条 rubric、权重 2/1/2 时，**任意一条 unknown 就占 40% 权重**，一条噪声足以废掉整个样本。
所以两条配套约束：

1. **条目数下限 6~8 条**。条目少时，单条未知的权重占比天然过大，门槛被迫失效。
2. **无效与低置信分两档**：全部可判定 = 有效；有未知但 ≤30% = 低置信（进统计，标记出来）；>30% = 无效。

阈值本身不许先调——先量 judge 的 α，再谈放宽还是收紧。

---

## 3. 分项比总分有用

总分只有一个用途：判定这一代保留还是回滚。
真正指导改进的是**分项通过率**——哪个 item 一直没过。

所以报告必须给：

```
总分 0.62  (n=8, unknown 12%)
  pagination      0/8   ← 一直没做
  empty_state     2/8
  naming          8/8   ← 零方差，考虑退休
```

**零方差条目**：连续两代始终通过的条目要从主 rubric 移出（它不再提供区分度），记入归档。始终不通过的条目反而要留下——它指向真实的系统性缺陷。

---

## 4. 条目从哪来（不是发明）

```
1. 从真实打回轮次聚类（历史 136 个打回点）
2. 每个簇写一个候选 item：question + anchors + evidence
3. 用候选 rubric 去标历史产出，算 recall / precision（DESIGN §6.3）
4. 留下有区分度的；零方差的删；预测不到的簇说明描述错了，回到 1
```

**每条 item 必须双向可判**：既能明确判定「满足」，也能明确判定「不满足」。写不出 `not_met` 锚点的条目是在测「感觉」，不是测事实。

---

## 5. 证据规则（防编造的唯一手段）

`evidence` 字段列出允许的证据来源：`artifact.diff` / `artifact.design` / `artifact.sql` / `node.<id>.output`，以及在可重复环境里采集到的 `observation.*`（截图 / DOM / 控制台 / 网络，见 `effects.md` §7）。

**为什么要有 observation**：纯 diff 只能证明「代码写了分页」，不能证明「分页真的能用」。而历史打回里占比最高的是实际效果类问题（筛选 16、分页 14、空态 3）。

- judge 的每条判定必须带 `evidence_refs`（具体的 artifact 哈希 + 位置）。
- 引用不到任何允许来源的判定 → 丢弃，并计一次 `hallucinated_claim`。
- **依赖模型行为的条目必须带 `requires_evidence: real`**：`unit` 层含 mock 的产物不能作为证据（`mocks.md` §3.2）。否则会得到「稳定通过且永不报警」的假绿。
- 解释不得超出证据（这条从 `attribution.md` 继承）。

---

## 6. judge 的可靠性（必须每次都报）

| 指标 | 要求 |
|---|---|
| **自一致性** | 同一输入重跑 ≥3 次，报 Krippendorff's α；翻转率 > 20% 时该 rubric 不可用 |
| **位置一致性** | 成对比较时交换顺序重跑 |
| **与人工一致性** | 定期抽 20 条人工标，报 α（validity，不只 reliability） |

文献实测成对判定的翻转率在 11–14%（The Coin Flip Judge?, ACL 2026）。我们的 judge 明显高于这个量级，说明是 judge 的问题，不是策略的问题。

---

## 7. 变更规则（rubric 属于元层）

- **代内冻结**：一代之内 rubric 不变。改了就得全量重打分并重设基线，否则前后分数不可比。
- **改 rubric = 改题**：走 `WORKING-AGREEMENT.md` §3，记入 `改题` 指标。
- **新版本**：`version` 递增，旧分数标记 `stale`，报告里不允许混用两个版本的分数。

---

## 8. 本版已知不确定

1. `weight` 怎么定：先用 1，等分项统计出来后再按「对结果的影响」调，且调整要留记录。
2. `partial = 0.5` 是否合理：可能该按条目自定义。
3. 全局基线 rubric 与 recipe 专属断言的关系：后者目前也走同一套结构，但只对该 recipe 生效，尚未定义「专属断言不通过时是否影响总分」。
4. judge 用本地模型还是云端：等第一代实测成本与 α 后定。
