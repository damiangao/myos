# H34 /model 支持任意名字（补 opus 选不到的问题）

## 用户问：为什么 provider 里没有 opus5.5？

查了：**在**，位置是 `judge_calibrate`（校准档）。不在 tiers 里，也不是当前 judge——
12-08 定「judge 用 opus」，之后实测 grok α=0.89 且快得多，judge 换成 grok，opus 降为每代一次的校准。

## 但暴露了真缺陷
`/model` 只认 `weak|strong` 两个档位名，**选不到 opus**。pi 的 `/model` 能指任意 `provider/model`。

## 修改
- profile 新增 `models:` 命名模型表（opus / sol / flash），不占档位
- `resolveModelName()` 支持三种写法：档位名 / 命名模型 / `provider/model`
- `listModelNames()` 覆盖档位+命名+角色（judge / judge_calibrate）
- `/model` 不带参数列出全部，带参数切换；切前仍检查密钥可用性

## 实测
`/model` 列出 7 项；`/model opus` 切到 claude-opus-5-5 并成功回答。
