# L04 设计

## 碰哪些模块
新增 `src/adapters/pi.ts`（纯函数映射）、`tests/unit/pi-adapter.test.ts`；改写 `docs/spec/adapter-pi.md`。

## 关键决定
1. **run 边界用 `agent_settled`，不是进程退出、也不是 `agent_end`。**
   pi 文档写明 `agent_end` 之后还可能重试/溢出恢复/压缩重试/steering/follow-up。用错会导致一个 run 被切成多段，成本统计与评测全部错位。
2. **tokens 是事实，钱是计算。** pi 的 `cost.total` 由本地价格表算出（`totalFromProvider: false`），所以只存 tokens，金额用 profile 价格表重算，pi 的数留作 `cost_reported` 对账。
3. **`cacheRead` / `cacheWrite` 单独记**，直接解决「缓存使成本对比失真」的问题：不必推断是否命中缓存。
4. 适配器吃「已解析记录数组」而不是流，便于单测与离线重放；真正的流读取留给 L05 host。
5. 防御：流被截断（没有 `agent_settled`）时补一条 `status: truncated`，不让 run 静默消失。

## 怎么回滚
纯新增，删文件 + 回退 doc。
