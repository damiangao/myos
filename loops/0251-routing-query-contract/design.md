# 0251 设计

## 1. 碰哪些模块

- `src/harness/routing.ts`：抽出共享具名查询判断。新增显式具名绑定识别
  （`routing.policyPath`、任一 `roles.*.route`、任一 `tierRoutes` 值），以及
  按入口区分的具名解释目标解析：显式 `policy:<name>` 恒查策略；裸名先查固定
  角色；其余裸名按显式具名绑定查策略。命名绑定列表（`routeBindingLabels`）
  的空判断仅用于无参数列表，不再拦截具名查询。
- `src/cli.ts`：CLI `route explain` 与全屏 `/routes` 回调均改用上述共享解析；
  CLI 无显式绑定普通裸名保留原退出 3 与未配置文案，TUI 无参数列表保留原
  未配置文案。策略加载失败与未知 route 继续由既有只读解释路径区分。
- `tests/unit`：新增具名查询回归，覆盖仅 `policyPath` 的自定义 profile 下
  CLI/全屏对照、显式 `policy:`、同名固定角色优先、缺文件与未知 route 区分、
  无绑定裸名旧行为与只读不建账本；保留全部既有断言。
- `docs/plan/delegate-model-routing.md`：补仅 `policyPath` 具名查询的说明，
  与实现一致。
- 本 loop 与 `loops/index.md`：记录目标、设计、红绿与缺口。

## 2. 动哪些接口

- 新增 `hasNamedPolicyBinding(profile)` 与
  `resolveNamedExplain(profile, query, { entry })` 纯函数；旧
  `parseExplainQuery` / `resolveExplainQuery` / `formatFixedRoleExplain` /
  `routeBindingLabels` 签名保持不变，既有调用与断言不受影响。
- `resolveNamedExplain` 返回 `fixed-role` / `policy-route` / `unconfigured`
  三种目标并携带具名；入参 `entry` 显式表达旧入口差别：`cli` 在无显式绑定
  时对普通裸名返回 `unconfigured`，`tui` 在绑定列表非空时仍可达默认策略
  （不收窄既有 TUI 裸名默认策略查询）。
- 不改 `explainRoutingRoute` 只读语义、策略 YAML 格式、profile 字段名、
  delegate 派发或 `selectRoutePriority` 优先级。

## 3. 为什么这么切

- 根因是把绑定列表是否为空与具名策略能否查询混用：CLI 用
  `roles.*.route / tierRoutes / policyPath` 判断可查，TUI 用
  `routeBindingLabels` 结果是否为空判断可查，前者含 `policyPath`，后者
  不含，导致仅 `policyPath` 时 CLI 正常、TUI 误报未配置。统一到显式具名
  绑定识别，两入口共用同一可查集合。
- 列表为空只能说明无角色/档位/固定绑定可列，不能说明无具名策略可查；
  具名查询必须独立于列表判断。`--at`、默认 XDG 路径、
  同名角色与策略、只读不发请求不建账本均由既有解释路径保持。
- 旧入口差别不暗通：CLI 普通裸名无显式绑定退出 3 与 TUI 既有裸名默认策略
  查询的广度不同，以 `entry` 显式保留，避免用统一条件无意收窄或放宽。

## 4. 怎么回滚

回滚共享解析与两处 CLI/TUI 接线、新增断言与文档补段；无迁移、无状态格式
变化，无账本或凭据副作用。
