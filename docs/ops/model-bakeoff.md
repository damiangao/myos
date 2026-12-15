# 模型对比：gemini-4-neon vs gpt-6.2-sol（2026-12-09）

> 起因：用户反馈 sol 经常报 `Upstream HTTP/2 stream failed`，想看 gemini 能否平替。
> 全部数字来自本机实测，不是估算。

## 端点与协议

| 模型 | 路径 | 协议 | 备注 |
|---|---|---|---|
| `gpt-6.2-sol` | `/api/codex/codex_pro/v1/responses` | openai-responses | `codex`（无 `_pro`）也能跑文本，但图片 400 |
| `gemini-4-neon` | `/api/gemini_1/v1beta/openai/chat/completions` | openai-completions | 原生 `:generateContent` 也可用 |
| `gemini-4-neon-xhigh` | 同上 | — | **当前 100% 529 上游不可用**（6/6 失败） |

`/api/gemini_1/v1/models` 可用（返回 8 个模型），说明通道本身通，是模型级上游问题。

## 稳定性（流式，长回答）

| 端点 | 完成 | 平均耗时 |
|---|---|---|
| `codex` | 2/3 | 19.3s |
| `codex_pro` | 3/3 | 23.2s |

`codex` 上复现了同样的 `Upstream HTTP/2 stream failed` → **换端点解决不了**，
这是中转到 sol 上游的 H2 连接自己抖。好消息：pi-ai 的重试名单里已含 `http/?2 stream failed`，
会自动重试（最多 3 次，2s 起退避）。

## 同样任务下的表现（MYOS harness，带工具，各 3 次）

任务：`用 grep 工具在 src/ 里搜 "createRegistry"，只回答它出现在哪个文件。`

| 模型 | 成功 | 中位耗时 | 输入 token | 输出 token |
|---|---|---|---|---|
| gemini-4-neon | 3/3 | **21.4s** | 856 / 2854 / 2854 | 15 / 18 / 24 |
| gpt-6.2-sol | 3/3 | **11.0s** | 2061 ×3 | 12 ×3 |

## 能力

- 两者都能在 MYOS 里完成 `read` / `grep` 工具调用，答案正确。
- gemini 走 openai 兼容面时**支持流式**（SSE + `[DONE]`）与 **function calling**（`tool_calls` 格式正确）。
- gemini 的 prompt cache 生效：第二次同任务 `cacheRead` 命中 2128 token。
- gemini 目录声明 1M 输入 / 1M 输出（输出上限这个数字不可信，未实测）；vision + reasoning 均标称支持。
- **xhigh 变体用不了**，所以"更强档"目前不存在。

## 结论

1. **速度上 sol 快一倍**（11s vs 21s），不是平替，是降级。
2. **稳定性上没有赢**：gemini 本轮 3/3，但更早一轮出现过 529；xhigh 完全不可用。两者都在同一个中转的同一类上游故障里。
3. **唯一可能的优势是价格**——但 gemini-4-neon 的单价没拿到，无法比较。

## 待补

- gemini-4-neon 单价（输入/输出/缓存）。
- 更强任务下的质量对比（当前只验了单步工具调用，不足以判断"能不能替代 sol 干活"）。

## 决定（2026-12-09，用户）

**不换。** gemini-4-neon 单价不比 sol 便宜（用户："gemini 很贵"），且慢一倍、xhigh 变体完全不可用。
profile 里的 `models.gemini` 已删除——不留没人会选的分支。

sol 的偶发 HTTP/2 抖动由 pi-ai 自动重试兜住（3 次，2s 起退避），不再额外处理。
