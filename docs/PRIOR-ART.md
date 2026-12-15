# 先例调研：我们哪些是重造轮子

> 触发：2026-12-08 用户指出「你搞了很多 rsi 的策略和指标，但这些有大量现成研究，闭门造车不合适」。
> 结论：批评成立。下面按「我的设计决定 → 已有工作 → 借什么 → 改什么」逐条对齐。

---

## 0. 一句话结论

**我们这个项目几乎没有原创算法，原创的是组合与场景。** 与其造，不如接；真正没被现有工作覆盖的只有三块（§3），其余全部应当复用。

更严重的是：有一条我用的方法在目标样本量下不成立。

---

## 1. 逐条对齐

### 1.1 一键固化（trace → 可复用主路径）

| 已有工作 | 说明 |
|---|---|
| **Process Discovery / Inductive Miner**（van der Aalst；PM4Py 实现） | 从事件日志发现流程模型。IM 用四类切分递归分解：顺序 `→`、异或 `×`、并行 `∧`、循环 `⟲`；保证发现的模型是 sound、block-structured，且「model always fits」——生成的模型一定能重放日志里的每条 trace。变体 IMf 用于过滤低频行为。 |
| **Agent Workflow Memory (AWM)**，CMU，2024，arXiv 2409.07429 | 从过去的 agent 轨迹**归纳可复用 workflow**，支持 offline（有标注样例时）与 online（无辅助数据、边跑边归纳）。与我们的「探索 → 固化」几乎是同一件事。 |

**借什么**
- 「提纯」= process discovery，不是自创判断。IMf 的**低频过滤阈值**正好对应我原来那句含糊的「剥掉探索分支（放弃的、重试的）」——用频次，不用语义。
- 「定型」的骨架 = IM 的四类切分。我原来把「循环」列进 v1 不做，**理由是错的**：IM 原生支持 loop（`⟲`），不做循环是我自己加的限制。
- AWM 的 online induction 提醒了一件事：固化可以**从多条轨迹**归纳，而不是只从单条成功轨迹。单条轨迹的归纳既脆弱又过拟合。

**改什么**
- 删掉自创的四步命名，改成：`discovery（IM/DFG）→ 定型（节点类型 + harness）→ 参数化（变量抽取）→ 断言`。
- 第一代的固化输入应为**同一任务类型的 ≥3 条轨迹**，不是 1 条。
- 需要读：Inductive Miner 的 fitness / precision / generalization / simplicity 四维评价——这正好是我缺的「固化质量指标」。

### 1.2 演进（改 prompt / 参数 / 结构）

| 已有工作 | 说明 |
|---|---|
| **DSPy MIPROv2**（arXiv 2406.11695） | bootstrap 候选 few-shot 示例 → 基于任务动态提出 instruction 候选 → 贝叶斯优化组合。关键机制：**在程序上跑很多遍收集 trace，只保留被 metric 打高分的轨迹**。 |
| **OPRO / TextGrad / APE** 等 | 用 LLM 做优化器的同类路线。 |

**借什么**
- 「用 metric 过滤 trace 再据此提改动」已经是 MIPROv2 的核心循环，和我们 §2 的「代」结构一致。
- 优化的搜索算法（贝叶斯优化、候选生成）没有理由自研。

**改什么**
- 第一代的「改一版」应当**直接接一个现成优化器做 proposer**，MYOS 只负责：定义 metric、记录改动集、归因、决定保留。不要自己写搜索。
- 明确边界：DSPy 优化的是**单个 LM 程序的指令与示例**；我们的对象是**带成本的异构 workflow（含工具调用、多模型档位）**。这个差异是真实的，但它是「扩展已有框架」，不是「另起炉灶」。

### 1.3 判定 / 显著性 / MDE

| 已有工作 | 说明 |
|---|---|
| **Adding Error Bars to Evals**，Anthropic，2024，arXiv 2411.00640 | 系统性地给了：评分的条件方差分解、Wilson 区间、**配对 McNemar**、功效分析、cluster-aware 标准误。 |
| **Bowyer et al., ICML 2025 立场论文**：「Don't Use the CLT in LLM Evals With Fewer Than a Few Hundred Datapoints」 | 在数据点少于几百时，基于中心极限区间的做法不可靠。 |

**借什么**
- 配对设计 + McNemar + Wilson 区间 + 功效分析 = 我 §2.2/§2.3 那套东西的正规版本。
- 「先报 MDE 再报 p」的做法有现成表述。

