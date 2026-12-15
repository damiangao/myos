# L01 recipe 解析与校验

## 验收断言
1. 示例 recipe 通过 `myos check`（退出 0）
2. 缺 `asserts` → 退出 5，报错含 asserts
3. 未知顶层字段 → 退出 5，报错含字段名
4. 引用未声明字段 → 退出 5，报错含字段名
