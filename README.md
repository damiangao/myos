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
| `/goal [--minutes 1..120 --rounds 1..20] <目标> [:: 文件1,文件2]` | 显式启动目标；默认 60 分钟、10 次续行（含首轮最多 11 轮）。宿主在上一轮真正结束后自动续行；可观察文件全部实际变更、`GOAL_BLOCKED`、`GOAL_REVIEW`、连续两轮无新证据或到达轮次/时限时停止并说明原因。目标与剩余额度按会话持久化；后台委派期间后台等待，全部成功后只唤醒一次自动续行，失败/取消/用户改意/超时/额度耗尽不新派发。普通单轮超时默认 10 分钟（`MYOS_TURN_TIMEOUT_MS` 可调）；Goal 无合法显式该变量时单轮按剩余总时长，合法显式值仍为上限。 |
| `/goal status` `/goal pause` `/goal resume [--minutes N] [--rounds N]` `/goal clear` | 查看、暂停、恢复（默认继承剩余额度）或清除当前目标；暂停/中断后普通提问优先，原目标等待显式恢复 |
| `/delegate [list\|status <id>\|cancel <id>\|reply <id> <问题序号> <答复>\|guide <id> <引导>]` | 查看、停止、答复或引导本会话的后台委派任务：稳定任务 ID、状态、公开进展、待答问题、交接记录、结果引用与父轮次归属 |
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

## 委派角色与结构化并行任务

`delegate(task)` / `delegate(tasks: [字符串])` 的旧调用保持不变（默认 `weak` 档，`role` 仍可用）。新的并行结构化任务在 `tasks` 里传对象，逐项带稳定 `id`、`task`、`deliverables`（交付物）、`forbidden`（禁改项）、`role`、`model` 和 `thinking`；同批 ID 必须唯一，缺字段、未知角色、未配置模型或无效思考档位会在创建子会话和发请求前整批拒绝。

角色默认模型与思考档位在 profile 的 `roles` 里配置（默认 profile 不改变原有实际路由）；逐项 `model`/`thinking` 显式覆盖角色默认，且只能指向 profile 已配置的模型（`weak` / `strong` / 命名模型）：

```yaml
roles:
  scout:
    model: weak
    thinking: low
  reviewer:
    model: strong
    thinking: high
  docs:
    model: muse
    thinking: medium
```

首版主会话独占写入，子任务继续只读（`read` / `grep` / `find` / `ls` / `skill`），只能通过 `report_progress` 主动上报简短公开进展；进展与完成后都会在 TUI 与 plain 输出里显示，结果明确标注完成 / 失败 / 已中断 / 超时终态。结果按输入槽位返回并带稳定 ID，乱序完成不会错配。委派槽位、每父轮最多 8 个子任务的上限、只读权限和实际路由（模型与思考档位）在崩溃恢复重放时校验，路由不一致会拒绝复用而不是重跑或新建子会话。Goal 审计同一批的结构化结果：缺失、失败、中断或超时都会阻止 Goal 继续，成功的任务数计入目标委派累计。

子任务回答为空、仅空白或被截断（`stopReason=length`）时，前台两条路径、后台收尾和引导跟进收尾都按失败处理并保留失败证据（截断片段、`stopReason`、用量与子会话归属），绝不拿旧答案冒充完成。旧字符串任务的 `role` 与结构化任务一样按 `profile.roles` 的默认模型与思考档位路由；显式 `tier: strong` 或逐项 `model`/`thinking` 覆盖优先，角色未配置或运行时无路由时安全回退到旧档位路由。Goal 审计区分“未启动的参数拒绝”（工具在创建子会话前整批拒绝、未执行）与真实执行失败：前者不计为委派失败，只有同一个稳定任务 ID 在本轮得到完整可核验的纠正成功才恢复，其他任务的成功不能覆盖真实失败或未纠正的拒绝。用户明确要求独立评审时，主会话应把评审本身交给结构化 `reviewer` 只读子任务真实执行，不自评代替；普通任务不额外委派评审。

