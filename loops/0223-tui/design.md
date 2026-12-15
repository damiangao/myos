# H23 设计

## 用户的判断（决定性的）
「没有 GUI 我可以理解，没有 TUI 我根本不想用，你的覆盖率永远都是 0。」

对——TUI 不是界面美化，是覆盖率的前提。替代 Orca 的第一步是「愿意在里面待着」。

## 关键决定
1. **不自己写 TUI**：用 `@earendil-works/pi-tui`（pi 自己的界面库，97 个导出：
   Editor / Markdown / Loader / ProcessTerminal / KeybindingsManager）。
2. **先修一个前置债**：`runInHarness` 每轮都重开 Harness（开 sqlite、重建 registry）。
   一次性命令无所谓，TUI 里每句话都重开就明显卡。抽出 `openSession()`：一次打开、多次提问。
   顺带还掉「一次 recipe 开 N 次 Harness」那笔债。
3. **加 `--plain`**：非 TUI 的长驻 REPL。理由有二——管道/远程场景需要；TUI 在非交互环境无法验证，
   而 REPL 可以，两者共用同一个 session，逻辑能被测到。
4. 记忆只在开场召回一次（spec/memory.md §1），不是每轮。
