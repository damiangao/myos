# H28 判断采集（RSI 的燃料入口）

## 用户的判断
「trace 没有接入，非常致命——即使我去试用，拿到反馈也无从改进。」

对。事件流记「发生了什么」，但不记「为什么不好」。入口断了，后面的归因全是空的。

## 做了什么
1. `/note <一句话>`：会话中随手记，**自动绑定最近一次运行**
2. `myos note "..."`：场外判断（走路时想到的、第二天补的）
3. `myos feedback`：一屏看全部，带 run_id 与 status
4. 事件流 `judgment.recorded{kind:'verdict', text, target}` + 人读 `feedback/inbox.jsonl`
5. `tool.called` 补上**参数**（截断 500 字符）——判断"为什么搜错了"必须看 pattern

## 三条约束（写进 spec/judgment.md）
- 原文永不改（归一化一次就还原不回来）
- 必须绑定 run + excerpt（否则无法回答"哪一版因何被否"）
- 写入后立刻可查（记了看不到等于没记）

## 实测
`/note 这个回答没给代码示例，太抽象了` → 已记下（run=r-f9442190）
`myos feedback` → 两条，都带 run_id 与 [open]

## 还没接上的半段
判断 → case/rubric 候选的机械化没做。燃料收进来了，还没进发动机。
这是下一步该做的，否则判断只会堆积。