**改什么（这条最严重）**
- 我原来用 **bootstrap 置信区间**。在 n = 5～8 时，bootstrap 的覆盖性本身就不可靠——**正是 Bowyer 那篇指出的问题类型**。第一代应该改用 Wilson / 精确检验这类对小 n 更保守的方法，或者干脆按 §11 只报方向和证据。
- 「MDE 默认 5pp」是我拍的。正确做法是**先算需要多少 case 才能检出 5pp**，把 n 作为约束倒推，而不是先定 n 再说方向。

### 1.4 judge 的可靠性

| 已有工作 | 说明 |
|---|---|
| **Krippendorff's α** | 多评分者一致性系数，支持区间/序数尺度，也用于度量单个 judge 的**自一致性**（重复运行间的稳定性）。 |
| **The Coin Flip Judge?**（ACL 2026） | 六个 judge、三代模型，成对判断在**完全相同重跑**下的翻转率 **11–14%**，且未随代际改善。 |
| **Reliability without Validity**（2026） | exact match 不矫正随机一致性；必须报 α 类指标；可靠性 ≠ 有效性。 |
| **Rating Roulette**（EMNLP 2025 findings） | 用 α 度量 judge 自一致性，并做 position bias 交换实验。 |

**借什么**
- judge 的不确定性**必须单独度量并报出**：α + 翻转率 + 位置交换一致性。
- 「翻转率 11–14%」是一个可直接用的先验：如果你的 judge 翻转率明显高于这个量级，先修 judge，别改策略。

**改什么**
- 我原设计把 judge 噪声「并入噪声地板」，太粗。改成：**judge 自一致性（α / flip rate）是独立的一等指标**，且当它大于被测量的效应时，整轮判定作废。
- 判据不是只看 precision/recall，还要过 **validity**（与人工标签的一致性），这正是「Reliability without Validity」的核心论点。

### 1.5 判据（必答项清单）

| 已有工作 | 说明 |
|---|---|
| **LLM-Rubric**（ACL 2024） | 多维、带校准锚点的评分问题，每档分数有明确含义。 |
| **Autorubric**（2026） | 非可验证任务上的统一 rubric 框架，区分 content / criterion / construct validity。 |
| **From Rubrics to Reliable Scores**（2026） | 把 rubric 锁成 bundle：traits、operational checklist、**score anchors**、**evidence rules**、序列化哈希。 |

**借什么**
- 我那个「7 条必答清单」其实就是 rubric。现成工作给了它该有的结构：**每一条要有分数锚点和证据规则**，而不是布尔检查。
- rubric bundle 的**哈希化 + 锁定**（Phase I rubric locking）与我「判据本身也要版本化」的想法完全一致，可以直接采用其形式。

**改什么**
- 从「布尔必答项」升级为「带锚点的 rubric」；每条判据必须声明**可接受的证据形式**（哪个字段能证明它成立），否则无法自动判定、也无法拒绝编造。

### 1.6 强弱模型分配 / 降级扫描

| 已有工作 | 说明 |
|---|---|
| **Attribution-Based Analysis and Optimization of Modular Agentic Workflows**（ACL 2026 findings） | 把**模型分配**形式化成两层问题：在固定 workflow 分解下做「upgrade attribution」——每个组件是否升级到更强模型，构成一个 coalition 博弈，对全部 2^N 个 coalition 求**精确 Shapley 值**。 |
| **PipeShapley / ShapleyPipe**（2025） | 把 pipeline 各阶段的边际贡献当合作博弈解；也讨论了位置相关的贡献。 |
| **counterfact**（开源） | 直接实现 counterfactual ablation：LOO 归因 + Shapley（LOO 不明确时才用）。 |

**借什么**
- 我的「逐个降级扫描」是一个**更弱且更贵的特例**：它只做单点下降、忽略组件间交互。现有工作已经把「哪个组件值得用强模型」定义清楚，并且给出了精确解（小 N）与采样解（大 N）。
- **LOO-first, Shapley-when-unclear** 的成本策略也已经是社区实践。

**改什么**
- §2.4 从「降级扫描」升级为「**模型分配**」：目标是在质量约束下最小化每 case 成本；用 coalition Shapley 定每个组件的档位价值，N 小时精确求，N 大时采样。
- 好处不只是更准：它顺手解决了第一代「降级扫描必须逐个串行」的成本问题。

### 1.7 回归测试 / CI

| 已有工作 | 说明 |
|---|---|
| **promptfoo** | YAML 配置 + CLI，assertion 体系，CI/CD 集成。 |
| **Inspect AI**（UK AISI） | Python task/solver/scorer，per-sample 沙箱，大量公开 benchmark。 |
| **DeepEval** | 以 pytest 风格组织用例。 |

