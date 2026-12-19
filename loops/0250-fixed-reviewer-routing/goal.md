# 0250 固定评审物理模型路由

默认 reviewer 与 review 两个角色，简写（legacy 字符串任务）与结构化任务两种写法，
都固定选择 nexus-codex/gpt-6.3-astra high；角色配置明确选择物理 provider/model
时，该绑定不被隐式执行档峰谷路由（tierRoutes）覆盖；Astra 未注册或缺少凭据时
简写不静默改派弱档、结构化保持现有报错。验收引用：本 loop 的 goal/design/notes
与新增/更新的 tests/unit 断言；回滚：恢复 profiles/default.yaml 旧默认并回滚
共用解析逻辑。范围：src/cli.ts、src/harness/{delegate,routing,profile}.ts、
src/tui/{chat,commands,interaction}.ts、profiles/default.yaml、tests/unit、
examples/model-routing、docs/plan 内路由说明、loops。不动 spec、规则、依赖或锁。
