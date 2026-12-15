# H03 记录

## 实测
| 档位 | 模型 | 结果 | tokens |
|---|---|---|---|
| weak | deepseek/deepseek-flash | ok | 917 |
| strong | nexus-codex/gpt-6.2-sol | ok | 513 |
| judge | nexus-opus/claude-opus-5-5 | 可解析（未实跑打分） | — |

## 三个坑
1. `anthropicProvider()` 是**无参**的，传 `{baseUrl}` 会被静默忽略，provider 看起来注册成功但用的是官方地址。
2. `createProvider` 必须给 `api`，且模块导出是 `stream`/`streamSimple` 而不是工厂函数。
3. 内置 provider（deepseek）不吃 env 变量形式的 key，必须通过 `createModels({credentials})` 注入；
   否则症状是 usage 全 0 + status failed，极易误判成模型不可用。

## 与设计的一处偏差
原以为 judge 用 MiniMax-M4，后来改为 opus 5.5（用户决定）。三族变成 deepseek / openai / anthropic，仍然互不相同。

## 改题
无。
