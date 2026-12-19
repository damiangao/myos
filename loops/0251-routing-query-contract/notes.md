# 0251 记录

## 开工核实

- 工作区：当前目录即本仓库；分支 开发分支，HEAD `固定评审第三次修订版`，干净。
- `docs/WORKING-AGREEMENT.md` 已读：loop 五件套、断言先红后绿、typecheck 闸门、英文代码注释、不改 spec。
- Loop 编号：仓库最大号 0250，本 loop 取 0251；同时仅本 loop 为 in-progress，既有 0249/0250 状态保持 green 不改写。
- 承接 0250：上轮三次返工的失败与更正完整保留于 `loops/0250-fixed-reviewer-routing/notes.md`（首轮物理判定与示例、次轮直接改档与同名查询、三轮默认位置显式查询与临时目录清理），本 loop 不重写、不删除其记录，仅在此承接其后未闭合的诊断问题：绑定列表空判断与具名策略可查混用导致仅 `policyPath` 时 TUI 误报。

## 范围与约束

- 只改 `src/cli.ts`、`src/harness/routing.ts`、`tests/unit` 具名查询相关回归、`docs/plan/delegate-model-routing.md`、本 loop 与 `loops/index.md`；不改模型派发、spec、依赖、锁、工作约定、其他工作区、日用配置。
- 英文代码注释；私有临时目录隔离 HOME/XDG/MYOS/Pi，最小白名单环境、合成凭据、`PI_OFFLINE=1`、离线执行、禁遥测；不递归委派、不联网、不用真实凭据与真实推理。
- 仅预期行为红灯可继续，其他失败、范围或授权变化停报主会话。

## 红灯（旧实现行为红灯）

在基点 HEAD `固定评审第三次修订版` 上用隔离环境复现。私有临时目录隔离 HOME/XDG/MYOS/Pi，最小白名单环境、合成凭据、`PI_OFFLINE=1`、`MYOS_OTEL_ENABLED=0`：
合法自定义 profile 只设 `routing.policyPath`（含 `work` 付费候选）与账本路径，无 `roles`、无 `tierRoutes`；默认档位与 judge 沿默认 profile（仅用于合法加载）。

- 隔离 CLI：`route explain work` 与 `route explain policy:work` 均退出 0，选中 `paid-offer (openrouter/meta/muse-ember:floor)`，账本未创建。CLI 正常。
- 全屏 PTY（隔离 HOME/XDG/MYOS/Pi，同一 profile/策略，经信任提示后输入）：`/routes work` 显示 `未配置 route 绑定（profile.roles.*.route / roles.*.model 固定物理模型 / routing.tierRoutes 均为空）`，误报；`/routes policy:work` 显示同一 `paid-offer` 解释；无参数 `/routes` 同为未配置文案（列表判断）。PTY 已成功启动且显式查询可达，证实非环境错误。
- 逻辑对照：同一 profile 上 CLI `hasBinding`（含 `policyPath`）为真、TUI `routeBindingLabels` 为空，裸名 `work` 在 TUI 因 `bindings` 为空且非显式 `policy:` 被提前返回，`policy:work` 绕过空绑定守卫进入只读解释。根因是把绑定列表是否为空与具名策略能否查询混用。

以上为预期目标缺陷红灯，非环境失败；修复后同一入口应转绿。


## 修复

- 共享具名查询：`src/harness/routing.ts` 新增 `hasNamedPolicyBinding`（显式路径、角色路由、档位路由）与 `resolveNamedExplain`（显式 `policy:` 恒查策略、裸名先固定角色、列表判断仅无参数）；`entry` 显式保留 CLI 无绑定普通裸名 `unconfigured` 与 TUI 列表非空默认策略查询的旧差别，不收窄既有可达范围。旧查询解析签名不变。
- CLI `route explain` 改用共享解析后仍走既有只读解释，`--at`、默认 XDG 路径、缺文件加载失败与未知 route 区分、未配置退出 3 均保留。
- 全屏入口抽为 `src/cli.ts` 导出的 `handleRoutesCommand`（全屏回调同入口），无参数仍按绑定列表显示，未配置无参数文案不变；具名查询不再被空列表拦截。仅 `policyPath` 时 `/routes work` 与 `policy:work` 均解释付费候选。
- 文档：在 `docs/plan/delegate-model-routing.md` 补具名查询契约一段，与实现一致。

## 验证

- 同一隔离 PTY 复验：`/routes work` 与 `/routes policy:work` 均显示 `paid-offer (openrouter/meta/muse-ember:floor)`，无参数仍为未配置文案，账本未创建；CLI `work`/`policy:work` 仍退出 0。
- 新增断言（`tests/unit/delegate-fixed-role.test.ts`，4 个）：显式绑定识别、共享解析双入口与旧差别、实际 TUI 入口、CLI 子进程与 TUI 对照（含 `--at`、未知 route、缺文件、只读不建账本）。
- 定向：`delegate-fixed-role` 16/16 通过（旧 12/12 保留）。
- 相关回归：`routing-*.test.ts` + `delegate*.test.ts` + `profile/tiers/tui-*` 452/452 通过；隔离 HOME 复验 `delegate-fixed-role` 16/16 通过。
- `npm run typecheck` 退出 0；`npm run check:comments` PASS（英文注释）；`git diff --check` 退出 0。
- 全量 `npm test` 未在 Worker 运行（任务单：仅主会话做全量和发布）。

## 缺口

- 改题：0。工程结果不等于用户放行，待主会话独立验收、核对实际模型、全量与公开 PR；本次禁 push/合并。
- 残留：无参数列表仍按角色/档位/固定绑定显示，未配置文案保留；仅 `policyPath` 无绑定时无参数不列策略内容，具名查询不受影响。如需在无参数列表揭示显式策略路径，需另开 loop。
- 耗时：约 1 小时；成本：离线 faux/合成凭据，零真实模型调用；未联网、未 push/PR。
