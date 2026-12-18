# H43 OTLP 导出漏 trace 的修复（0243）

## 用户报的

火山云 Langfuse（TLS Trace）面板里近几天看不到 MYOS 的 trace。

## 排查结论（只读核对，无联网验证）

入口与链路都还在：`session.ask()` 正常结束 → `scheduleExport(events)` →
`exportTraces` → `POST /v1/traces`。导致「近几天一个都看不到」的最可能主因不在代码里：

- 当前 `myos otel check` 返回「没有 OTEL 配置」（退出码 3），登录 shell 也未设置 endpoint 和 headers。缺任一项时不导出。日常入口指向 `manta`，本轮修复位于 `snailfish`。此前各次运行的环境未知；恢复配置后需在实际入口重新检查并在面板核对 traceId。

但排查中复现了两个真实的代码缺陷（已修）：

1. **中断/超时轮次根本不导出**：`ask()` 有两条早退路径（提交前取消、派发前取消）都会落 `run.finished`
   却直接 `return`，从不走导出。`buildTracePayload` 明明把 aborted/timeout 映射成 span error 状态，
   说明设计上这些轮次就该可查。回放：预取消信号 + stub fetch → 0 次 POST。
2. **`close()` 只 flush 最后一个导出**：`pendingExport` 是单槽，每轮覆盖。TUI 里连发两轮后立刻退出，
   第一轮的导出还在飞就被丢。回放：首个 fetch 故意 hanging，`close()` 却提前返回。

## 修法（最小）

- `src/harness/session.ts`：导出逻辑抽成 `scheduleExport(events)`，三条 `ask()` 出口都调用；
  `pendingExport` 单槽改成 `pendingExports` 集合，`close()` `Promise.all` 全部 flush。
- 新增 `tests/unit/otlp-export.test.ts`：中断轮导出、正常轮导出一次、`close()` 等所有导出落地。
  回放先红后绿，`tsc` + 572 单元 + 10 spec 全绿（`spec:verify` 五项 PASS）。

## 还没做的（诚实边界）

1. `myos run` recipe 路径和后台/目标轮次的独立 run 不导出——见 telemetry.md §7，要做是下一步。
2. 「未配置」仍是完全静默（按 telemetry.md §4 是设计），用户感知不到缺 trace 原因；改启动提示是产品决策，未动。
3. 代理环境下 OTLP 请求会走 `HTTP(S)_PROXY`（`configureCliProxy` 设了全局 dispatcher）——机器上 `HTTP_PROXY/HTTPS_PROXY` 是设的，
   若代理挡 `:4318` 端口也会丢 trace 且只提示一次。需要用户用 `myos otel check` 在实际环境跑一遍确认。
