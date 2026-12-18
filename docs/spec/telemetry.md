# Trace 导出（OTLP）v0.1

> 触发（2026-12-09）：用户提供火山引擎 TLS Trace 的 OTLP 接入方式（Langfuse SDK → OTLP/HTTP）。
>
> 决定：**不接 Langfuse SDK，只实现 OTLP 导出。** 理由见 `deps.md` §2.2——
> 绑厂商 schema 会让「可观测性的形状」反过来决定核心数据模型。

---

## 1. 为什么自己写 100 行而不用 `@langfuse/*` + `@opentelemetry/*`

| 方案 | 依赖 | 换来什么 |
|---|---|---|
| 装 SDK | `@langfuse/tracing` `@langfuse/otel` `@opentelemetry/sdk-node` `@opentelemetry/exporter-trace-otlp-http` 等 ~20 个包 | 自动埋点（我们不需要，事件流已经是结构化的） |
| 自写 OTLP JSON | 0 | 同一份数据可发往 Langfuse / Jaeger / Phoenix / 任意 OTLP 后端 |

我们的事件流**已经是**要发的东西；SDK 帮不上忙，只会增加体积与版本耦合。

---

## 2. 映射

| MYOS 事件 | OTLP |
|---|---|
| `run.started` → `run.finished` | 根 span（`run <id>`），带 model / memory / status |
| `node.succeeded` | 子 span，带 token 用量 |
| `tool.called` | 子 span（`tool <name>`，带 `tool.call_id`） |
| `tool.result` | 子 span（`tool <name> result`，带 `tool.call_id` / `tool.is_error` / `tool.result.bytes`；正文只在 `sendContent` 时发） |
| `judgment.recorded{kind:'verdict'}` | 根 span 的 **event**（人的判断要能直接在 trace 上看） |

**id 稳定**：`traceId = sha256("trace:"+run_id)[0:32]`，`spanId = sha256(...)` 类推。
重发同一 run 不会产生重复 trace 树，便于后端去重与回放。

---

## 3. 三条硬规则（沿用 deps.md §3）

1. **旁路**：导出失败不抛、不重试阻塞、不影响 run。默认静默，`MYOS_OTEL_VERBOSE=1` 才打错误。
2. **不产生数据**：后端里的一切都能从本地事件流重建。
3. **默认不发正文**：只发长度与 id；`MYOS_OTEL_CONTENT=1` 才发 prompt/输出/参数原文。

第 3 条是隐私默认值——你的对话里有客户信息、也有生活内容。

---

## 4. 配置

```bash
export OTEL_SERVICE_NAME=myos
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="https://tls-cn-shanghai.volces.com:4318/v1/traces"
export OTEL_EXPORTER_OTLP_TRACES_HEADERS="x-tls-otel-tracetopic=...,x-tls-otel-apikey=...,x-tls-otel-region=cn-shanghai"
```

- 变量名沿用 OTEL 标准，所以换后端只改 endpoint + headers。
- 未配置时完全禁用（零开销、零网络）。
- 可选：`MYOS_OTEL_CONTENT=1`（发正文）、`MYOS_OTEL_TIMEOUT_MS`（默认 3000）、`MYOS_OTEL_ENABLED=0`（总开关）。
- **不做任何持久化、不交互、不弹窗、不读系统密钥库**：配置只来自当前进程的环境变量，或用户私有文件 `<MYOS_HOME>/otel.env`（默认 `~/.myos/otel.env`），不写回文件、不弹任何对话框。`myos otel status` 只看是否已配置（不打印密钥）；`myos otel check` 发探针 trace 并打印 traceId。只设置了端点或 headers 之一时直接报缺项诊断，不静默当未配置。

### `otel.env`（新进程自动加载已有配置）

```bash
mkdir -p ~/.myos
cat > ~/.myos/otel.env <<'EOF'
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="https://<host>/v1/traces"
OTEL_EXPORTER_OTLP_TRACES_HEADERS="x-tls-otel-tracetopic=...,x-tls-otel-apikey=...,x-tls-otel-region=cn-shanghai"
EOF
chmod 600 ~/.myos/otel.env
```

