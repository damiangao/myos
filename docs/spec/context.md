# Agent 上下文与权限 v0.1

> 解决两个缺口：
> 1. **agent 开工前该读什么**（等价于 AGENTS.md 的角色，MYOS 之前没有）
> 2. **权限是授予而不是禁止**（原 `effects.md` 只有 deny-list，是防守方视角）

---

## 1. 起点清单（agent 开工前必读，按顺序）

这份清单本身是**唯一入口**。任何文档没被列进来，就等于不存在——这也是文档腐烂的发现机制。

| # | 文件 | 为什么必读 |
|---|---|---|
| 1 | `docs/BRIEF.md` | 一页纸全景，先建立判断框架 |
| 2 | `docs/WORKING-AGREEMENT.md` | loop 的五件套、断言所有权、红的预算、例外通道 |
| 3 | `docs/DESIGN.md` | 系统约束与边界（哪些不做，为什么） |
| 4 | 当前 loop 的 `loops/<id>/design.md` | 这次要碰什么、为什么这么切 |
| 5 | 被碰到模块对应的 `docs/spec/*.md` | 接口契约 |
| 6 | `docs/PRIOR-ART.md` | 涉及算法/统计时先看有没有现成解 |

**读的顺序固定，但不必每次都读全量**：3 与 5 按需读相关章节，1、2、4 每次必读。

---

## 2. 取证入口（agent 能自己查什么）

| 问题 | 入口 |
|---|---|
| 上次这个任务是怎样的 | `myos query --recipe <id> --last` |
| 这次跑为什么失败 | `myos query --run <id> --errors` |
| 跨系统串起来看 | `myos query --correlation <id>`（页面 → 后端 → 模型调用） |
| 哪个 rubric 条目一直不过 | `myos report --by-item` |
| 环境能不能跑 | `myos doctor` |
| 某条断言的原文 | `npm run spec:list` |

**设计约束**：这些入口必须能在 agent 会话里直接调用，不需要人转述。人手抄一遍日志给 agent，是信息丢失的主要来源。

> `myos query` 是新增命令（原设计只有 `show`）。`show` 是「看一次」，`query` 是「按条件找」——没有后者，agent 只能线性地反复看。

---

## 3. 能力授予（allow-list，按 recipe scope 预先给）

`effects.md` 的 deny-list 保留为兜底。这里补的是**授予以什么为前提**。

```yaml
# recipes/<id>.recipe.yaml 的 grant 段
grant:
  read:   [src/**, docs/**, package.json]
  write:  [src/**, tests/**]
  run:    [npm test, npx tsx, git status, git diff]
  net:    [api.openai.com]          # 只到 host，不放宽到域名后缀
  creds:  [model]                    # model | db-test | none
```

四条规则：

1. **默认无授予。** 没写就是不能。
2. **`write` 必须是 `scope` 的子集**（`WORKING-AGREEMENT` §5）——授予不能绕过变更边界。
3. **`creds` 只允许枚举值**，不允许写具体 key 名。key 从哪个 profile 取由运行时决定。
4. **超出授予的操作 = `effect_denied` 事件**，不是静默失败。连续两次 denie 应当触发升级给人（与 `WORKING-AGREEMENT` §4 的红预算同构）。

---

## 4. 文档新鲜度（防止文档腐烂）

**问题**：我们已经有 4 份该合并/该删的文档，纯粹因为没人发现。文档腐烂不会自己报警。

**机制**：每个 doc 顶部一行

```markdown
> verified: 2026-12-08 · 描述: src/store/, src/core/
```

`myos doctor` 做一次机械检查：

```
若「描述的文件」中有 mtime > verified 日期的 → 报「可能过期」
若 verified 距今 > 30 天且该 doc 在起点清单里 → 报「需复核」
```

**不做的事**：不自动改日期，不自动判断内容是否仍然正确。只提示，由人决定。

---

## 5. 与五道自查的对应

| 自查 | 本文件怎么答 |
|---|---|
| 1. 研发流程（agent 按当前约定工作） | §1 起点清单 |
| 3. 可观测（agent 能自行查到） | §2 取证入口 |
| 5. 取证与执行路径（权限预先授予） | §3 allow-list |

---

## 6. 本版已知不确定

1. 起点清单要不要按 loop 类型分支（改代码 vs 写文档 vs 跑实验）。
2. `verified:` 的日期由谁维护：agent 改完相关代码时顺手更新，还是 loop 关闭时统一更新。倾向后者（少一个遗漏点）。
3. `myos query` 的查询语法：第一代只做固定几个开关，不做通用查询语言。
