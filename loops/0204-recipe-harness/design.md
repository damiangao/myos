# H04 设计

## 接缝
`src/runtime/agent-impl.ts` 注册 `agent.session@1`：一个节点 = 一次 harness 会话。
impl 拿到 `tier` 与运行时上下文（models/profile/home/cwd），自己解析成具体模型。

## 关键决定
1. **tier 解析在 impl 里，不在调度器里**。调度器只负责顺序与数据流；「这个档位在本设备上是哪个模型」属于 profile，属于 impl。
2. **空回答 = 失败**。模型可能只产出 reasoning 或被截断，`textOf` 得到空串。
   若不拦，评测会把它算成「部分满足」，污染分数且极难发现。
3. 每个节点一个 conversation（durable 的隔离单位）。代价是每次开一次 sqlite；
   单人量级可忽略，但**这是要还的技术债**：多节点同一 recipe 应复用同一个 Harness 实例。

## 已知偏差
现在一次 recipe 运行会开 N 次 Harness（N=节点数）。等 L05 之后改成一次开、多次 submit。
