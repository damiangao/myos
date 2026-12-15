# H36 把实跑验证变成可重复的测试（review #11 + #12）

## #12 先抽函数，测试才有地方落
新增 `src/harness/transcript.ts`：`toolCallsFrom(entries, sinceId)` / `toolNamesOf`，纯函数。
`session.ask()` 里那段 20 行的转写扫描整段换掉。

## #8 的边界
`perEntry.reverse().flat()` —— 反转的是**条目顺序**（转写是新的在前），
条目内部的多个工具调用保持原序。第一版写成 `out.reverse()` 把内部顺序也翻了，测试立刻抓到。

## #7 的测试
`tests/integration/recipe-agent.test.ts`：真跑一条带 `agent.session@1` 的 recipe，
断言 ` ok`、事件里有 `node.succeeded` 和「收到」、会话落在 `session-runs.sqlite`。
默认 skip，`MYOS_INTEGRATION=1` 才跑（和现有集成测试一致）。

## #9 的测试
`locateRun()` 从 CLI 抽到 `home.ts`，可单测：项目 home 里能找到，乱 id 返回 undefined。
顺带修了 CLI 里残留的 `found` 变量（重构时漏改，实跑才暴露）。

## 断言
115 → 121（+5 transcript，+1 locateRun），集成测试 +1（默认 skip）
