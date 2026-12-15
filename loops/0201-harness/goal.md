# H01 harness 骨架（L2 自研层）

## 验收
1. 用 faux provider 跑一次 harness，事件序列为 run.started → node.started → node.succeeded → run.finished
2. node.succeeded 带 usage；run.finished 带 harness 级 usage
3. 事件 append-only，seq 递增
