# 0251 路由具名查询契约

合法自定义 profile 仅以 `routing.policyPath` 指向含 `work` 付费候选的策略，
且无 `roles`、无 `tierRoutes` 时，CLI `route explain work` 与全屏
`/routes work` 均应解释该候选，`policy:work` 亦应成功。验收引用：本 loop 的
goal/design/notes 与新增 `tests/unit` 具名查询回归；回滚：回滚共享具名查询
与 CLI/TUI 接线。范围：`src/cli.ts`、`src/harness/routing.ts`、
`tests/unit` 具名查询相关回归、`docs/plan/delegate-model-routing.md`、本 loop 与
`loops/index.md`。不动模型派发、spec、依赖、锁、工作约定、其他工作区或日用配置。
