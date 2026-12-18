# H44 新进程加载已有 OTLP 配置（0244）

## 用户报的

新开的 MYOS 进程拿不到已有的 OTLP 配置：0243 排查时 `myos otel check` 报「没有 OTEL 配置」，因为旧加载器只读当前进程 env，shell 没 `export` 过就等于没配置。

## 修法（最小）

- `src/telemetry/otel-config.ts`：`loadOtelConfig()` / `otelConfigSource()` 新增文件来源（`'file'`），并导出 `otelConfigFilePath()`、`parseOtelEnvFile()`。
  - 路径：`<MYOS_HOME>/otel.env`（默认 `~/.myos/otel.env`）；显式传入的 env 没有 `MYOS_HOME`/`HOME` 时**不**回落到真实家目录，隔离测试永不触及真实配置；永不搜索项目 cwd。
  - 白名单：文件只解析 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `_HEADERS` 两键，值按字面量解析（可选 `export `、引号、注释），不执行 shell、不展开、不 `source`；文件里的 `MYOS_OTEL_CONTENT` / `MYOS_OTEL_ENABLED` 等一律忽略，所以加载文件不会自动发正文。
  - 文件安全：`lstat` 要求普通文件、属主当前用户、权限无群/他位（`0600`），再以 `O_NOFOLLOW` 打开并 `fstat` 复检；符号链接、目录、群/他可读、超大文件一律按无配置处理。
  - 优先级：完整进程 env > 文件；进程 env 出现 endpoint/headers 任一项即不再读文件（不混用，半配置走缺项诊断）；`MYOS_OTEL_ENABLED=0` 压过两者；缺失默认关闭；配置错误不回显 headers 值。
- 一致路径：`myos otel status`、`myos otel check`、会话正常导出（`session.ts scheduleExport`）、代理绕行（`cli.ts configureCliProxy` 的 `NO_PROXY`）都只调用 `loadOtelConfig()`。`status` 现标来源：环境变量 / 文件（路径）。

## 实测（虚拟值 + 临时 MYOS_HOME + 本机回环，未联网、未用真凭据）

- `tests/unit/otel-config.test.ts` 新增 10 项：文件加载、HOME 回退、env 优先、部分 env 不混用、kill switch、白名单（文件正文/开关键忽略）、缺失/单项不回显、拒 symlink/目录/0644、cwd 不搜索、解析不执行 shell。
- `tests/unit/otel-file-cli.test.ts` 新增跨进程 2 项：子进程无 `OTEL_*` env + 临时 `MYOS_HOME` + 死代理 + cwd 诱饵 `otel.env`，`otel status` 标文件来源且不打印虚拟密钥，`otel check` 直连回环接收端收到 1 条探针（headers 为虚拟值）；部分 env 时 `status` 退出码 3 且不混文件。
- `tests/unit/otlp-export.test.ts` 新增 1 项：正常一轮导出在只有文件配置时发出 trace。
- 手动回放（独立脚本，临时目录 + 回环接收端）：`status` 输出「已配置（来源：文件 …/otel.env）… 发送正文: 关（默认）… 配置自检: 通过」；`check` 输出「已发送。traceId: 04ada7d4c…（本次临时值）」；接收端 `hits=1`、虚拟 key 正确、`secretInStatus=false`；`MYOS_OTEL_ENABLED=0` 时 status 为未配置；`otel.env` 改成 symlink 后 status 为未配置。`otel-proxy` 回归通过（代理绕行仍走同一加载器）。
- `tsc --noEmit`、`check:comments`、全量 `npm test`（见收尾记录）。

## 日常入口差异（只读核对，未改动）

- 本机全局 `myos`（`~/.npm-global/bin/myos`）是软链，指向 `manta` 工作树的 `src/cli.ts`；`manta` 里尚无 `src/telemetry/otel-config.ts`（连 0243 的未提交改动都没有）。
- 本补丁在 `snailfish` 工作区。合入/同步到 `manta` 之前，日常入口仍走旧逻辑、仍需 shell env。按任务约束：未改全局软链、未改其他工作树、未提交。

## 还没做的（诚实边界）

1. 真实面板未验证：全程虚拟 endpoint + 本机回环，只能证明加载/导出链路，不能证明 damiangao 的 TLS 面板能存下；需在真实入口跑 `myos otel check` 并按 traceId 查面板。
2. `myos run` recipe 路径仍不导出（telemetry.md §8 已有记录），与本次加载无关。
3. 文件属主/权限只在 POSIX 语义下强校验（Windows 无 `getuid` 时跳过属主检）；`MYOS_HOME` 目录本身的权限未额外收紧。
4. `status` 把「被 `MYOS_OTEL_ENABLED=0` 关闭」与「未配置」都报为未配置（沿用旧输出，未区分）；两者都不导出，行为一致，只是诊断措辞不细分。
