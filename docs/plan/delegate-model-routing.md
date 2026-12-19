# MYOS 任务路由与 Ultracode

> 设计草案，待评审。目标是让用户用一句话交代结果，由 MYOS 拆任务、按交付物选模型、执行并提交验证证据。

## Pi Code Mode 和 Claude Code Ultracode

| 能力 | 负责什么 |
|---|---|
| Pi Code Mode | 模型写一段 JavaScript，在 QuickJS 里批量或串行调用会话工具，把筛过的结果带回主会话。脚本还能调用 `models.classify()`，例如 Typesafe `jev-latest`。 |
| Pi 加 `pi-subagents` | 提供独立子会话、按角色设模型和思考档、前后台编排与进度视图。用自然语言要求工作流，或编排已有的子 agent，就能完成同类任务。 |
| Claude Code Ultracode | 让 Claude 根据需求写 dynamic workflow，由运行时在后台按阶段调度子 agent，汇总和交叉验证。提示词里的 `ultracode` 可单次触发，`/effort ultracode` 可打开会话级自动编排。当前会话开关沿用所设推理档位。 |

MYOS 已依赖的 `pi-durable` 公开导出了 `@earendil-works/pi-durable/codemode`。设计复用它的脚本执行和嵌套工具调用，继续用 MYOS `delegate` 创建独立子会话。`/ultracode` 的产品逻辑是从用户目标生成计划、自动路由、限制执行并展示验证证据。

