# H13 设计

## 关键决定
**不自造 workspace 格式。** 用户指出「业界已经趋同」，核实后确认：
- AGENTS.md：26.3% 热门仓库 / 59.6% 最热那批；CLAUDE.md 通常是它的指针
- SKILL.md：2025-10 起主流 agent 通用
- MCP：`mcpServers` 键为 Claude Code / VS Code / Copilot 共用

所以只写读取器，`.myos/` 只放运行时数据。

## 细节
1. 向上最多找 8 层，先 AGENTS.md 再 CLAUDE.md。
2. 超过 32KB 不注入正文，只留路径——否则一个坏文件能把每次请求都撑爆。
3. 注入位置是 harness 的 `myos-rules` 节，与 recipe 带来的 rules 拼接，**项目约定在前**（长期指令优先）。
4. `run.started` 里记录 `context_file` 与 `context_bytes`，方便回溯「这次为什么这么说」。
