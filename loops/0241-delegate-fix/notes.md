# H41 委派评审返工

评审 7ee38cd 的四个 P1 与一个 P2，逐条修：

1. **子任务权限收窄**：子会话改用只读注册表（`read` / `grep` / `find` / `ls` / `skill`），
   没有 `write`/`edit`/`bash`，也没有 `delegate`（不能有孙会话）。并行扫描不再共享写权限。
2. **父轮中断传导**：`ask()` 建一个 turn 级 `AbortController`，超时与 Ctrl-C 都触发它；
   `delegate` 把它传给子会话，父轮取消即 `conv.abort()` 子会话。离线验证父轮返回 `aborted`、
   子请求的 signal 变 `aborted`（原来会一直等到子任务自己结束）。
3. **上限按父轮累计**：`delegateUsed` 以父 run_id 记账，5 + 5 现在第二批被拒（原来两批共起 10 个）。
4. **事件可归属**：`parent_run_id` 填真实父 run；`run.started` 在子任务开跑前写；子任务用量取
   **子会话自己的 usage 账本**（`harness.snapshot(UsageDoc, convId)`）而不是最后一轮的 `last.usage`；
   父轮 `run.finished` 用量改成本会话账本，不再用「存储内全部会话」的累计值。
5. **思考档位**：`resolveTier` 一并返回 profile 里该档位的 `thinking`，子会话显式传入。
   离线观测：父 `high` → 子 `max` → 父 `high`（原来子是 `off`，与「弱模型开高档并行」的用法相反）。

验证：168 断言全绿；真机 DeepSeek Flash 并行两路，子会话报告 `$0.0011`，父会话两个答案正确；
事件父子归属为 `true`，子工具集为 `find,grep,ls,read,skill`。
