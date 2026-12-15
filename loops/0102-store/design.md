# L02 设计

## 碰哪些模块
`src/store/events.ts`（append-only jsonl + seq 持久化）、`src/store/index.ts`（node:sqlite 索引）。

## 关键决定
1. **seq 是 store 级全局计数**，存 `events/seq` 单文件；文件丢失时从所有 jsonl 扫最大值恢复（所以它也是「可重建」的）。
2. **index 里不存唯一真相**：`rebuildIndex()` 删表重灌，测试直接用「重建前后 deepEqual」来证明这一点。
3. **append 后立即写 seq 文件**，不批量。单人量级下这点 IO 换来的崩溃恢复能力划算。
4. `node:sqlite` 是内置模块，零原生依赖 —— 符合「开箱即跑」。

## 风险
`node:sqlite` 在 Node 24 仍标 Experimental，首次运行会打警告。可接受（它已足够稳定，且是我们的零依赖选择）。
