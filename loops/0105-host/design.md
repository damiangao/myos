# L05 设计

## 碰哪些模块
新增 `src/host/spawn.ts`；CLI 加 `host`；新增 `tests/integration/host.test.ts`。

## 关键决定
1. **L05 只做一次性调用**（`myos host "<msg>"`），不做交互式。交互需要 `--mode rpc`（双向协议），单独一个 loop。
2. **run_id 由我们生成，不沿用 pi 的 session id。** pi 的 session 可跨多次调用（`--session-id`），一个 session 对应多个 run，两者不能混。
3. **`run.started` / `run.finished` 由 host 发，不从映射里转发**，避免重复；`run.finished.status` 以进程退出码为准，映射里的状态作为附加信息。
4. **stdout 按 LF 切分**，不用 readline（pi 文档：U+2028/U+2029 会被误判）；stderr 单独收集，只在失败时回显尾 800 字。
5. **默认 10 分钟超时**，到期 SIGTERM，避免 host 永久挂住。
6. 集成测试默认 skip，必须 `MYOS_INTEGRATION=1` 才跑——它消耗真实 token，不能进 `npm test`。
   顺带修了 `npm test`：用 glob 只跑 spec 与 unit，不误伤 integration。

## 怎么回滚
删 host/ + CLI 分支。
