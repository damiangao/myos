# L03 设计

## 碰哪些模块
`src/runtime/{impls,resolve,run}.ts`、CLI 增加 `run` / `show`、`examples/*.recipe.yaml`。

## 关键决定
1. **fake impl 先跑通**：L03 只证明调度正确，不证明模型能力（也符合 mocks.md：unit 层的 mock 不构成能力证据）。
2. **单输出 impl 返回 `{ out }`**，多输出返回同名键。约定写在 run.ts 里，避免每个 impl 都要知道自己的 state 字段名。
3. **`when` 只支持 `ref` / `ref == lit` / `ref != lit`**，不做表达式语言（recipe-format.md §4：一旦图灵完备就退化成代码）。
4. **usage 显式标 `usage_estimated: true`**：现在没有真实 usage，不能静默填 0（deps.md 的同类原则）。
5. 每个节点前后各一条事件；`node.skipped` 时把 outputs 从 state 删除，而不是留 undefined。

## 怎么回滚
纯新增 + CLI 分支，git revert。
