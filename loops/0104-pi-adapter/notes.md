# L04 记录

## 实测数据（全库 8538 条带 usage 的 assistant 消息）
- usage 存在：8538/8538
- cacheRead > 0：7988
- reasoning > 0：3756
- cost.total 存在：5325（全部 `totalFromProvider: false`）
- 模型分布：deepseek-flash 4786 / glm-5.3-flash 1254 / glm-5.3 990 / claude-sonnet-5 744

## 结论
决策点 A 解除：成本维度成立。L11（成本记账）与 L14（模型分配）可以按原计划做。

## 两个额外发现
1. **`agent_end` 不是结束**，`agent_settled` 才是。这条如果不查，L05 的 run 边界一定写错。
2. **pi 的 CLI flag 几乎一一对应我们的 grant 模型**：`--tools` / `--exclude-tools` / `--no-tools` / `--thinking` / `--model`。
   意味着 recipe 的 `grant` 段可以直译成 pi 参数，不需要中间层。
3. `--session-dir` 可以指到 MYOS_HOME，等于我们自己持有会话文件。

## 改题
无。

## 第二个坑：插话位置用 turn 编号是错的
`turn` 在 `turn_start` 时就自增，所以「第 1 轮刚结束、新一轮刚开始」时 turn 已经是 2。
用 turn 当「插在第几步之后」，会把位置报成 2。
改成 `after_turn = turn - 1`，字段名也改，避免下一个人再误解。
→ 命名比注释更可靠：`position` 太含糊，`after_turn` 不会错。
