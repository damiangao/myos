# 运行环境指纹 v0.1（原 modes.md）

> P1 最后一份。核心问题：什么因素会让两次运行的分数不可比。
> 结论：把它们统一成一个可哈希的指纹，而不是逐个打补丁。

---

## 1. 指纹包含什么

```
fingerprint = sha256({
  mode,            interactive | unattended
  device,          os / arch / 机器标识
  tier_profile,    strong|weak|local → 具体模型的映射表（版本化）
  adapter,         agent CLI 名称 + 版本
  executor,        local-proc | local-sandbox | remote-sandbox
})[:8]
```

**规则：不同指纹的分数不可直接比较。** 报告里必须带指纹短码；跨指纹比较必须显式声明（并且通常应当拒绝）。

这比我原来只写 `device profile` 更彻底——因为「人有没有在旁边插话」对结果的影响，比换台机器大得多。

---

## 2. mode 的定义与约束

| mode | 谁在环里 | 用于 |
|---|---|---|
| `interactive` | 人可随时插话 | 探索（产出固化素材） |
| `unattended` | 无人 | **只有它产生的 run 能进评测** |

**为什么分开**：interactive 下人会喊停、补信息、纠正方向。同一条 recipe 在两种模式下结果分布不同，混在一起算平均会把两种能力糊成一个数。

**落地**：

- `interactive` 里的每一次人类注入都记 `judgment.recorded(kind=injection)`，带位置。
- 一个 run 只要含 `injection`，就**不能进评测**，除非显式标记 `role: exploration`。
- 评测集只从 `unattended` 的 run 里取分。

**这意味着第一代的顺序是**：先用 `interactive` 探索并固化 → 固化出的 recipe 在 `unattended` 下重跑才有分数。这不是额外负担，这本来就是「探索 → 固化 → 演进」的定义。

---

## 3. tier_profile 必须版本化

`strong` / `weak` / `local` 到具体模型的映射会变（换模型、换端点、量化版本变化）。

- profile 有自己的版本号，进指纹。
- 换 profile = 换指纹 = 历史分数不可比。
- **但**：模型分配实验（DESIGN §2.4）正是在同一个 profile 内比较不同 tier 组合，所以 profile 必须冻结在一个代内。

---

## 4. adapter 版本的敏感性（已知风险）

agent CLI 升级会改变行为，但它的版本通常不在我们的控制里。

- 进指纹（这是唯一诚实的处理）。
- 升级 adapter = 新指纹 = 重设基线。
- 缓解：adapter 只依赖最小事件字段（`adapter-pi.md` §3），尽量减少被上游破坏的面。

---

## 5. 报告要求

每份 compare 报告头部必须写：

```
fingerprint  7c3a91f2
  mode=unattended device=mac-m4 tier_profile=p3 adapter=pi@0.4.2 executor=local-proc
基线指纹      7c3a91f2   ✅ 同指纹
```

指纹不同 → 报告顶部打红字「跨指纹比较，结论仅供方向参考」，且禁止出现显著性判定。

---

## 6. 本版已知不确定

1. `device` 的粒度：同一台机器换了电源策略（性能模式）算不算不同？暂定不算。
2. `adapter` 版本从哪读：CLI `--version` 还是事件里的字段？待实测。
3. 是否需要「模型版本漂移」检测（云端模型静默更新）：需要，但 v0.1 只靠 tier_profile 版本手工记录。
