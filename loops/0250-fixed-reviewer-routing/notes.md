# 0250 记录

## 开工核实

- 基线：Pi 路由完成后的默认配置。
- `docs/WORKING-AGREEMENT.md` 已读：loop 五件套、断言先红后绿、typecheck 闸门、
  英文代码注释、不改 spec。
- Loop 编号：仓库最大号 0249，本 loop 取 0250（0247 在它分支已用，未复用）。

## 先红后绿（旧实现红灯）

旧实现上用临时脚本（仓库内临时文件，运行后删除）与隔离 HOME 验证：

- `reviewer` 结构化与简写均选 `openrouter/meta/muse-ember:floor` max（弱档），
  非目标 Astra high。
- `review` 结构化报错「角色 review 未配置默认模型」，简写静默落弱档。
- 隐式 tierRoute 存在时 `reviewer` 被路由覆盖（routingResolve 调用 1 次），
  物理绑定无遮蔽。
- Astra 未注册时结构化报错，但简写静默回退弱档 faux 模型。

以上为预期目标缺陷红灯，非环境错误。修复后同一行为断言转绿。

## 修复

- `profiles/default.yaml`：reviewer/review 改为物理
  `nexus-codex/gpt-6.3-astra` + `high`，其余配置不变。
- 共用解析：`profile.isPhysicalModelName`（provider/model 形式判定，不按角色名）；
  `routing.selectRoutePriority` 新增 `roleModelPhysical`，物理角色模型排在
  隐式 tierRoute 之前，显式 model/tier/route 仍在其上；非物理角色不变。
- `delegate.resolveDelegateRoute` 固定角色失败标记 `fixedRole`；legacy 简写分支
  非显式 tier 时 fail-closed，不回退 tierRoute/resolveTier。结构化保持现有报错。
- 诊断：`routing.fixedRoleBindings/formatFixedRoleExplain`；CLI
  `route explain reviewer|review` 与 TUI `/routes` 列表/单角色解释共用。
- 示例：`examples/model-routing` 新增无免费 Ember 的 `work-peak-valley`
  （闲时候选 + 付费兜底）；文档更新 `docs/plan/delegate-model-routing.md`。

## 验证

- 定向：`delegate-fixed-role` + `delegate-reviewer-default` 8/8 通过。
- 定向回归：`routing-*.test.ts` + `delegate*.test.ts` + `profile/tiers/tui-*`
  441/441 通过。
- `npm run typecheck` 退出 0；`npm run check:comments` PASS；`git diff --check` 退出 0。
- `route explain reviewer|review` 在隔离 HOME 下输出固定物理模型与凭据未检查说明。
- 全量 `npm test` 未在 Worker 运行（任务单：仅主会话做全量和发布）。

## 缺口

- 改题：0。仅记录此阶段的工程验证。
- 残留：固定角色的 tier 标签沿既有粗粒度逻辑（modelName 非 `strong` 时标 weak），
  实际模型以 provider/model 字段为准；如需标签跟随物理档位需另开 loop。
- 耗时：约 1 小时；成本：离线 faux/合成凭据，零真实模型调用。

## 首轮返工（只读评审 BLOCK 修复）

评审原文（P0×1、P1×2、P2×2）已逐项落实。

### 先红后绿（返工红灯）

在原实现上先补行为回归并在隔离环境运行 `delegate-fixed-role` +
`delegate-reviewer-default`：12 个中 4 个按预期失败——① 物理判定新签名
未接入（带斜杠命名别名仍会被认作物理）、② 显式静态 weak 结构化得到
`high` 而非档位 `max`、③ 示例仍含 `ember-free` 免费 offer、⑤ 固定角色
解释缺少同名 route 查询优先级说明。④ 的恢复断言（modelName/计划
ref.modelName/tier 标签/显式 strong）当时已通过，属保留覆盖。

### 修复

- ① `profile.isPhysicalModelName(profile, name)` 改用
  `resolveModelName(...).kind === 'direct'`：普通别名、带斜杠命名别名
  不再被遮蔽，普通峰谷路由不变；未配置 direct 仍为物理，由
  `resolveConfiguredModel` fail-closed（`fixedRole` 标记），诊断
  `fixedRoleBindings/formatFixedRoleExplain` 与执行一致。
- ② 显式静态 tier 使用档位 thinking（weak `max` / strong `low`），
  两角色两种写法一致；合法手动 thinking 优先；tierRoute/显式
  model/route 优先级不变。
