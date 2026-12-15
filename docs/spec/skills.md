# Skills v0.1

> Skill 是四类 Recipe 之一（`DESIGN.md` §4.3），也是 RSI 的对象。
> 格式沿用业界约定（`SKILL.md`，2025-10 起各主流 agent 通用），**MYOS 不自造**。

---

## 1. 渐进披露：这是全部设计的关键

| 层 | 内容 | 何时进上下文 | 成本 |
|---|---|---|---|
| 清单 | `name` + `description` | 每次请求（系统提示的一节） | ≈60 token/个 |
| 正文 | SKILL.md 的 body | 只在模型调用 `skill` 工具时 | ≈1~3k token/次 |

**为什么不分层就是错的**：14 个 skill 的正文合起来几万字，全塞进系统提示 = 每次请求多付几万 token。
而清单只占 1k 左右，模型自己判断要不要取。

这条和 `memory.md` 的分层是同一个道理：**稳定且小的进系统提示，大且按需的靠工具取。**

---

## 2. 目录（照抄业界，不自造）

```
<项目>/skills/<name>/SKILL.md
<项目>/.claude/skills/<name>/SKILL.md
<项目>/.agents/skills/<name>/SKILL.md
~/.pi/agent/skills/<name>/SKILL.md      ← 用户级
~/.claude/skills/<name>/SKILL.md
~/.agents/skills/<name>/SKILL.md
```

项目级优先于用户级（同名时先发现者胜）。

---

## 3. Frontmatter

```markdown
---
name: orchestration
description: >-
  Run work in separate worker agents...（多行会被拼成一句）
---
正文……
```

只认 `name` 与 `description`。缺 `name` 时用目录名。
其余字段（模型、工具白名单等）**不读**——那些属于 recipe 的 harness 段，混进 skill 会让同一份 skill 在不同环境下行为不同。

---

## 4. `skill` 工具

```json
{ "name": "skill", "arguments": { "name": "orchestration" } }
```

返回正文。不存在时返回「没有这个技能」，不抛错（抛错会让模型以为整个工具坏了）。

---

## 5. 与 Recipe 的关系（重要，别混）

| | SKILL.md | Recipe(kind=skill) |
|---|---|---|
| 是什么 | 自然语言的操作说明 | 可执行、有版本、可测量的做法 |
| 有版本吗 | 无 | 有（content hash） |
| 能测吗 | 不能（没有断言） | 能（`asserts.rubric`） |
| 关系 | **Recipe 的来源之一**：从一份 skill 固化成 recipe，之后才能被 RSI | 固化产物 |

所以：**skill 是原料，recipe 是资产。** 现在这一步只做了"读 skill"，还没做"把 skill 固化成 recipe"。

---

## 6. 本版已知不确定

1. 清单的 token 成本没有实测（14 个 skill 估计 800~1200 token），接成本记账时要量。
2. 同名 skill 的冲突策略：现在"先发现者胜"，人类看不出来被忽略的是哪个。应该在清单里标注冲突。
3. 还没做「skill 里可以引用别的 skill」与「skill 自带脚本」。
