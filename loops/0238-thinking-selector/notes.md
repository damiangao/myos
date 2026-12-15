# H38 `/thinking` 与 DeepSeek Flash 默认档位

## 修复记录

`/thinking` 曾误显示模型列表，也会把无效档位报告为设置成功。`fe3cabd` 将查询和设置接到会话状态，并按当前模型校验。`2c49d42` 将默认 profile 的 DeepSeek Flash 设为 `max`，接入交互式启动和 `myos chat`。新开的 `/new` 继承当前会话的模型和档位。`/resume` 恢复目标会话自己的设置，`/reload` 保留当前设置。

## 复核 `fe3cabd` 和 `2c49d42`

`npm test` 通过 124 项，`npm run spec:verify` 通过 4 项。本地截获了生产适配器序列化的 HTTP 请求，响应由测试夹具返回。DeepSeek Flash 在 `myos --plain` 的 `max` 和 `high` 档分别发送对应的 `reasoning_effort`，`off` 发送 `thinking.type: "disabled"`。`myos chat` 首次请求也发送 `reasoning_effort: "max"`。伪终端验证了精简后的 `/init` 提示、空闲时调整档位以及 `/exit` 退出。

### 待修

1. ~~**P1 · `/reload` 期间提交的输入会消失。**~~ 已修（2026-12-09）：忙时不吞输入，把内容放回编辑器并提示；`scripts/tui-smoke.sh` 加了 pty 断言。原描述： 把扩展加载延迟约 700 ms，在伪终端执行 `/reload`，期间输入 `/thinking off` 并按回车。编辑器清空了输入，重载后档位仍是 `max`。重发同一命令成功。应在编辑器提交前拦截忙时的回车，让用户保留输入并在操作结束后发送。 [TUI 提交处理](../../src/tui/chat.ts#L79)
2. **P2 · MYOS 错用通用档位描述 Sol 和 Opus。** 分别切到这两个模型后，`/thinking` 只列 `off / minimal / low / medium / high`，且拒绝 `max`。本机 pi-ai 目录中同 ID 模型都列出 `xhigh`、`max`。本次捕获中，Sol 使用旧 `codex` 地址和 Chat Completions，Opus 的 `high` 使用固定预算式 thinking。应按 MYOS 实际使用的中转和协议核对模型元数据，再验证请求体。 [中转模型装配](../../src/harness/models.ts#L42) · [默认模型配置](../../profiles/default.yaml#L16)
3. **P2 · recipe 忽略 profile 的默认档位。** 同一默认 profile 下，用 `myos run` 执行一个 `agent.session@1` 的 weak 节点，捕获到 DeepSeek 的 `thinking.type: "disabled"`。这个调用点遗漏了 `ref.thinking`。评测脚本也有同样的差异，应先明确评测是否固定档位，再决定其配置来源。 [Recipe 节点](../../src/runtime/agent-impl.ts#L29) · [评测入口](../../scripts/validate.ts#L39)

## 资源复盘

- 早期已有 CLI 复现，后续仍反复读依赖和更改接口，还做了后来撤回的重试展示。下次先写一句可观察的完成条件，再用一个最小复现定位命令处理和下一次请求。独立问题单独记下来，当前修复通过后再安排。
- 一次探针拿测试 key 去调用在线端点，失败只能说明探针配置有问题。另一次 faux 夹具忽略了自填的 `thinkingLevelMap`，把预期的 `max` 夹成了 `high`。再试在线前应先检查夹具、测试路径和请求体。用本地捕获验证参数；只有服务端行为仍影响结论时，再做一次有明确判据的最小在线验证。
- 上次把 faux provider 观察到的 `reasoning` 写成了「真实请求」。faux 证明参数到达 provider 接口，本地 HTTP 捕获证明序列化结果，真实回答和 `run.started` 证明在线请求能完成且会话记录了配置。本轮新增证据止于本地 HTTP 请求体，线上档位如何执行仍待实测。
- Gemini 对比是单独提出的选型任务，应单独判断收益和核算开销。CLI 修复拿到最小回归和全量回归结果后即可收尾。同一问题的已验证结果直接复用。

## 支出与控制建议

浩然报告这次 Sol 支出约 30 美元。DeepSeek 可能只需美分是用户的估计。手上没有同一任务、同一验收条件的对照，也没有逐次账单，暂时无法估计 `max`、重复上下文和多余回合各花了多少。

- 下一次用 DeepSeek Flash `max` 处理这类小修。写明验证条件，条件通过即收尾。两次有明确假设的尝试仍卡在同一点，再考虑请 Sol 用 `medium` 做一次针对性诊断，带上最小复现和已有证据。
- Sol 启用前确定调用次数或金额上限。一条建议是单次升级只给一次模型调用，额外调用另行授权。已经有的月预算照旧，单次实验预估超过 ¥20 先报告。
- MYOS 同样会在一个用户回合里多次调用模型。`docs/ops/budget.md` 已列出预算，当前仍缺请求执行前的强制拦截。后续可按单任务累计用量，把工具后的模型调用和自动重试一并计入。发下一次请求前，按已用额度和本次预计成本判断是否暂停。中转金额不可用时，界面标注估算，同时限制请求次数和单次输出。若中转支持独立密钥限额，可作为账单侧的兜底。此项记为产品缺口。
