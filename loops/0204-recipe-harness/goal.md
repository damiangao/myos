# H04 recipe 驱动 harness

## 验收
1. recipe 的两个 agent 节点按依赖顺序执行，tier 被解析到不同模型
2. `agent.session@1` 把节点 tier 映射到 profile 的模型
3. 空回答被判为失败（不进评测）
