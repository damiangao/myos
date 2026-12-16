<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
  <img src="docs/assets/logo.svg" alt="myos logo" width="320">
</picture>

</div>

<p align="center"><strong>一个能从经验中学习的个人 Agent Harness。</strong><br>
在终端里完成工作；每次运行都落成事件，下次遇到类似任务时可以比较哪种做法更有效。</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md"><strong>简体中文</strong></a>
</p>

<p align="center">
  <a href="#quick-start">快速开始</a> ·
  <a href="#example">示例</a> ·
  <a href="#features">功能</a> ·
  <a href="#vision-vs-today">愿景与现状</a> ·
  <a href="#architecture">架构</a> ·
  <a href="#roadmap">路线图</a> ·
  <a href="#docs">文档</a> ·
  <a href="#contributing">参与贡献</a> ·
  <a href="#license">许可证</a>
</p>

<p align="center">
  <a href="https://github.com/damiangao/myos/stargazers"><img alt="stars" src="https://img.shields.io/github/stars/damiangao/myos?label=stars"></a>
  <a href="https://github.com/damiangao/myos/forks"><img alt="forks" src="https://img.shields.io/github/forks/damiangao/myos?label=forks"></a>
  <a href="https://github.com/damiangao/myos/issues"><img alt="open issues" src="https://img.shields.io/github/issues/damiangao/myos?label=open%20issues"></a>
  <a href="https://github.com/damiangao/myos/blob/main/LICENSE"><img alt="license" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <img alt="node" src="https://img.shields.io/badge/node-24%20recommended-green">
</p>

