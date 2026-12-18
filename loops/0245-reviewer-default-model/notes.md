# 0245 默认配置下结构化 reviewer 首派缺模型

默认 profile 未配置 `roles`，主模型首次以 `role=reviewer` 委派且未逐项指定 `model` 时，在派发前被拒绝（「角色 reviewer 未配置默认模型，任务也未指定 model」）。

## 修复

- `profiles/default.yaml` 仅新增 `roles.reviewer.model: weak`。显式 `model` 仍优先，自定义 profile 未配置 reviewer 时仍拒绝，普通 `scout` 仍严格拒绝；不改代码回退，不自动升 strong。
- 同步中英文命令指南：说明出厂 profile 只有 reviewer 默认 weak，其他角色仍按原严格路径。
- 新增 `tests/unit/delegate-reviewer-default.test.ts`（3 例）：真实默认 profile 首派路由、显式覆盖与自定义 profile 拒绝、faux 宿主首派 reviewer 无 model 实际跑 weak。未改 `spec/`。

## 验证

- `node --test tests/unit/delegate-reviewer-default.test.ts`：3/3。
- `npm test`：616/616 通过（退出 0）。
- `npm run typecheck`：退出 0。
- `npm run check:comments`：PASS。