- ③ 同步两个付费路由示例文件：
  移除 `ember-free` 及 `code` 引用与 README 免费推荐，整个文件可解析且
  无 `:free`/零价 offer，README 不再声称可只抄单条 route；测试保留
  合成免费情形（`routing-*` 未动）。
- ④ 恢复 `resolved.modelName`、`planned.plans[0].ref.modelName`、计划
  tier 标签（物理绑定标 `weak`，以 provider/model 为准）与显式 strong
  独立断言，保留新增 provider/model/thinking 覆盖。
- ⑤ 新增 `routing.routeBindingLabels`：被固定物理模型遮蔽的同角色 route
  标为 `shadowed` 才进 `/routes` 列表；`formatFixedRoleExplain` 说明
  角色名与同名 policy route 的查询优先级；CLI 共用该标签函数。

核对无回归：普通峰谷、judge、默认两写法 Astra high、缺配置/凭据明确
失败、旧重放均由既有测试覆盖，未改 spec、依赖、锁或验收规则。

### 验证（返工）

- 定向：`delegate-fixed-role` + `delegate-reviewer-default` 12/12 通过。
- 定向回归：`routing-*.test.ts` + `delegate*.test.ts` + `profile/tiers/tui-*`
  445/445 通过。
- `npm run typecheck` 退出 0；`npm run check:comments` PASS；
  `git diff --check` 退出 0；隔离 HOME 下 `route explain reviewer` 输出
  固定物理模型、查询优先级与凭据未检查说明。
- 全量 `npm test` 未在 Worker 运行（任务单：仅主会话做全量和发布）。

### 缺口（返工）

- 改题：0。设计变更 1 次（物理判定由「含斜杠」改为 `resolveModelName`
  direct 语义，见 design.md；属换路线，不放宽验收）。
- 残留：同首轮 tier 标签说明；固定角色未配置 direct 时不进
  `fixedRoleBindings` 列表（无可展示的 provider/model），执行侧仍
  fail-closed 并标记 `fixedRole`。
- 成本：离线 faux/合成凭据，零真实模型调用；未联网、未 push/PR。

## 第二轮返工（只读评审 BLOCK 修复）

评审原文（P1×2、P2×2）已逐项落实。
范围仅改 `src/cli.ts`、`src/harness/delegate.ts`、`src/harness/routing.ts`、
`src/tui/commands.ts`、`src/tui/interaction.ts`、`tests/unit`、
`docs/plan/delegate-model-routing.md` 与本记录；未改 spec、锁、依赖或
验收标准，未弱化断言；英文代码注释。

### 先红后绿（返工红灯）

在原实现上先补行为回归并在隔离环境运行 `delegate-fixed-role`：
11 个中 3 个按预期失败——① 生产运行时改档后预检返回
`未配置的模型：faux/astra-model（角色 reviewer）`，② 普通别名
`model:'weak'+route` 仍列为有效绑定而非 shadowed，③ 共享 explain
查询解析函数不存在，同名策略 route 无可达查询入口。以上为产品断言
红灯，非环境失败；修复后同一断言转绿。

### 修复

- P1 direct 改档：`resolveDelegateRoute` 新增可选 `originalProfile`，
  direct 名称按原 profile 登记集合解析，tier/命名别名按生效 profile
  执行；`createProductionDelegateRuntime` 的执行 `resolveRoute` 与
  预检 `validateRequest` 均传入原 profile。手工改档后固定角色仍选
  原物理模型且不走峰谷，普通/斜杠别名仍走峰谷，显式 model/显式 tier
  按既定优先级与生效档位胜出。
- P1 同名 route：`routing` 新增共享 `parseExplainQuery` /
  `resolveExplainQuery`，CLI `route explain` 与 TUI `/routes` 同一规则：
  裸名优先固定角色，`policy:<name>` 限定策略 route；修正固定角色
  说明、CLI/TUI 帮助与 `docs/plan/delegate-model-routing.md`。
- P2 遮蔽标注：`routeBindingLabels` 复用 `selectRoutePriority`，任一
  model+route 角色均标 shadowed，route-only 角色保留有效对照；
  纠正错误测试。
- P2 清理：删除 `void mkdtempSync` 无用行；临时目录现仅由同名测试
  合法使用。

核对无回归：手工覆盖、峰谷、斜杠别名、不可用 fail-closed、judge、
默认两写法 Astra high、旧重放仍由既有测试覆盖。

### 验证（返工）

- 定向：`delegate-fixed-role` + `delegate-reviewer-default` 14/14 通过。
- 定向回归：`routing-*.test.ts` + `delegate*.test.ts` + `profile/tiers/tui-*`
  447/447 通过。
