# H35 按 review 修第一批（#1-#6）

## #3 信任检查走到 ~，把用户级 skills 当项目资源
实测：manta 下 `hasProtected=true, granted=false` → 项目扩展从不加载；`/trust` 存到 `~/.claude`，查找时又不看那里 → 存完仍 false。
修：`ancestors()` 由深到浅、**不含 homedir**；`saveDir` 取「能查到它的那个祖先」（`<proj>/.myos/extensions` → `<proj>`）。
验证：manta 现在 hasProtected=false；临时项目默认拒绝 → /trust → granted=true。

## #4 /new /resume /reload 丢 --approve
修：`reopen()` 把两个 flag 传进 openSession。

## #1 两个 EventStore 交替写，seq 撞号
实测 `[1,2,2]`，重建索引后 3 条变 2 条（主键冲突被 REPLACE）。
修：`nextSeq()` 每次先读盘上 seq 文件，取 max(内存, 盘)+1 再写回。
验证：`[1,2,3]`，索引 3 = 事件 3。

## #2 latestRunId 按字典序
run_id 是随机串，字典序与时间无关。实测有更新的 r-10…，返回 r-f0…。
修：按 mtime 取最新。

## #5 bash 拦截规则
实测漏拦 `rm -rf /`、`rm -rf ~`、`git -C . push`；误拦 `cat deploy.md`。
修：默认规则表导出；按 `; && || | 换行` **逐段**匹配；规则改为
`git( -C/-c x)* push`、`rm -r*( /|~|$HOME|* )`、`npm|yarn|pnpm [run] deploy`、`terraform apply`、`kubectl apply|delete`、`git clean -f`。
表驱动测试 18 条必须拦 + 10 条不该拦。

## #6 监督者在最常见场景不回滚
自改代码通常未提交 → HEAD === lastGood → 「没有可回滚目标」→ 什么都不做；`git diff` 还不含新文件。
修：先判断脏工作区，`git stash push -u -m myos-broken-<ts>` 整体隔离（含未跟踪文件、可逆），再做 commit 回滚逻辑。
测试：未提交改动 + 新文件 → 隔离后干净、可 stash pop 拿回。

## 断言
111 → 113（新增 deny-shell 表驱动 2 条 + supervise 2 条 + trust 2 条 + feedback 2 条，含原有）
