# L00 记录

## 结果
三条断言全绿（`npm run spec:verify`）。

## 过程中真实发生的两件事
1. **`node --test <dir>` 不认目录**，会把 `spec` 当模块解析并报 MODULE_NOT_FOUND。
   改用 `node --test` 自动发现（Node 24 原生，无需 tsx）。
2. **`pass ≥ 1` 的解析一开始写错了**：node:test 默认 reporter 打 `ℹ pass 2`，我按 TAP 的 `# pass 2` 写正则，导致误报 FAIL。
   → 这是「断言写错了但看起来像实现错了」的典型例子，值得记。

## gap
- gap-1：`spec:list` 只扫了 `spec/`，漏掉脚本里的断言。已修（同时扫 `scripts/spec-verify.mjs`）。
- gap-2：验收 #1/#2 无法写成测试（会自我递归），只能写成外部观察脚本。已在 design.md 说明，
  并明确 **loop 验收命令 = `npm run spec:verify`**，`npm test` 仍是回归。

## 改题
无。三条断言与批题时一致。
