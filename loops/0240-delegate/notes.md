# H40 subagent：`delegate`（M2 档 A+B）

## 验收断言
一个真实任务里用 `delegate` 并行起 2 个子会话，父会话拿到两份结论并据此作答；事件里能看出父子关系与各自 model/tier/usage；子任务失败不影响父会话且原因可读；全流程可离线验证。

## 做了什么
- `src/harness/delegate.ts`：`runDelegate()` 起一个**独立 durable 会话**（`ownership: 'independent'`），
  提交任务、等结果、提交为 assistant 条目；`createDelegateTool()` 暴露成一个工具，参数
  `{ task | tasks[], tier, role }`，`Promise.all` 并行。
- 额度：默认 `weak`（升 `strong` 必须显式传），单次调用上限 8 个子任务，超了在花任何钱之前拒绝。
- 子会话**不带记忆召回**（`memory` 只在父会话首轮注入），角色提示词内置 scout/researcher/reviewer。
- `session.delegate()` 记账：一次委派写一对 `run.started{via:'delegate'}` / `run.finished{children:[…]}`
  （task 截断 120 字、tier、role、status、model、conversation_id、cost、usage），不记正文。
- 失败隔离：子会话 `unanswered` 时取 `detail`（如 `child provider down`）回给父会话，父会话照常继续。

## 实测
- 离线（faux）：两个子任务并行返回两份结论；一个子会话报错时父会话仍 `ok` 且原因可读；9 个子任务被拒且零子调用；
  两个子会话 conversation_id 不同。
- 真机（DeepSeek Flash）：一次真实任务并行两个搜索子任务，两边分别找到 `src/a.ts` / `src/b.ts`，
  父会话只回两个文件名；事件里 `count:2`、两个 child 各自 usage。

## 未做（按文档已明确排除）
- 后台运行（档 C）、角色模板体系（档 D）。
- 子会话不继承 AGENTS.md/STATE.md 规则（当前 `rules` 传空）：真实任务里子会话只靠任务描述。
  若以后要"子会话按项目约定判断"，需要把规则一并注入并计入成本。
