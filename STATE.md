# STATE

> 上限 300 行（spec/state.md）。超了必须压缩或删掉久远历史——上限就是压缩触发器。

## 目标（人写）

第一代：把「探索 → 固化 → 演进」这条链跑通。

**下一个里程碑：M2 —— TUI 探索与日常任务体验超过 pi**（`docs/plan/m2-experience.md`）。
判据是 3 个真实任务上「人工干预次数」和「卡点」不输 pi。**没过 M2 不做 recipe。**
试用材料：`docs/reviews/trial-kit.md`（能力清单 / 该交给它什么 / pi 对照 / 评分表）。

## 与参考实现的差距（人写）

见 `docs/reviews/pi-parity.md`。致命项已补齐：搜索三件套、会话内 /new /resume、/model /thinking、项目信任、诚实的安全策略。
**当前闸门：用户试用验收（`docs/reviews/trial-checklist.md`），过了才进 recipe。**

## 进行中（人写）

- [x] 基础能力：工具 / 多轮 / 权限 / 流式 / 中断 / 会话隔离 / skills / 记忆召回
- [x] 测量链：rubric → judge（α 0.89）→ 配对比较（三值判定）
- [ ] 用户试用验收（清单 12 条 + 主观题）
- [x] M2 内的 subagent：`delegate` 工具（单任务 / `tasks` 并行、weak 默认、上限 8、子会话独立记账）
- [ ] 固化：从 ≥3 条轨迹归纳主路径（process discovery）
- [x] 观测：OTLP 导出已连通（`myos otel check`，面板实测可见）
- [ ] MCP（用量最低，计划接现成）

## 用法（人写）

```bash
cd <项目>          # 和 pi 一样：cwd 就是 workspace
myos               # TUI；myos --plain 无界面
```

## 会话内命令（人写）

`/init` 写 AGENTS.md · `/model [名字]` 换模型 · `/thinking [档位]` 按模型校验档位 · `/new` `/resume <n>` · `/reload` · `/trust` · `/note` · `/exit`

## 已知坑（人写）

- pi-durable 的 `extensions`/`tools` 要传**对象**不是名字，传名字报 `non-JSON undefined`
- assistant 内容在 `entry.model[0]`，不在 `entry.content`；`settled.answer` 是草稿 id
- 内置 provider 的 key 必须走 `createModels({credentials})`，否则 usage 恒 0 且 status failed
- 并发不能共享同一个 sqlite（每个 run 独立 home）
- Node 类型剥离不支持构造函数参数属性
- `--version` 静态 import harness 会让启动从 20ms 涨到 260ms（必须懒加载）
- npm link 装的是软链：入口检测必须比 realpath，否则静默不执行（`myos --version` 无输出）
- `node --test <目录>` 不认目录（踩过 3 次）——一律用 glob `tests/unit/*.test.ts`
- `ToolExecutionResult.output` 要 content 数组，不是字符串；用 `api.output()`

## 最近运行（机器生成，勿手改）

<!-- myos:auto:start -->
最近 1 次运行：
- 2026-12-09 05:56:15  ok        r-21113010  一句话：MYOS 现在能干什么
<!-- myos:auto:end -->
