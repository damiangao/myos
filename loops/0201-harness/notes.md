# H01 记录

## 三个踩到的坑（都不在文档表层）
1. **`extensions` / `tools` 要传对象，不是名字。** 传 `['myos']` 会抛
   `Value contains a non-JSON undefined`——内部 `names()` 做的是 `items.map(i => i.name)`，字符串没有 `.name`。
   这个错报信息完全不指向真正原因，会浪费很久。
2. **assistant entry 的内容在 `entry.model[0]` 里**，不在 `entry.content`。
   形状是 `{ kind:'pi.assistant', model:[{content:[{type:'text',text}], usage}], byTaskId }`。
3. **`settled.answer` 是草稿 id，不是文本**，必须 `conv.commit(tx => tx.entry(AssistantEntry, settled.answer))` 才落成 entry。

## 与设计的一处偏差
`section()` 的空字符串会在系统提示里留一个空节。不影响正确性，但会让「提示体积」计量偏大。
→ 之后接成本记账时要按实际渲染内容计量，不能按节数。

## 改题
无。三条断言按原计划。
