# H26 斜杠命令取代 myos init

## 用户的纠正
「我没见过哪个 agent 这么干的，你别乱搞。claude 是 `/init`，pi 好像就没有这个东西。」

对——`myos init` 是我自己发明的 CLI 子命令。行业做法是**会话内命令**。

## 改动
1. 删掉 `myos init` 与 `src/harness/init.ts`（连同测试）。
2. 新增 `src/tui/commands.ts`：`/init`、`/state`、`/exit`、帮助。
3. **`/init` 不是套模板**：它把一段任务交给 agent——读仓库、写 AGENTS.md、内容必须来自实际文件。

## 为什么这个设计更好（实测证据）
在一个只有 README + 空壳代码的仓库里跑 `/init`，它：
- 写了带出处的 AGENTS.md（每条事实注明来源文件）
- 主动发现 **README 声称有汇率 API，但 `src/server.js` 只有一行 console.log**
- 只诊断不擅自改代码，并问要不要修

模板生成器做不到这些。**关键差别：模板是猜的，agent 是读的。**
而 AGENTS.md 会被后续 agent 当作权威指令，错误的构建命令比没有文件更有害。

## 空目录里的行为
`/init` 在全新空目录里**拒绝生成**，说明原因，并给三个选项（给路径 / 给 clone 地址 / 要带「待填」标注的骨架）。
与 H25 定的原则一致：没有事实就不写。