参考 [Pi Code Mode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md) · [pi-subagents 工作流](https://github.com/nicobailon/pi-subagents/blob/main/docs/workflows.md) · [Claude Code dynamic workflows](https://code.claude.com/docs/en/workflows#have-claude-write-a-workflow) · [pi-durable Code Mode](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md#code-mode)

## 按交付物选模型

| 角色 | 默认执行模型 | 交付物 |
|---|---|---|
| `search` | DeepSeek Flash `max` | 网页来源、文件位置和可核对的证据 |
| `test` | DeepSeek Flash `max` | 一次性测试脚本、自动化测试结果和失败证据 |
| `implement` | GPT-6.2 Sol `low` | 在任务范围内完成的功能改动 |
| `design` | GPT-6.2 Sol `high` | 方案、取舍、可验证的完成条件 |
| `review` | 固定物理模型 `nexus-codex/gpt-6.3-astra` `high` | 对指定 diff 的问题、证据和优先级 |
| `docs` | Gemini 4 Neon `xhigh` | 根据最终实现写出的用户文档 |

日常主会话拆出独立子任务后，`delegate` 接收每项的任务和预期交付物。结构化任务省略 `role` 时，**DeepSeek Flash `low` 在一次无工具调用的请求里给整批未指定角色的任务分类**，返回匹配任务 ID 的角色枚举。显式角色直接进入校验。拿到非法或缺失角色时先返回错误，由主会话纠正后再派发。混合需求由主会话拆成多个可验收的产物，例如把功能实现和评审分成两步。

运行时从 profile 解析实际模型和思考档位，复用已有 `weak`、`strong` 模型引用及端点配置。分类器负责分派，评测 judge 负责打分。`jev` 以后可以接到同一套任务分类契约上。旧 `delegate` 单任务和字符串数组调用走原有的 `tier` 路径。

固定评审（loop 0250）：默认 profile 的 `reviewer` 与 `review` 均配置物理 `nexus-codex/gpt-6.3-astra` + `high`，简写与结构化两种写法一致。角色配置明确选择物理 provider/model（`resolveModelName` 的 direct 形式）时，该绑定不被隐式执行档峰谷路由（`tierRoutes`）覆盖，并以 shadowed-route 诊断记录被遮蔽的 tier route；命名别名（含带斜杠的别名键）不算物理绑定，仍走普通峰谷路由，未配置的 direct 名称则 fail-closed。执行档手工改档时 direct 固定绑定仍按原 profile 登记集合生效，tier 别名与显式 tier 按生效档位执行。用户显式指定的 model、thinking、tier、route 仍按既有优先级胜出，其中显式静态 tier 使用档位自身的 thinking、不继承固定角色的 thinking，合法的手动 thinking 优先；普通非物理角色的峰谷路由、judge 与旧重放保持不变。固定模型未注册或缺少凭据时，结构化与简写均明确报错（模型不可用），不静默改派弱档。CLI `route explain reviewer|review` 与 TUI `/routes` 列表/解释均准确展示该固定绑定，列表中被遮蔽的同角色 route 标为 shadowed（任一 model+route 角色按实际优先级遮蔽，route-only 角色仍有效）；裸名优先固定角色，`policy:<name>` 限定查询同名策略 route（`myos route explain policy:<name>` 与 `/routes policy:<name>`），裸名仍不改变已有固定角色查询。

具名查询契约（loop 0251）：合法自定义 profile 仅以 `routing.policyPath` 指向含 `work` 付费候选的策略且无角色、无档位路由时，CLI `route explain work` 与全屏 `/routes work` 均解释该候选，`policy:work` 亦成功。CLI 与 TUI 共用具名查询判断：显式 `policy:` 恒查策略，裸名先查固定角色，其余裸名按显式路径、角色路由或档位路由可达；绑定列表为空仅用于无参数列表，不再误报具名未配置。无显式绑定时 CLI 普通裸名保留原退出 3，TUI 既有裸名默认策略查询不收窄；缺文件报策略加载失败、未知 route 报未知 route，均只读不发请求、不建配额账本。

Neon `xhigh` 是文档角色的首选。此前中转实测连续返回 529，启用需先核对当前端点与价格。它不可用时，流程展示文档步骤受阻，或者使用 profile 中明确配置的备选并标出切换原因。已完成的实现和验证结果照常交付。见 [历史端点实测](../ops/model-bakeoff.md)。

## Ultracode 交互与执行

首版建议用 `/ultracode <需求>` 启动一次前台工作流，由 Sol `high` 规划。各步骤使用角色对应的推理档位。用户可以在 TUI 展开计划、看各步骤进度，并用 `Ctrl-C` 中止运行。会话级自动开关可在单次入口的体验得到验证后评审。

```text
/ultracode 给 /export 增加 JSON 格式，并更新使用说明

并行  查现有导出入口和用例（Flash max） · 定义新格式与兼容规则（Sol high）
实现  修改导出入口和序列化（Sol low）
核对  跑测试（Flash max） · 独立评审固定 diff（Sol high）
文档  根据最终接口补示例（Neon xhigh）
```

规划返回目标、所需的改动范围、完成条件，以及每步的 `id`、任务、预期交付物和依赖 ID。运行时检查重复项、未知依赖、环、权限和上限。通过校验的计划作为数据交给 MYOS 生成的执行脚本，脚本用 durable Code Mode 按依赖向 `delegate` 提交就绪任务。编排会话将脚本的工具限制在 `delegate`，并配置 `models: false`。可并行的步骤共用同一并发额度。每步只收到所需的项目约定和前置产物引用。独立评审针对固定 diff，测试结果来自退出码、报告或断言输出。

一期建议沿用每父轮最多 **8 个子会话**，并发设为 **2**。只在已获授权的范围和预算内允许一次针对失败证据的返工，再核对受影响的测试和评审项。失败时保留已完成产物，并标记受影响的后续步骤；最终摘要给出可用改动、通过的检查和待处理项。动态计划按眼下这件事生成，例子里的阶段只是一次实际排法。

## 执行约束

- **工具权限由运行时决定。** 分类器只返回角色。工具白名单取步骤需求和当前任务授权的交集。搜索、设计、评审走只读路径。网页搜索来自可信配置中已注册的工具。实现和文档写入由同一工作区的单写者执行，限定到声明路径。测试用受信项目的受限 runner，生成的一次性脚本走临时执行环境。会写入工作区的测试同样占写入槽。`spec/` 按仓库的人审流程处理。这里约束的是 MYOS 发出的工具调用，受信项目的测试进程仍有本机进程权限。
- **在实际模型请求前查额度。** 规划、分类、执行、工具往返、返工和重试共享一次运行的预算。并行请求在发送前原子预留估算额，结算后释放差额，扣费未知时保留预留并标记。余额不足或请求无法得到可信上界时暂停。模型目录价格、阈值和中转账单分别记录，界面区分估算和已核对的实付。自动工作流启用前需要验证真实出站路径，包括 SDK 内部重试。见 [项目预算](../ops/budget.md)。
- **停止派发并保留现场。** `Ctrl-C` 让队列停止发新步骤，通知活跃子会话及受管理的测试进程收尾。durable 保留计划、结果和已记账用量。重启后先展示上一次的进度，写入步骤自动续跑要等其幂等性有验证证据。
- **进度从实际运行读。** TUI 显示每步的角色、实际模型与思考档、状态、耗时、用量或估算费用。事件挂父 run 和步骤 ID，结果可展开追到子会话与产物。父轮记录自己的用量增量，子轮独立记账，总花费汇总时各计一次。

## 实现范围、回滚与验收

1. **按任务路由。** `src/harness/delegate.ts` 与 profile 解析结构化任务、模型和推理档。`registry.ts` 限定实际工具，`session.ts` 沿用现有子会话生命周期、取消与记账。先走只读角色的端到端路径，再接入受限写入与测试执行。关闭路由配置即可回到现有委派入口。
2. **单次 Ultracode。** TUI 接入命令和阶段进度，harness 接入规划、计划校验与 durable Code Mode。Code Mode 的默认工具注册面向模型调用。实现时先用公开注册 API 验证如何将 MYOS 生成的脚本作为内部嵌套调用提交，子步骤复用 `delegate` 的结构化结果。关闭功能开关即可回到对话入口。

拟以一件同时需要搜索、实现、测试和评审的真实任务验收。用户只触发一次 `/ultracode`，就能拿到不同模型按依赖交付的可用改动与可查验证证据。项目验收按协作约定进行，真实任务评估沿用试用清单。 [协作约定](../WORKING-AGREEMENT.md) · [真实试用清单](../reviews/trial-checklist.md)

用 faux provider 验证一批只分类一次、实际请求确实用了指定档位、可并行步骤重叠且写者互斥。用受控失败验证错误分类、超额、子任务取消、失败后的用量归属和写入幂等性。真机用一个组合任务对照手动切模型的做法，记录首个可用产物时间、总耗时、干预次数和可核对扣款。
