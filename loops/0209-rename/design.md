# H10 设计

## 为什么改
`host` 原义是「MYOS 托管会话」，但自研 harness 之后 `myos host` 实际是「起外部 pi 跑」——名字和事实相反。
同一个词还同时指模式和命令，越用越糊。这和 Policy→Recipe 是同一类问题。

## 关键决定
1. **`myos chat` 默认走自己的 harness**，`--driver pi-cli` 才走外部。默认值表达「主线是哪条」。
2. **harness 相关的 import 全部懒加载**。否则 `--version` 从 20ms 涨到 260ms——L00 的断言当场逮住了它。
   这验证了那条断言的用处：它不是形式主义，是真能拦住回归。
3. 目录 `src/host` → `src/agent`：它管的是「驱动哪个 agent」，不是「托管」。
