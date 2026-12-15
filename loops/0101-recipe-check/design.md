# L01 设计

## 碰哪些模块
新增 `src/core/schema.ts`（类型与常量）、`src/core/parse.ts`（解析+校验）、CLI 增加 `check`。

## 关键决定
1. **退出码新增 5 = 输入无效**。cli.md 原来只有 0/1/2/3/4，校验失败不属于「断言未通过」，也不是环境问题。已补进 cli.md。
2. **core 不做 IO**：`parseRecipe(source, filename)` 只吃字符串，文件读取在 CLI 层。这样 core 可单测、也能直接用于后续版本哈希。
3. **校验全覆盖 recipe-format.md §3/§4**：未知字段、单写者、引用可达、自引用、after 悬空、环、out 投影。
4. 环检测复用 Kahn 拓扑排序；排序结果同时供 L03 调度使用（不写两份）。

## 怎么回滚
删三个文件 + 回退 CLI 分支。
