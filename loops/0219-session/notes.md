# H19 记录

## 实测
```
chat "记住数字 42"        → OK
chat "数字是多少？"        → 42            （同会话，记得）
chat "..." --new          → 不知道         （新会话，上下文清空）
ls                        → runs=1 last=... ok 验收一下 ls 能显示任务
```

## 一个被 ls 逼出来的缺口
harness 路径之前**没有**发 `judgment.recorded{kind:'task_input'}`——只有 pi 适配器发。
这导致 ls 永远显示不出任务内容。补上后事件流也完整了（「这次在做什么」有据可查）。

## 取舍
用「一个会话一个 sqlite 文件」而不是 `createConversation`：
不依赖未验证的 API 形状，且会话在磁盘上可见（可备份、可删、可直接 SQL 查）。
代价是文件数会涨——等有清理策略再说。

## 改题
无。
