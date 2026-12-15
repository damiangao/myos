# H37 TUI 修好（翻车复盘）

## 现象
浩然在真终端 `myos` → 打印提示后直接回到 shell。

## 三个问题叠在一起
1. **main 返回 0 把界面杀了**：`startChatTui()` 是同步的（`tui.start(): void`），
   启动后靠事件循环活着；但 cli 紧接着 `return 0`，外层 `.then(c => process.exit(c))` 立刻退出。
   → 改成等待一个永不 resolve 的 Promise，退出交给 TUI 内部。
2. **发第一条消息就崩**：`new Loader(dim('思考中…'), tui)` 参数顺序错。
   真实签名 `new Loader(ui, spinnerColorFn, messageColorFn, message?)` → `this.spinnerColorFn is not a function`。
3. **回答不显示**：只靠流式增量填 Markdown，deepseek-flash 不吐 delta 时 `acc` 一直是空。
   `--plain` 有兜底，TUI 没有。→ 补兜底：无增量就 `live.setText(r.text)`。

## 顺带
- shebang 改成 `#!/usr/bin/env -S node --disable-warning=ExperimentalWarning`，去掉每次启动的 SQLite 警告
- 未初始化的提示搬进界面（原来先 write 再建屏，看着像刷两遍）
- `/model` 帮助文字更新（支持任意名字）
- 新增 `scripts/tui-smoke.sh`：pty 里跑一遍完整交互

## 教训（写进 spec/cli.md 附录）
**启动成功 ≠ 能用。** 我之前把「能起来」当成验证过，这是伪验证。
现在有脚本：标题 / 就绪 / 输入回显 / 一轮问答 / /new 隔离 / 无异常，7 项全 PASS。