显式传 `background: true` 可把只读子任务交给持久后台任务：工具立即返回稳定 `bg-…` 任务 ID，主会话可以继续处理新输入。后台任务由 `pi-durable` 的会话内后台任务持有子会话，进度通过 `report_progress` 写入任务文档，完成后在父会话写入 `myos.delegate.notice` 持久通知、在父轮次事件里记录 `task.notice`，并在 plain/TUI 空闲时显示一行完成/失败/取消提示；子任务的过程事件归属后台任务运行，不污染父轮次。`delegate_status` / `delegate_cancel` 工具按调用者（工具调用所在会话）归属查询和取消，`/delegate list|status|cancel` 作用于当前会话；取消会级联中止子会话且不再调度，未知、已终止或其他会话的任务不列出也不可取消。后台任务与前台共用同一父轮 8 个子任务限额、只读工具与角色/模型路由校验。重启后同一持久任务和子会话回放：已提交的子请求按稳定 requestId 去重，不重复创建子会话、不重复投递输入，已提交的答案直接复用；但崩溃时仍在途、尚未写入答案的模型请求可能在恢复后重发一次，上游对已中断请求是否计费取决于提供商，因此不能保证“绝不重复请求、绝不重复计费”。Goal 遇到仍在运行的后台委派会进入 `waiting-background`（等待后台委派）：等待期间不占住前台输入，主会话仍可收新消息；等待的任务全部成功后宿主只唤醒一次并自动续行下一轮；任一任务失败/取消、用户新指令改意、`/goal pause` / `/goal clear`、目标超时或续行额度耗尽都不会新派发；重启时该等待目标会进入现有恢复确认（未确认零请求，确认期间目标或额度变化使旧确认失效）。无法对应到可核验后台任务的未确认委派仍停在 `paused-delegation`，不会提前放行。

后台只读子任务还支持双向协作：子任务可用仅后台子任务提供的 `ask_parent` 工具（参数 `text`）提问并停车等待，直到父会话答复、任务取消或硬时限到达；父模型可用 `delegate_reply`（按 `bg-…` 任务 ID 和问题序号）答复、用 `delegate_guide` 主动引导，CLI 用户可用 `/delegate reply <任务ID> <问题序号> <答复>` 与 `/delegate guide <任务ID> <引导>`。提问、答复和引导都写入任务文档的 `handoffs` 并在父会话记 `myos.delegate.handoff` 持久条目，带任务 ID 与逐任务递增序号；每个提问只触发一次有界唤醒、每条答复只送一次、每条引导经子会话 steer 只下发一次；归属按工具调用会话/当前会话校验，跨会话的答复与引导被拒绝；已取消或终态任务拒收，终态时关闭未答问题。普通非 Goal 会话只通过空闲通知显示提问与提醒，不自动唤醒父模型；显式 Goal 等待后台时，新提问会触发一次父会话唤醒（消耗目标轮次额度并受时限约束，同一序号不重复唤醒），父模型答复后目标回到等待，子任务全部成功后再按既有规则只唤醒一次续行；没有新授权不会重启子任务或目标。后台子任务默认硬时限 15 分钟（`MYOS_DELEGATE_BG_TIMEOUT_MS` 可调），超时按 `timeout` 停止、中止子会话、关闭未答问题且不自动重启；超过无进展提醒间隔（默认 60 秒，`MYOS_DELEGATE_BG_IDLE_REMIND_MS` 可调）仅提醒，不重启子任务（`report_progress`、提问/答复/引导刷新活动时间）。实际限制：非 Goal 会话的提问不会自动唤醒模型，需用户用 `/delegate reply` 或后续轮次让父模型调用 `delegate_reply`；唤醒次数受 Goal 续行额度与时限限制；无进展提醒依赖宿主轮询（plain/TUI 已轮询）；硬时限只约束后台子任务，前台子任务仍受父轮次超时约束；引导经由子会话 steer 交付，在子任务收尾边界到达的引导可能开启一次额外子运行，后台任务在硬时限内等待子会话空闲后记录最新的最终回答文本。

全屏界面输入区上方常驻一个紧凑的子代理面板（最多 6 行，随终端高度收缩）：每行显示子任务的任务摘要、轮次/尝试序号（同轮相同任务按 `第N次` 区分）、角色/模型、运行时长和结构化状态（排队中 / 运行中 / 等待父答复 / 执行完成 / 失败 / 已中断 / 超时）。前台任务按轮次身份区分，同一 slot 在下一轮是新记录；后台任务按 `bg-…` ID 去重，主代理忙碌时也会刷新。点击面板标题行可折叠为一行实时摘要，点击任务行可展开查看结果或错误原文；历史超过面板容量时可点“前一页/后一页”翻页，展开的任务始终固定可见；详情过长时可点“↑ 上/↓ 下”逐页翻阅全部行（超长行按显示宽度换行）。折叠、展开和输入框草稿在刷新时保留。运行时长只在有可靠开始时间时显示，没有可靠开始时间时显示“时长未知”，不会用创建时间冒充；排队时间不计入运行时长。详情里的完整结果保留换行、显示行数与末尾结论，不把全文写入持久进度事件。面板只读任务快照，不消费完成通知、不唤醒 Goal、不新增模型请求；任务执行完成不等于评审通过，面板不猜评审结论，评审原文只在详情里查看。没有子任务时面板隐藏。plain 模式不显示面板。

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
