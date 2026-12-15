# H23 TUI（可日常用的前提）

## 验收
1. `myos` 无参数进 TUI；`myos --plain` 进无 TUI REPL
2. 一个进程内多轮对话，不重开 Harness
3. 流式输出进界面；Ctrl-C 中断当前回答（不是退出）；空闲时 Ctrl-C 退出
4. `/exit` 退出并收尾会话
