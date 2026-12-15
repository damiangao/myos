# H30 会话内命令：/new /resume /model /thinking

对照 pi-parity 第 2、3 条。

## 实现
- `HarnessSession.configure()` → durable 的 `conversation.configure`（换 model / thinkingLevel）
- `openSession({index})` 可选会话库文件；`/new` = bump + reopen，`/resume n` = reopen(n)
- 切档前检查模型是否真的可用，缺密钥时直接说清楚，而不是让下一轮莫名失败

## 两个实测出来的细节
1. **`/model strong` 后 `/new` 会丢**：reopen 用的是启动时的 tier。
   → 加 `activeModel`，configure 时更新，reopen 沿用它。
2. **切到不可用档位会在下一轮才失败**，错误发生在模型调用里，症状是"这轮 failed"。
   → configure 时先用 `models.getModel` + `explainUnavailable` 检查，直接回
   「档位 strong 不可用（nexus-codex）：缺密钥：请设置 MYOS_NEXUS_KEY」。

## 实测
```
/resume 9   → 没有会话 #9（现有：0）
/model strong（无 key）→ 档位 strong 不可用（nexus-codex）：缺密钥…
/model strong（有 key）→ 模型已切到 strong → 回答确实来自 gpt-6.2-sol
/thinking low → 已设置
/new → 已开新会话 #1，且沿用 strong
```

## 仍未做
`/fork`（从某条历史消息重开）。它需要 entry 级别的定位，等有需求再做。
