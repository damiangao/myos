# H01 设计

## 碰哪些模块
新增 `src/harness/{registry,run}.ts`，`tests/unit/harness.test.ts`。

## 关键决定
1. **底座用 pi-durable，不重写 loop。** 我们拥有的是 registry（系统提示分节 + 工具集 + 权限 hook）与 agent 配置。
2. **一个 recipe 运行 = 一个 conversation**（durable 的隔离与 usage 单位）。
3. **事件桥在 run.ts 里**：durable 的 entry/task 细节不外泄，外面只看到 run/node 事件。
4. **单测用 faux provider**：不发网络、不烧 token，形状取自真实 API。真实模型的行为属于 integration（`mocks.md` §3）。
5. 每次运行都用 sqlite storage + `harness.resume()`，崩溃可续（`spec/harness.md` §2）。

## 已知不确定
- per-node 模型档位（`pi.agent` 是 conversation 级）尚未验证。
- `thinkingLevel` 与 `tools` 的传参形状：`extensions`/`tools` 都要传**对象**，传名字会抛 `non-JSON undefined`（1.8.0 行为）。

## 怎么回滚
删 harness/ 与测试，不影响 host 的 pi-cli 对照组。
