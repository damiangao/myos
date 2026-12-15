# H27 记录

## 两个坑（都是"看起来对、跑起来错"）
1. **`{ output: '字符串' }` 是错的**。`ToolExecutionResult.output` 要求 content 数组，
   传字符串会让工具在运行时失败，而模型只会说"结果没有返回"——完全不像参数错误。
   正确写法是 `api.output(text)` 后 `return {}`。
   → 这个坑让模型退回 bash 去搜，表面看像"模型不听话"。

2. **`live.tools` 抓不到快工具**。pi.live 的 tools 只在工具轮进行中存在；
   grep/find/ls 几毫秒就结束，watch 两次提交之间已经清空。
   → 补一次转写扫描（`conv.entries({order:'descending'})` 取本轮 toolCall），
   保证「这轮用了什么」一定有条目。事件里 `source: 'transcript'` 标明来源。

## 实测
`myos --plain` 让模型用 grep 搜 8080 → 命中 3 个文件；
事件流出现 `tool.called{name:'grep'}`。

## 已知偏差
TUI 里还不显示 `[tool] name`（一次性 `myos chat` 会显示）。事件流里有，界面没有——先记账。
