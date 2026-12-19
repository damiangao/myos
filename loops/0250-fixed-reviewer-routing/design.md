# 0250 设计

## 1. 碰哪些模块

- `profiles/default.yaml`：roles.reviewer 与 roles.review 均改为物理
  `nexus-codex/gpt-6.3-astra` + `thinking: high`；其余 tiers/judge/models 不变。
- `src/harness/profile.ts`：新增共用判定 `isPhysicalModelName(profile, name)`，
  以 `resolveModelName(...).kind === 'direct'` 定义物理绑定（命名别名先于
  direct 匹配，带斜杠的别名不算物理；未配置的 direct 仍算物理，由严格
  配置解析负责 fail-closed），不按角色名分支。
- `src/harness/routing.ts`：`selectRoutePriority` 新增可选 `roleModelPhysical`；
  物理角色模型在显式 model、显式 tier、per-task route 之后、tierRoute 之前胜出，
  并把 tierRoute（及 role route）记为 shadowed。新增 `fixedRoleBindings` 与
  固定角色解释格式化，供 CLI/TUI 共用。
- `src/harness/delegate.ts`：`resolveDelegateRoute` 计算物理判定并传入优先级；
  固定角色解析失败时标记 `fixedRole`；`planDelegateRequests` 的 legacy 简写分支
  在非显式 tier 时对固定角色失败 fail-closed，不回退 tierRoute/resolveTier。
  显式静态 tier 使用档位自身的 thinking，不继承固定角色的 thinking；合法的
  手动 thinking 仍优先。
- `src/cli.ts`：`route explain` 与 TUI `/routes` 先处理固定角色解释，再走既有
  route 解释；`/routes` 列表包含固定角色绑定，并把被固定模型遮蔽的同角色
  route 标为 shadowed；解释文案说明角色名与同名 policy route 的查询优先级。
- `src/tui/{chat,commands,interaction}.ts`：文案准确说明 `/routes` 含固定角色。
- `examples/model-routing`：新增无免费 Ember 的峰谷示例 route（闲时候选 +
  付费兜底），README 说明可移植用法；首轮返工完整移除已下线的免费 Ember
  offer 及引用，整个示例可独立解析，测试保留合成免费情形。
- `docs/plan/delegate-model-routing.md`：评审行改为固定 Astra high 并说明
  遮蔽/显式覆盖/不可用语义。
- `tests/unit`：更新旧 reviewer 默认预期，补充两角色两写法、弱档遮蔽、
  不可用、显式覆盖、诊断与普通任务回归。

## 2. 动哪些接口

- `RoutePriorityInput.roleModelPhysical?: boolean`（可选，旧调用方不变）。
- `DelegateRouteResolution` 失败分支新增 `fixedRole?: boolean`。
- `fixedRoleBindings(profile)` / `formatFixedRoleExplain(...)` 纯函数。
- `routeBindingLabels(profile)`：供 `/routes` 列表共用的绑定标签格式化。
- 不改 delegate 工具参数、profile 字段名、策略 YAML 格式。

## 3. 为什么这么切

- 物理判定放在 profile 共用判定里，所有角色一致，不硬编码 reviewer/review。
- 优先级只调整隐式 tierRoute 与物理角色模型相对次序；显式 model/tier/route/
  thinking 的既有优先级、judge、普通非物理角色、旧重放指纹均不变。
- 简写 fail-closed 放在 plan 共用分支，与结构化同走 `resolveDelegateRoute`，
  不另建角色特例。

## 4. 怎么回滚

恢复 default.yaml 旧 roles 并回滚上述共用解析/诊断改动；无迁移、无状态格式变化。
