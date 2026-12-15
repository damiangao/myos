# H11 设计

## 为什么先做这个（用户决定）
没有基础能力 → 没有覆盖率 → 没有数据 → recipe 固化没有原料。
而且发现了一个硬洞：**Harness.open 没传 env，工具全是空壳**。chat 之前等于裸模型调用。

## 关键决定
1. **env 用 NodeExecutionEnv({cwd})，按 conversation 的 cwd 绑定**。不传就用 run 的 cwd。
2. **多轮不需要新机制**：`harness.root()` 对同一个 storage 复用 root conversation，
   所以「同一个 home 连续 chat」天然就是多轮。实测通过。
3. **权限用 beforeTool hook 拦 bash**，默认规则含 git push / reset --hard / rm -rf / deploy。
   拦截返回 `{block}`，模型收到 blocked 错误结果，不是静默失败。
4. 工具白名单通过 policy.tools 裁剪（传工具对象给 extension）。

## 已知偏差
- bash 拦截是**字符串正则**，绕法很多（`git\\tpush`、变量拼接）。这是「防手滑」不是「防恶意」，
  与 effects.md 里「靠能力隔离而非约定」的区别要记清楚：评测环境禁网才是硬隔离。
- 还没有流式输出与中断。
