# L03 跑通一个 recipe

## 验收断言
1. 三节点 recipe 跑出 ≥4 条事件，seq 在 run 内严格递增
2. 节点按依赖顺序执行（a → b → c）
3. `out` 正确投影到最终状态
4. 未注册的 impl 让 run 失败并记 `node.failed`
5. `myos show` 按 seq 顺序打印
