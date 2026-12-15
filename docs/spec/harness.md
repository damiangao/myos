# Harness 策略层（L2）v0.1

> 决定记录（2026-12-08）：**L2 自研**，用 `pi-durable` 作底座，不自研 loop；`pi CLI` 降为对照组。
> 理由一句话：**你改不了的东西，不能被 RSI。** 宿主管家的 harness，能调的只有几个 flag。

---

## 1. 分层与归属

```
L0 模型调用      @earendil-works/pi-ai            不自研
L1 持久化底座    @earendil-works/pi-durable       不自研
                  storage(sqlite/jsonl) · Task/phase/checkpoint
                  · Submission · Entry · Document · Timer/Signal
L2 harness 策略  MYOS 自研                       ★ RSI 的对象
                  系统提示 · 工具集 · 上下文组装与压缩
                  · 权限 · 重试语义 · 子 agent · 模型档位
L3 控制面        MYOS 自研                       recipe · 测量 · 归因 · 代
```

**不重写 loop。** durable 已经实现了「提交 → 生成 → 工具 → 生成 …」的循环，并且在每一步落 checkpoint。重写它就等于把已经解决的事再做一遍。

我们拥有的是 **extension + agent 配置 + 事件桥**：

| 我们能改的 | 在 durable 里对应什么 | 为什么它属于 RSI 对象 |
|---|---|---|
| 系统提示 | `defineExtension({sections})` | 占固定 token 开销的大头 |
| 工具集 | `defineExtension({tools})` / `createCodingTools` | 工具 schema 也进每次请求 |
| 权限 | `hook(ToolTask, {beforeTool})` | 拦截比拒绝更早、更可记 |
| 上下文压缩 | compaction 相关 hooks | 直接决定长任务的成本曲线 |
| 模型档位 | `pi.agent` 文档（per conversation） | 强弱模型分配就是改这个 |
| 重试/中止语义 | 内置任务参数 | 影响"失败一次"的真实代价 |

---

## 2. 接缝（MYOS ↔ durable）

```ts
// 一次运行
const harness = await Harness.open(await openNodeSqliteStorage(myosHome + '/harness.sqlite'),
                                   { models, registry }, ctx);
harness.resume();                                  // 续跑上次没跑完的

const conv = await harness.root(ctx, { agent: { model, thinking, extensions, tools, instructions, cwd } });
const sub  = await conv.submit({ type: 'input', content: recipeInput }, ctx);
const settled = await sub.wait(ctx);
```

三条硬约束：

1. **一个 recipe 运行 = 一个 conversation**。conversation 是 durable 的隔离单位，跨 conversation 复用会污染 `pi.usage` 与上下文。
2. **MYOS 事件流仍然是唯一真相。** durable 的 sqlite 是它的账本，我们的事件是给测量用的读模型。
   → 需要**事件桥**：把 entry 提交、task phase、usage 变化映射成 `event-model.md` 的事件。
3. **durable 标注 Experimental。** 所以：所有 durable 类型只出现在 `src/harness/` 内，不泄漏到 core/store/eval；换实现只改这一层。

---

## 3. 成本控制点（这是自研 harness 的主要收益）

我们实测过：回答「收到」两个字，input 12270 token，其中 4992 是缓存读。**固定开销远大于内容开销。** 所以自研 harness 首先要拿回的就是这三处的控制权：

| 控制点 | 现在的默认（pi CLI） | 我们要能做到 |
|---|---|---|
| 系统提示 | 一整套 coding assistant 提示 | 按 recipe 装配，缺什么不加什么 |
| 工具 schema | 全量工具进每次请求 | 按 `grant.run` 只挂必需工具 |
| 压缩策略 | 固定阈值 | 按任务长度与档位动态 |

`section()` 的一个细节正好帮上忙：**系统提示分节渲染，只把变化的部分重新发送**，能保住 provider 的 prompt cache。所以「按 recipe 装配提示」不会因为每次都变而毁掉缓存——除非某一节每次都返回不同的东西（文档里明确警告了，例如当前时间）。

---

## 4. 事件桥的映射

| durable 里的东西 | MYOS 事件 |
|---|---|
| `submit()` 落库 | `run.started`（payload 带 recipe_id / fingerprint） |
| `pi.generation` 的 phase 开始 | `node.started`（node_id = 步号，with = 解析后参数） |
| `pi.assistant` entry 提交 | `node.succeeded`（usage 从这里取） |
| `pi.tool` 的 `pi.tool-result` | `node.succeeded` / `node.failed`（tool 名 + 是否错误） |
| `beforeTool` hook 拦截 | `node.failed { kind: 'effect_denied' }` |
| `sub.wait()` 返回 | `run.finished`（status + `harness.usage(ctx)`） |

**usage 的来源**：`harness.usage(context)` 给会话级汇总（per `provider/model` 与 per tool）。逐 turn 的 usage 从 assistant entry 上取。金额仍按我们自己的 profile 价目表算（`adapter-pi.md` §4 的同一条原则）。

---

## 5. 与「对照组」的关系（pi CLI 不是废弃）

自研 harness 的第一版一定比 pi CLI 差——工具调用鲁棒性、上下文压缩、错误恢复都是人家磨出来的。

所以 `pi CLI` 保留为 **driver 形式的对照组**：

```
myos host --driver pi-cli     ← 对照组
myos host                     ← 默认：MYOS harness
```

同一个 recipe、同一批 case，跑两条臂，比较「谁的分数高、谁的钱少」。这本来就是 harness 这一维的 RSI 实验，**对照组永远有用，不是脚手架。**

---

## 6. 第一代不做的

- 子 agent / child task 编排（durable 支持，但先不做）
- 自定义压缩策略（先用内置，只记录阈值与效果）
- 多 conversation 并行（先串行）
- codemode / tool-search / images 扩展（用不上）

---

## 7. 本版已知不确定

1. **per-node 模型档位**如何在 durable 里实现：`pi.agent` 是 conversation 级的文档。逐节点换档需要在每次生成前提交一次 agent 文档变更——需要验证这样做是否会被当作「系统提示变化」而破坏 prompt cache。
2. 事件桥是否能拿到「一次生成的重试次数」：重试发生在 durable 内部，可能只能从 `settings.restartLimit` 与终止结果推断。
3. `openNodeSqliteStorage` 与我们自己的 `index.sqlite` 是两个库文件，是否需要合并（暂时分开）。
4. durable 的 Experimental 风险：API 变动时，改动应被 `src/harness/` 这一层完全吸收。
