# myos

**一个能从经验中学习的个人 Agent Harness。**

你可以在终端里用 myos 完成工作。它会记录 Agent 的操作，让你在下次遇到类似任务时，能回头比较哪种做法更有效。

> **状态：早期，自己在用。** 日常 agent 能力（TUI、工具、多轮、中断、会话恢复、skills、记忆）
> 已经能跑，正在用真实工作验证够不够用；「从轨迹固化出 recipe」还没开始。
> 英文版：[README.en.md](README.en.md)

## 为什么不是又一个 agent CLI

现成的 agent 都擅长「这一次帮你做完」。myos 关心的是**第二次**：

- 同一件事做了三遍，能不能沉淀成一个可复用的做法
- 改了做法之后，是变好了还是只是变了
- 变好的幅度，能不能和噪声分开

所以 myos 里每个动作都落成事件，每次改动都要有断言，测量结果决定保留还是回滚。
没有测量支撑的「优化」不算优化。

## 快速开始

```bash
git clone https://github.com/damiangao/myos.git
cd myos
npm install
npm link            # 之后从任何项目目录都能直接跑 myos

cd ~/your-project   # cwd 就是 workspace，和 pi 一样
myos                # 进 TUI
```

`myos` 使用 Undici 代理，优先使用 `HTTP_PROXY` 和 `HTTPS_PROXY`，未设置的项沿用 `~/.pi/agent/settings.json` 的 `httpProxy`。`NO_PROXY` 可指定直连地址，`NODE_USE_ENV_PROXY=0` 可关闭 myos 的自动配置。

只需要 Node ≥ 24。默认 `weak` 是 OpenRouter 的 `meta/muse-ember:floor`（max），用 `OPENROUTER_API_KEY`；`strong` 是 `gpt-6.3-astra`，用 `MYOS_NEXUS_KEY`。没配好时启动会报缺哪个变量并以退出码 3 退出，配好后重跑 `myos` 即可。不要把密钥写在命令行里（会进 shell 历史）：先运行 `read -s OPENROUTER_API_KEY` 粘贴密钥（不回显），再运行 `export OPENROUTER_API_KEY`，然后重跑 `myos`；`strong` 同理用 `MYOS_NEXUS_KEY`。

```bash
myos                # 新会话（默认每次打开都是新会话，不继承上次档位）
myos -c             # 继续当前会话；myos --resume <id> 恢复某个会话
myos --plain        # 无 TUI 的长驻 REPL（管道、远程、调试）
myos chat "一句话"   # 一次性运行，不继承上一次会话
myos ls             # 项目与会话概览
myos state          # STATE.md 的机器段
myos feedback       # 查看记下的判断
```

## 会话内命令

| 命令 | 作用 |
|---|---|
| `/init` | 让 agent 读仓库、写 `AGENTS.md`（内容来自实际读到的文件） |
| `/model [名字]` | 换模型；不带参数列出全部（档位 / 命名模型 / `provider/model`） |
| `/thinking [档位]` | 查看或设置思考档位，按当前模型支持的档位校验 |
| `/settings` | 全屏下选择 weak 或 strong 的默认模型和思考档位，Esc 取消。保存到 `~/.myos/tiers.yaml`，对新会话和新委派生效。当前和恢复的会话保持原设置。 |
| `/new` `/resume <n>` | 新会话 / 切会话 |
| `/reload` | 重载扩展与 skills |
| `/trust` | 记住当前目录的项目信任 |
| `/note <一句话>` | 记下判断（「这不对」），绑定到最近一次运行 |
| `/exit` | 退出 |

## 配置模型

`profiles/default.yaml` 把「档位」映射到具体模型，recipe 里只写档位，不写模型名：

```yaml
tiers:
  weak:
    provider: openrouter
    model: meta/muse-ember:floor
    baseUrl: https://openrouter.ai/api/v1
    thinking: max        # 新会话的默认思考档位
  strong:
    provider: nexus-codex
    model: gpt-6.3-astra
    baseUrl: https://…/codex_pro
    apiKeyEnv: MYOS_NEXUS_KEY
    contextWindow: 272000  # 超过它按高档计价（astra 与 sol 同分档）
    thinking: low
```

密钥从不进仓库：先读 `apiKeyEnv`（`strong` 是 `MYOS_NEXUS_KEY`），未声明时读 `<PROVIDER>_API_KEY`（默认 `weak` 是 `OPENROUTER_API_KEY`），其次读 `~/.pi/agent/auth.json`。只写变量名，不写密钥值。

## 文档

- [设计](docs/DESIGN.md) —— 命题、边界、概念模型、架构、路线图
- [开发方式](docs/WORKING-AGREEMENT.md) —— loop 的定义、断言归谁、阶段闸门
- [recipe 格式](docs/spec/recipe-format.md) · [事件模型](docs/spec/event-model.md) · [harness](docs/spec/harness.md)
- [与 pi 的差距审查](docs/reviews/pi-parity.md) —— 借谁的力量、自己拥有什么
- [试用验收清单](docs/reviews/trial-checklist.md) —— 什么现象算「基本能力够了」

## 和 pi 的关系

底层直接用 `pi-ai`（模型调用）和 `pi-durable`（会话状态与任务），不自研；
自己拥有的是策略层——系统提示、工具集、权限、压缩、档位、测量。
**只有自己拥有的东西，才能被测量驱动地改。** `pi` CLI 保留为对照组，同一批任务跑两条臂比分数和成本。

## License

MIT