- `npm run typecheck` 退出 0；`npm run check:comments` PASS；
  `git diff --check` 退出 0。
- 真实同名配置隔离验证：CLI `route explain reviewer` 返回固定物理模型，
  `route explain policy:reviewer` 返回策略 `paid-offer`，TUI
  `/routes reviewer` 与 `/routes policy:reviewer` 实际结果一致且
  账本未创建（只读）。全量 `npm test` 未在 Worker 运行（仅主会话）。

### 缺口（返工）

- 改题：0。
- 残留：同首轮 tier 标签说明；未配置 direct 不进固定列表但执行侧
  fail-closed。
- 成本：离线 faux/合成凭据，零真实模型调用；未联网、未 push/PR。

## 第三轮返工（只读评审 BLOCK 修复）

评审原文（P1×1、P2×1）已逐项落实。
范围仅改 `src/cli.ts`、`tests/unit/delegate-fixed-role.test.ts` 与本记录；
`src/harness/routing.ts` 无需改动（`parseExplainQuery` 已存在并被复用）；
未改 spec、锁、依赖或验收标准，未弱化断言；英文代码注释。

### 先红后绿（返工红灯）

在原实现上用隔离环境真实 CLI 子进程复现：私有临时目录隔离
HOME/XDG/MYOS/Pi，`XDG_CONFIG_HOME` 默认位置
`model-router/policy.yaml` 放合法策略（`reviewer` route 选与 judge
不同族的付费 Ember），默认 profile 无 `roles.*.route`、
`tierRoutes` 或 `routing.policyPath`。结果：`route explain reviewer`
退出 0 返回固定 Astra high，`route explain policy:reviewer`
退出 3 返回「未配置路由绑定」未读默认策略，`route explain ghost`
退出 3（旧行为），`route explain policy:ghost` 退出 3。TUI PTY
对照显示 `/routes policy:reviewer` 已能进入同一策略解释，证实
CLI/TUI 不一致。以上为预期行为红灯，非环境失败；修复后同一入口转绿。

### 修复

- P1 默认位置同名查询：CLI `route explain` 与 TUI `/routes` 均用
  `parseExplainQuery(name).kind === 'policy-route'` 判定显式
  `policy:<name>`。显式查询绕过旧 `hasBinding`/空绑定提前返回，
  进入既有只读 `explainRoutingRoute`（默认路径由
  `defaultPolicyPath()` 取 `XDG_CONFIG_HOME`，不打开账本、不读凭据）；
  裸 `reviewer` 仍先解释固定角色；无绑定普通裸名保留旧行为
  （CLI 退出 3、TUI 返回未配置文案）。显式路径、缺文件与未知
  route 均由同一解释路径失败（缺文件「路由策略加载失败」、
  未知 route，CLI 退出 1），不创建账本。
- P2 临时目录清理：同名测试与其新增 CLI 子进程测试均
  `t.after(() => rmSync(dir, { recursive: true, force: true }))`，
  覆盖断言失败路径；复跑前后 `fixed-role-same-name-*` 目录数不变、
  无 `fixed-role-cli-*` 残留。

核对无回归：普通峰谷、judge、默认两写法 Astra high、缺配置/凭据
fail-closed、旧重放仍由既有测试覆盖。

### 验证（返工）

- 定向：`delegate-fixed-role` + `delegate-reviewer-default` 15/15 通过
  （新增 CLI 默认位置/显式路径/缺文件/未知 route/账本未创建同名回归）。
- 定向回归：`routing-*.test.ts` + `delegate*.test.ts` + `profile/tiers/tui-*`
  448/448 通过。
- `npm run typecheck` 退出 0；`npm run check:comments` PASS；
  `git diff --check` 退出 0。
- 真实入口隔离验证：CLI `route explain reviewer` 返回固定物理模型，
  `route explain policy:reviewer` 返回策略 `paid-offer`，
  `policy:ghost` 退出 1 未知 route，`ghost` 退出 3 未配置，
  缺文件显式查询退出 1 且账本未创建；TUI PTY `/routes reviewer`
  与 `/routes policy:reviewer` 实际结果一致且账本未创建（只读）。
  全量 `npm test` 未在 Worker 运行（仅主会话）。

### 缺口（返工）

- 改题：0。
- 残留：同首轮 tier 标签说明；未配置 direct 不进固定列表但执行侧
  fail-closed。
- 成本：离线合成凭据，零真实模型调用；未联网、未 push/PR。