> **状态：早期，自己在用。** 日常 agent 能力——TUI、工具、多轮、中断、会话恢复、skills、
> 记忆召回、委派、目标——已经能跑，正在用真实工作验证够不够用。**「从轨迹固化出
> recipe」还没开始**（见[愿景与现状](#vision-vs-today)）。

![myos TUI 对着本地假上游运行（离线、无 API 密钥、脱敏的临时项目）](docs/assets/terminal.png)

<p align="center"><em>真实本地 TUI + 脚本化假上游 + 临时项目，没有付费模型调用。</em></p>

<a id="quick-start"></a>

## 快速开始

使用 **Node 24**（已测版本；锁定的 Undici 8.12.4 要求 Node ≥ 22.19.0，其他版本——包括 22.x——未测）。没有构建步骤——CLI 直接运行 TypeScript。

```bash
git clone https://github.com/damiangao/myos.git
cd myos
npm install
npm link            # 之后从任何项目目录都能直接跑 myos

cd ~/your-project   # cwd 就是 workspace，和 pi 一样
myos                # 进 TUI
```

模型密钥（只设置变量名，不要把密钥值写在命令行里——会进 shell 历史）：

```bash
read -s OPENROUTER_API_KEY   # 粘贴密钥（不回显，weak 档，OpenRouter）
export OPENROUTER_API_KEY
myos                         # strong 档同理使用 MYOS_NEXUS_KEY
```

没配好时启动会报缺哪个变量并以退出码 3 退出，配好后重跑 `myos` 即可。
`myos` 使用 Undici 代理，优先使用 `HTTP_PROXY`/`HTTPS_PROXY`，未设置时沿用
`~/.pi/agent/settings.json` 的 `httpProxy`；`NO_PROXY` 指定直连地址，
`NODE_USE_ENV_PROXY=0` 关闭自动配置。

```bash
myos                # 新会话（默认每次打开都是新会话，不继承上次档位）
myos -c             # 继续当前会话；myos --resume <id> 恢复某个会话
myos --plain        # 无 TUI 的长驻 REPL（管道、远程、调试）
myos chat "..."     # 一次性运行，不继承上一次会话
myos ls             # 项目与会话概览
myos state          # STATE.md 的机器段
myos feedback       # 查看记下的判断
myos --help         # 完整命令列表（check / run / show / coverage / otel check 等）
```

完整的会话内命令表、模型配置与委派细节：[命令、模型与委派](docs/guides/commands.zh-CN.md)。

<a id="example"></a>

## 示例（离线，不需要模型）

当 recipe 的每个节点都是确定性的时，校验与运行都不发模型请求。请在克隆仓库的根目录运行（与 `README.md` 同一目录）：

```bash
node src/cli.ts check examples/demo.recipe.yaml
# OK demo: 2 节点, 3 字段

DEMO_HOME=$(mktemp -d)   # 新建数据目录
RUN_ID=$(node src/cli.ts run examples/demo.recipe.yaml --input examples/demo.input.json --home "$DEMO_HOME" | awk '{print $1}')
# 例如 RUN_ID=r-aaacb81e，运行输出 "r-aaacb81e ok"

node src/cli.ts show "$RUN_ID" --home "$DEMO_HOME"
# 0001 run.started
# 0002 node.started  echo
# 0003 node.succeeded  echo
# 0004 node.started  upper
# 0005 node.succeeded  upper
# 0006 run.finished
```

`demo.recipe.yaml` 用两个测试节点（`test.echo`、`test.upper`）串起共享状态
（`name → shout → final`）；运行记录为事件存入 store。给 `show` 传的 `--home` 必须与
`run` 时相同——不带时会去当前项目 home 里找，并报告该运行不存在。
格式见 [recipe 格式](docs/spec/recipe-format.md)，文件见 [examples](examples/demo.recipe.yaml)。
实际调用 agent 的 recipe（`agent.session@1`）需要配置好的模型档位——见
[配置模型](docs/guides/commands.zh-CN.md#配置模型)。

<a id="features"></a>

## 功能

| 领域 | 现状（今天能用的） |
|---|---|
| 交互式 TUI | 全屏对话（转录本、编辑器、页脚含用量/成本/上下文填充、模型与思考档位）、子代理面板（折叠/展开/翻页） |
| 无头模式 | `myos --plain` REPL 与 `myos chat "<message>"` 一次性运行；recipe 的 `check/run/show` |
| 工具与权限 | `read` / `write` / `edit` / `bash` / 搜索三件套（`grep`/`find`/`ls`）/ `skill`；shell 拒绝名单（`git push`、`git reset --hard`、对绝对路径的递归 `rm` 等） |
| 会话 | 默认新会话；`-c` / `--resume <id>` / `/new` / `/resume`；崩溃恢复确认（你明确选择继续或放弃之前零请求） |
| 委派 | 前台 + 持久后台只读子任务（每父轮上限 8）、结构化并行任务（稳定 ID）、`report_progress`、双向 `ask_parent` / `delegate_reply` / `delegate_guide` |
| 目标 | `/goal`，剩余额度按会话持久化（默认 60 分钟、10 次续行），上一轮真正结束后自动续行，停止原因明确（`GOAL_BLOCKED`、`GOAL_REVIEW`、连续无新证据、轮次/时限） |
| 记忆召回 | 经 `ov find` 的 OpenViking 召回（只进首条 user 消息前缀、带预算、只读）；`ov` 不可用时静默退化为无记忆；`--no-memory` 可关闭（用于可控对照） |
| 判断记录 | `/note` 把判断绑定到最近一次运行；`myos feedback` 查看；`myos state` 维护 `STATE.md` 机器段 |
| Recipe 运行时 | `check` / `run` / `show`，事件 store（JSONL + SQLite），确定性节点执行，逐次归属 |
| 可观测性 | `myos otel check` 发探针 trace 并打印 `traceId`；`myos coverage` 统计 MYOS 活跃时长占比 |
| 模型档位 | `weak`（OpenRouter）/ `strong` 档与命名模型，见 [`profiles/default.yaml`](profiles/default.yaml)；`/model`、`/thinking`、`/settings`（保存到 `~/.myos/tiers.yaml`） |

<a id="vision-vs-today"></a>

## 愿景与现状

myos 关心的是**第二次**：同一件事做了三遍，能不能沉淀成可复用的做法；改了做法之后，
是变好了还是只是变了；变好的幅度，能不能和噪声分开。命题、概念模型与证伪判据见
[设计](docs/DESIGN.md)——每个动作落成事件，每次改动都要有断言，测量结果决定保留还是回滚。

| 愿景 | 今天的诚实状态 |
|---|---|
| 从轨迹固化出 recipe（从 ≥3 条轨迹归纳主路径） | **还没实现。** recipe 可以手写、校验、运行，没有任何「从历史生成」的机制 |
| 在测量下演进 recipe（噪声地板、judge 可靠性、保留/回滚） | 测量部件有（rubric、judge、配对比较），能据此演进的闭环没有。当前 judge 与 strong 档同族，分数带同族自偏置警告 |
| 终端 agent 替代日常路径 | 作者日常在用；试用验收闸门（12 条清单 + 主观题）**还没过**，M2 等在它之后 |
| 外置记忆作为资产级上下文 | 只召回；**写回还没接**（写入走 OpenViking 自己的插件） |
| MCP | 计划接现成，用量最低——**还没开始** |

一句话：今天是「能跑的终端 agent + 事件记录」；学习闭环（它存在的理由）是设计与测量脚手架，还不是运行中的功能。

<a id="architecture"></a>

## 架构

```mermaid
flowchart TB
  CLI["src/cli.ts<br/>myos 入口，退出码 0-5"] --> Sess["harness/session.ts<br/>HarnessSession、恢复闸门"]
  Sess --> Reg["harness/registry.ts<br/>工具、权限、提示"]
  Sess --> Store[("store/events.ts<br/>JSONL + SQLite 事件")]
  CLI --> PI["pi-ai / pi-durable / pi-tui<br/>模型调用、会话状态、TUI"]
  Sess --> PI
  Sess --> Mem["harness/memory.ts<br/>OpenViking 召回（ov find）"]
  CLI --> Recipe["core/parse + runtime/run<br/>recipe check / run / show"]
  Recipe --> Store
  CLI --> Eval["eval/ + telemetry/otlp.ts<br/>judge、覆盖率、OTLP trace"]
```

**和 pi 的关系。** 底层直接用 `pi-ai`（模型调用）、`pi-durable`（会话状态与后台任务）、
`pi-tui`（全屏界面），不自研；自己拥有的是策略层——系统提示、工具集、权限、压缩、
档位、测量。**只有自己拥有的东西，才能被测量驱动地改。** `pi` CLI 保留为对照组：
同一批任务跑两条臂比分数和成本。见 [与 pi 的差距审查](docs/reviews/pi-parity.md) 与
[依赖](docs/spec/deps.md)。

<a id="roadmap"></a>

## 路线图

按当前闸门排序——闸门之下的不插队：

1. **M2 试用验收**——3 个真实任务上比「人工干预次数」和「卡点」不输 pi（[试用清单](docs/reviews/trial-checklist.md)）；M2 还要求日常路径体验超过 pi。
2. **首次固化**——process discovery：从 ≥3 条轨迹归纳主路径，生成带专属断言的 recipe。
3. **首次演进实验**——模型分配（升级版降级扫描）：测量档位分配改动是否经得起噪声地板。
4. **MCP，按需**——用量最低，接现成实现，不自研。

证伪判据与代长规则见 [设计 §1–2](docs/DESIGN.md)。

<a id="docs"></a>

## 文档

- [命令、模型与委派](docs/guides/commands.zh-CN.md)——完整会话内命令表、档位配置、委派细节（英文版：[commands.md](docs/guides/commands.md)）
- [设计](docs/DESIGN.md)——命题、边界、概念模型、架构、路线图
- [开发方式](docs/WORKING-AGREEMENT.md)——loop 的定义、断言归谁、阶段闸门
- [recipe 格式](docs/spec/recipe-format.md) · [事件模型](docs/spec/event-model.md) · [harness](docs/spec/harness.md)
- [与 pi 的差距审查](docs/reviews/pi-parity.md) · [试用验收清单](docs/reviews/trial-checklist.md)

<a id="contributing"></a>

## 参与贡献

欢迎 issue 与 PR。按项目约定：提交前跑 `npm test` 与 `npm run typecheck`（都必须退出 0）；
`spec/` 是验收断言、人所有，无人在场不得改，实现断言放 `tests/`；代码注释一律英文；
`spec/` 与 `tests/unit/` 只能离线运行，不得出现网络或真实模型调用。

```bash
npm test                    # spec + unit（离线）
npm run typecheck           # tsc --noEmit——放行闸门
npm run check:comments      # 注释一律英文
```

<a id="license"></a>

## 许可证

[MIT](LICENSE)