- **只解析白名单两键**（endpoint / headers），其余行一律忽略；值按字面量解析（可选 `export ` 前缀、引号、注释），**不执行 shell、不展开变量**，也不 `source`。
- **只认当前用户私有的普通文件**：必须是 `MYOS_HOME` 下的普通文件、属主为当前用户、权限无群/他位（`0600`）；符号链接、目录、群/他可读一律拒绝（按无配置处理，不报错回显）。**永不搜索项目 cwd**。
- **优先级（不混用）**：完整的进程 env 优先；进程 env 只要出现 endpoint/headers 之一（哪怕只有一项）就不再读文件、也不用文件补齐；没有 env 时才读文件；`MYOS_OTEL_ENABLED=0` 在进程 env 里时压过两者。文件不能开启 `MYOS_OTEL_CONTENT`（不在白名单），**加载文件不会自动发正文**。
- **配置错误不回显**：`status`/`check` 只打印来源、服务名、正文开关和缺项诊断，不打印 headers 的值。
- `otel status`、`otel check`、会话正常导出（`session.ask()`）和代理绕行（`NO_PROXY`）都走同一个 `loadOtelConfig()`，所以新进程不依赖 shell 是否 `export` 过变量。隔离测试只用临时 `MYOS_HOME`，从不触及真实 `~/.myos/otel.env`。
- TLS 证书校验保持开启（Node/undici 默认）；导出不设 insecure agent。
- 代理：OTLP 默认直连（端点主机自动进进程内 `NO_PROXY`，代理挡 `:4318` 不再吃 trace）；`MYOS_OTEL_USE_PROXY=1` 可回退走代理。不改全局 shell。

---

## 5. 实测

用真实 TLS 端点发一条合成 run（1 根 span + 1 节点 span + 1 judgment event）→ `{"ok":true}`。

**未验证**：数据是否在 Langfuse 里正确显示（需要他的账号面板确认）。
这里必须诚实：HTTP 200 只证明"送达"，不证明"后端能正确解析我们的 JSON"。

**2026-12-10 实况：已连通，并在面板里亲眼看到。**

- 之前的失败：`HTTP 400 MissingAuthField`——`x-tls-otel-apikey` 为空、tracetopic 用的是旧值
- 修正后 `myos otel check` 返回 200 并打印 traceId（`5cad39b721a2c6c184eafa057b0eb70c`），
  用户在该 TLS 面板里搜到对应 trace = **端到端确认**，不只是"送达"
- 自检：`myos otel check` 先查配置（端点后缀、空 header），再发最小 trace；
  失败时带后端原始错误，会话内每会话提示一次（不再静默）

---

## 6. 2026-12-18 排查：面板近几天缺 trace

用户报面板看不到 MYOS trace。结论（未联网复验）：

- 当前 `myos otel check` 返回「没有 OTEL 配置」（退出码 3），登录 shell 也未设置 endpoint 和 headers。缺任一项时不导出。日常入口指向 `manta`，本轮修复位于 `snailfish`。此前各次运行的环境未知；恢复配置后需在实际入口重新检查并在面板核对 traceId。
- **代码里复现并修好两个漏 trace 的缺陷**（`loops/0243-otel-export-fix/notes.md`）：
  1. 提交前/派发前取消的两条早退路径落 `run.finished` 却不导出——现统一走 `scheduleExport(events)`；
  2. `close()` 只等最后一个导出（`pendingExport` 单槽被覆盖）——现 `close()` flush 全部 `pendingExports`。
- 另：OTLP 请求会走 `HTTP(S)_PROXY`（cli 启动时设了全局 dispatcher），若代理挡端点端口也会只提示一次就静默——已修：OTLP 默认直连（见 §4），`MYOS_OTEL_USE_PROXY=1` 可回退。

## 7. 2026-12-18 修复：新进程未加载已有 OTLP 配置

- 旧加载器只读进程 env：新开的 `myos` 进程若 shell 没 `export` 过 endpoint/headers，就导出不了（0243 的排查结论）。
- 现从 `<MYOS_HOME>/otel.env`（默认 `~/.myos/otel.env`）自动加载已有配置，规则见 §4 的 `otel.env` 小节。`status` 会标来源（环境变量 / 文件）。
- 回放：临时 `MYOS_HOME` + 虚拟值 + 本机回环接收端，跨进程跑 `myos otel status` / `myos otel check`（无任何 `OTEL_*` env、带死代理、cwd 放诱饵 `otel.env`）→ 收到 1 条探针 trace，诱饵未被使用；正常一轮导出也走文件配置。未用真实凭据、未联网验证真实面板。
- **日常入口差异（未改动）**：本机全局 `myos` 软链指向 `manta` 工作树，那里尚无本轮 `otel-config` 加载器；本补丁在 `snailfish`，合入/同步到 `manta` 前日常入口仍走旧逻辑。按任务约束未改全局软链、未改其他工作树。

## 8. 还没做的

1. **不在 trace 里带完整对话**：现在只有节点级输出与工具名/参数。要看整段上下文还得去本地事件流 + 转写。
2. **没有 session 级关联**：同一会话的多轮 run 之间没有共同父 span（可以加 `session.id` 属性）。
3. **没有采样策略**：每轮都发，量大时要加。
4. **`myos run` recipe 与后台/目标的独立 run 不导出**（只有 `session.ask()` 走导出）。
