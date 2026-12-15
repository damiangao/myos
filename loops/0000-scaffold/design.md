# L00 设计

## 碰哪些模块
全新：`src/cli.ts`（CLI 入口）、`scripts/`（验收脚本）、`spec/`、`tests/unit/`。

## 动哪些接口
无外部接口。内部约定三条：
- CLI 从 `package.json` 读版本，不硬编码第二份。
- 验收断言放 `spec/`（人所有），实现断言放 `tests/unit/`（agent 所有）。
- 层由目录决定（`assertions.md` §4）。

## 为什么这么切
三条断言的形态不同，#1/#2 是「跑套件然后看输出」，#3 是「跑命令看输出」。
试图把 #1 写成测试会自我递归（测试在套件内断言套件），所以：
- `spec/cli.test.ts` 承担 #3（普通测试）
- `scripts/spec-verify.mjs` 承担 #1/#2（外部观察者，跑套件、解析、计时）
- **loop 验收命令 = `npm run spec:verify`**；`npm test` 仍是回归。

## 怎么回滚
纯新增文件，`git revert` 即可。

## 风险
`node --test` 在 Node 24 下跑 .ts 需要类型剥离；若不可用则退回 tsx。实施时先验证再定。
