# 交接包 v0.1：请高级模型 review

> 目的：**在搞 recipe 之前，先让外面的人脸一遍。**
> 作者=评审=验收是同一人，所以这份文档的写法是：**先自己交出薄弱处**，再列问题清单，减少 reviewer 的猜测成本。

---

## 0. 规模与状态（2026-12-09）

| 项 | 数 |
|---|---|
| 提交 | 47 |
| 源码 | 43 个文件 / 3,864 行 TS |
| 单元测试 | 21 个文件 / 102 个断言（0.5s） |
| 集成测试 | 7 个（默认 skip，需 `MYOS_INTEGRATION=1`，消耗真实 token） |
| 规格文档 | 24 份 |

`npm test` 全绿；`npm run spec:verify` 四条验收全 PASS。

---

## 1. 这是个什么东西（review 前必读）

**一句话**：本地 agent 控制面。不实现 agent loop（用 `pi-durable` 底座），自己拥有的是**harness 策略层 + 事件流 + 测量**。

分层（review 时按这个看）：

```
src/core/        recipe 解析与校验（纯函数，无 IO）
src/store/       append-only 事件流 + sqlite 索引（可重建）
src/runtime/     调度执行 recipe；agent.session impl 桥到 harness
src/harness/     ★ 核心：session / registry / tools / skills / memory / trust / extensions
src/agent/       外部 agent CLI 驱动（对照组，pi-cli）
src/eval/        rubric / judge / compare / coverage / reliability
src/telemetry/   OTLP 导出（零依赖）
src/tui/         TUI、plain REPL、斜杠命令
bin/supervise.mjs 外部监督者（零依赖、可拷出仓库）
```

关键设计文档：`docs/DESIGN.md`（v1.5）、`docs/spec/*.md`（24 份）、`docs/reviews/pi-parity.md`（与 pi 的差距审查）。

---

## 2. 我认为**最该被质疑**的六个地方

按心虚程度排序。请优先看这些。

### 2.1 事件流的粒度不足以支撑归因
现在每轮只有：`run.started` / `task_input` / `node.started` / `node.succeeded`（输出截断 2000 字）/ `tool.called`（名字+参数截断 500）/ `run.finished`。
**没有**：完整对话转写、工具返回体、多轮的因果关系。
→ 如果真的要做"改一版为什么变好"，这个粒度大概率不够。长输出应落 blob，而不是截断。

### 2.2 `agent.session@1` 每次调用都新开一个 run，多节点 recipe 的上下文是断的
一个 recipe 的两个节点各自开一次会话，前者看不到后者的历史。设计上"一个 recipe = 一个 conversation"并没有实现（`session.ts` 是 per-ask）。
→ 这可能让多节点 recipe 的语义与单 agent 完全不同，而我没验证过。

### 2.3 压缩：配置和可见性都有，**端到端从未触发过**
真实模型窗口 1M 塞不爆；faux 的 input token 恒为 0 导致阈值永远碰不到。
→ 「长会话会不会被压缩」目前是未验证状态，而我把它当已完成了。

### 2.4 judge 的 α 只在 9 个单元上测过
α=0.89（grok）/ 0.80（opus），但 n=9，CI 极宽。
→ 用它做任何比较之前，需要更大的样本量重测。

### 2.5 安全边界（已在 `effects.md` §7.9 写死）
**当前没有沙箱**：可写任意路径、可读 `.env`、可 curl 任意地址。bash 的正则拦截只能防手滑。
→ 请 review「这样发出去是否可接受」，以及「在 README 里怎么措辞才不算误导」。

### 2.6 扩展与监督者的信任模型
`.myos/extensions/*.mjs` 是**代码**，只要项目受信任就会被 import 并在进程内执行。
监督者只做「自检 + 回滚」，不做「这个扩展是否安全」。
→ 是否有更合理的分级（例如扩展也要单独确认一次）？

---

## 3. 请重点回答的问题

1. **分层是否站得住**：`core/store/runtime/harness/eval` 的边界会不会在加 recipe 固化时垮掉？
2. **`harness/session.ts` 的职责是否过载**（现在它同时管：信任、上下文注入、记忆召回、事件桥、工具事件、OTLP 导出）？
3. **`registry.ts` 里我们把「系统提示分节 + 工具集 + 权限 hook + skills 清单 + 扩展加载」全塞进一个函数**，这是不是下一个会烂的地方？
4. **事件模型的类型集合**（10 种）会不会在固化时不够用？你建议加什么、砍什么？
5. **`docs/spec/` 24 份**是否过度设计？有哪些应该删掉或合并？
6. 如果只能保留三份文档，你留哪三份？

---

## 4. 明确不在本次 review 范围

- recipe 固化（还没写）
- 覆盖率统计（已有，但 0% 因为还没真实使用）
- 多设备、MCP、GUI

---

## 5. reviewer 怎么跑起来

```bash
cd /Users/damian/orca/workspaces/MYOS/manta
npm test                    # 102 断言，0.5s
npm run spec:verify         # 4 条验收（含软链调用）
./myos                      # TUI（默认 weak=deepseek-flash，无需配 key）
./myos --plain              # 无 TUI 版
```

不需要 nexus key 也能跑 weak 档。要看 strong/judge 才 `export MYOS_NEXUS_KEY=…`。
