# H03 设计

## 角色 → 档位（用户 2026-12-08 定）
- 计划/判断 → `strong` = gpt-6.2-sol（codex 中转，openai 协议）
- 干活 → `weak` = deepseek-flash
- 打分 → `judge` = claude-opus-5-5（anthropic 中转）

## 关键决定
1. **tier 仍是能力档，不是角色**。角色映射写在 profile 注释里：计划用 strong、干活用 weak。
   把角色写进 tier 名会把「能力」和「用途」绑死，以后想「这步用强模型但仍算干活」就表达不了。
2. **直连中转用 `createProvider`**：`anthropicProvider()` 不接受 baseUrl（无参），必须自建 provider
   并挂上对应 api 模块（`api/anthropic-messages` / `api/openai-completions`，导出是 `stream`/`streamSimple`，不是工厂）。
3. **内置 provider 的密钥走 `createModels({credentials})`**，而不是只塞 env。
   否则 deepseek 这类内置 provider 拿到不 key——症状是 0 token、status failed，看起来像模型问题。
4. **密钥只在内存里**：来源是 `apiKeyEnv` 指定的环境变量或 `~/.pi/agent/auth.json`；不进仓库、不进事件流。
5. judge 的 provider id 用 `nexus-opus`，避免与 strong 的中转共用一个 id（两者 baseUrl 与协议不同）。

## 怎么回滚
profile 改动是数据，回滚即改回；代码层只动 models.ts。