**借什么**
- assertion 的表达方式、case 的组织方式、CI 接入方式，都不必自研。

**改什么**
- MYOS 不自造 assertion runner；**兼容其配置格式**，把结果归一进自己的事件模型。理由：本地自足不等于重写生态。

### 1.8「代」/ 自我改进框架本身

| 已有工作 | 说明 |
|---|---|
| **Darwin Gödel Machine**（Sakana，2025，arXiv 2505.22954） | 维护一个**存档**，每轮从存档里选父代、做自我修改、按基准评测、只保留改进的版本；完整记录每次修改的 lineage。 |

**借什么**
- 我的「代」= 它的 generation；「保留/回滚」= 它的 archive 更新规则；「代末必须写下下一代候选改动」= 它的 lineage。
- 可直接采用其**存档 + 血统**的数据结构思路（这正好解决我「资产版本库」这个未定项）。

**改什么**
- 补一条我漏掉的：DGM 的探索过程本身（父代选择、存档维护）是固定的、不可被自我修改——这是它有意的安全设计。我们的「代」也应明确：**判定规则本身不在被修改的范围内**，否则系统会学会刷分。

### 1.9 评测集的动态增广

| 已有工作 | 说明 |
|---|---|
| Dynabench / LiveBench / 动态 benchmark 一系 | 定期刷新、按时间戳版本化、控制污染。 |

**改什么**
- 我原设计只写了「case 带版本戳」，缺**污染控制**：如果改动过的 recipe 反复在同一批 case 上评测，会过拟合这套 case。需要留出 holdout，且 holdout 不参与日常迭代。

---

## 2. 我自己造出来的数字，逐个处置

| 我拍的数字 | 处置 |
|---|---|
| MDE 默认 5pp | 保留作为**目标效应量**，但必须先用功效分析算出所需 n，而不是先定 n |
| 判据检验 n = 136 个打回轮次 | 保留（这是真实数据），但指标换成 recall + **Krippendorff α** + validity 检查 |
| 「命中率 ≥ 70%」 | 已删（v1.2），改为 CI 下界比较 |
| k ≥ 4 时采样 24 个排列 | 改为 LOO-first；Shapley 只在 LOO 不明确时启用 |
| 「n < 30 只报方向」 | 保留，但现在有依据：Bowyer et al. 关于小样本 CLT 不适用 |
| 判据条数 7 | 保留为初值，但要按 rubric bundle 形式重写（锚点 + 证据规则） |

---

## 3. 我们真正没被覆盖的三块

1. **把「测量 + 优化 + 人判断」合成一个本地运行时。**
   DSPy 只管优化不管成本与归因；Shapley 那条线只做离线分析；promptfoo 只管断言不产生策略。把它们接起来、并且让**成本是硬约束**，目前没有现成实现。

2. **判据从真实打回里长出来。**
   rubric 文献一律假设 rubric 已给定、只需可靠地打分。我们的问题是**rubric 从零产生**，来源是人日常的否定反馈。这块是靠数据而不是靠算法，但仍应借用其结构（锚点、证据规则、α 校准）。

3. **人的自然语言判断作为一等事件。**
   AWM 用 verifier、DGM 用 benchmark，都不采集「人说这里不对」。把这句话绑到具体 run/node 并变成判据候选，是我们的事件模型要解决的问题（§6.5）。

---

## 4. 必读清单（按优先级）

1. Adding Error Bars to Evals（Anthropic, 2024, arXiv 2411.00640）——判定那套全部以它为准。
2. Bowyer et al., ICML 2025——小样本为什么不能用 CLT（直接影响第一代的统计选择）。
3. Process Discovery / Inductive Miner（van der Aalst；PM4Py 文档）——固化里的「提纯」。
4. Agent Workflow Memory（arXiv 2409.07429）——轨迹归纳 workflow。
5. Attribution-Based Analysis and Optimization of Modular Agentic Workflows（ACL 2026 findings）——模型分配 + Shapley。
6. The Coin Flip Judge?（ACL 2026）+ Krippendorff α——judge 可靠性。
7. LLM-Rubric（ACL 2024）+ From Rubrics to Reliable Scores（2026）——判据的结构。
8. DSPy MIPROv2（arXiv 2406.11695）——优化的现成实现。
9. Darwin Gödel Machine（arXiv 2505.22954）——存档 / 血统 / 不可自修改的判定规则。
10. promptfoo / Inspect AI 文档——assertion 与 case 组织。

---

## 5. 流程上的结论

「先例调研」本身应当是一个反复发生的动作，不是一次性交付：**每开一个涉及算法或统计的 loop，先花 15 分钟查有没有现成解。** 这条要写进开发约定。
