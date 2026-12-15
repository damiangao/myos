# H04 记录

## 实测
recipe（2 个 agent 节点）在真实模型上跑通：status ok，out 正确。
事件序列：node.started → node.succeeded → run.finished（harness 事件与 recipe 事件目前是两套，见下）。

## 一个结构性发现（重要）
**现在有两套事件流**：recipe 层的 `src/runtime/run.ts` 与 harness 层的 `src/harness/run.ts` 各写各的。
同一个节点既会产生 recipe 的 node 事件，又会产生 harness 的 run 事件，观察时需要对应关系。
→ 下一步要做的：harness 的 run_id 进 recipe 的 node 事件 payload（现在已经返回 `harness_run`，但没落到事件里）。
否则「这个节点为什么失败」要跨两套流去查，可观测性就断了。

## 改题
无。
