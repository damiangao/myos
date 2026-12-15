# H15 记忆召回（有了外置记忆后设计怎么变）

## 验收
1. 召回内容只进「首条 user 消息前缀」，不进系统提示
2. 有预算上限（5 条 / 4000 字 / 单条 1200 字），超限截断且记录
3. `run.started` 记录 memory.on / entries / chars / truncated / uris
4. 评测路径不传 memory（两臂输入必须一致）
5. `myos chat --no-memory` 可关
