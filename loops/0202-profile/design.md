# H02 设计

## 关键决定
1. **族用模型名前缀判断**（claude/glm/minimax/deepseek/gpt/qwen），是启发式。理由：provider 不可靠——
   `new-api` 这个中转同时代理 claude 和 glm，用它当族会把两个不同家族算成同族。
2. **两条机械约束**，因为这两件事一旦错，结果看起来完全正常：
   - judge 与 tier 同族 → 自我偏好，分数虚高
   - weak 与 strong 同族 → 档位差太小，n=10 时必然测不出
3. `local: null` 是合法值（无端点），但 `resolveTier('local')` 必须抛错，不许静默回退到 weak。
4. profile 不进 recipe；recipe 只写 tier。

## 已知偏差
Opus 的 max-out 只有 16.4K（catalog 里），比 MiniMax 与 deepseek 小一个数量级。
长输出任务上 strong 可能先被截断——`stopReason: length` 要在事件里可见，不能当成功。
