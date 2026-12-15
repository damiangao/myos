# 仓库与落盘布局 v0.1

> P0。定完之后第一次提交就能按它建目录。

---

## 1. 仓库结构

```
src/
  core/        规格解析、校验、版本哈希、diff        （无 IO）
  store/       事件存储、索引、blob                   （唯一写盘的地方）
  runtime/     调度、节点执行、缓存、预算闸门
  host/        承载会话：起 agent 进程、消费事件流
  adapters/    外部适配：pi /（后续 claude）、judge、模型供应商
  eval/        判据、打分、配对比较
  cli/         命令入口（薄，只做参数解析与输出）
spec/          人所有的验收断言（见 assertions.md）
tests/         agent 所有的实现断言
loops/         开发记录（见 WORKING-AGREEMENT §7）
recipes/      已固化的 recipe 定义
prompts/       prompt 文件（被 recipe 以内容哈希引用）
evalsets/      case 与评测集（带版本戳）
docs/          设计文档
experiments/   一次性探索（如 01-trace-mining）
```

**单包，不拆 workspace。** 拆包时机：出现第二个可独立安装的 CLI 时。

---

## 2. 运行时数据目录

默认 `~/.myos/`（可用 `MYOS_HOME` 覆盖），项目内不入库：

```
~/.myos/
  events/<run_id>.jsonl     每次运行一条追加流
  blobs/<sha256>            大文件内容寻址
  index.sqlite              索引（可全量重建）
  profiles/                 设备/预算 → tier 映射
  reports/<cycle_id>.md     代报告
```

### 2.1 不自造 workspace 格式（2026-12-08 定）

Workspace 约定业界已收敛，MYOS **只读不造**：

| 文件 | 读自哪 | 用途 |
|---|---|---|
| `AGENTS.md` | cwd 向上找；退 `CLAUDE.md` | 项目长期指令，注入系统提示 |
| `skills/*/SKILL.md` | 项目与用户两级 | 做法（四类 Recipe 之一） |
| `.mcp.json` / `mcp.json` | 工作区根，顶层 `mcpServers` | 工具来源 |

`.myos/` 只放运行时数据（events / sessions / blobs），**不放配置**。

**项目级 home（2026-12-08 新增）**：chat 的会话按 cwd 分目录，不是一个全局库。

```
~/.myos/projects/<slug(cwd)>/
├── events/<run>.jsonl       本次项目的运行事件
├── harness/
│   ├── current              当前会话序号
│   └── session-<n>.sqlite   一个会话一个库文件
└── pi/                      对照组（pi CLI）的会话目录
```

- `myos chat` 默认续当前会话；`--new` 递增序号开新会话（新库文件）。
- `myos ls` 列出各项目的最近一次运行。
- **为什么不共用一个会话库**：A 项目的上下文会污染 B 项目，而且 `ls` 无从分组。

依据：AGENTS.md 在 22,854 个热门仓库里占 26.3%、最热那批 59.6%；SKILL.md 自 2025-10 起为各主流 agent 通用；MCP 的 `mcpServers` 键为 Claude Code / VS Code / Copilot 共用。

**为什么放家目录而不是仓库里**：事件流里会有大量敏感原文（需求、客户细节、密钥片段）。放仓库里，一次误 `git add` 就漏了。项目内的 `.myos/` 只用于测试。

---

## 3. 命名

| 对象 | 规则 | 例 |
|---|---|---|
| recipe 文件 | `recipes/<kebab-id>.recipe.yaml` | `recipes/req-to-delivery.recipe.yaml` |
| prompt | `prompts/<recipe-id>/<node-id>.md` | `prompts/req-to-delivery/compose.md` |
| rubric | `evalsets/rubrics/<kebab-id>.rubric.yaml` | `evalsets/rubrics/delivery-check.rubric.yaml` |
| eval set | `evalsets/<kebab-id>@<version>.yaml` | `evalsets/req-delivery@1.yaml` |
| run | 由 store 生成，人读形如 `r-0042` | — |
| cycle（代） | `c-01`、`c-02` | — |

---

## 4. 两个硬约束

1. **只有 `src/store/` 能写盘。** 其余模块通过 store 接口写入。否则「append-only」会在某个模块里被悄悄破坏。
2. **`core/` 不做 IO。** 它必须是纯函数，才能被单测覆盖、也才能算出版本哈希。

---

## 5. 本版已知不确定

1. 报告放 `~/.myos/reports/` 还是项目内 `reports/`？倾向家目录，但团队共享时需要项目内。
2. blob 的垃圾回收：v0.1 不回收。
3. `experiments/` 里的东西多久后删：暂定「结论进 docs 后保留 raw 一年」。
