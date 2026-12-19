# Loop 索引

| id | 目标 | 状态 | 改题 | 设计变更 | 时长 |
|---|---|---|---|---|---|
| 0000 | 骨架可运行 | closed | 0 | 0 | ~25min |
| 0101 | recipe 解析校验 | closed | 0 | 0 | ~40min |
| 0102 | 事件存储 | closed | 0 | 0 | ~20min |
| 0103 | 跑通一个 recipe | closed | 0 | 0 | ~40min |
| 0104 | pi usage 与事件适配 | closed | 0 | 0 | ~35min |
| 0105 | host 承载真实会话 | closed | 0 | 0 | ~45min |
| 0201 | harness 骨架（L2 自研） | closed | 0 | 0 | ~50min |
| 0202 | profile：tier → 模型映射 | closed | 0 | 0 | ~25min |
| 0203 | 真实模型接通（三档） | closed | 0 | 0 | ~40min |
| 0204 | recipe 驱动 harness | closed | 0 | 0 | ~35min |
| 0205 | rubric 解析与打分 | closed | 0 | 0 | ~30min |
| 0206 | judge 打分（证据校验） | closed | 0 | 0 | ~35min |
| 0207 | 配对比较与三值判定 | closed | 0 | 0 | ~30min |
| 0207 | 配对比较与三值判定 | closed | 0 | 0 | ~30min |
| 0208 | 端到端验证（两臂 × 10 case） | closed | 0 | 0 | ~90min |
| 0209 | host → chat / agent 改名 | closed | 0 | 0 | ~25min |
| 0210 | 基础能力：工具/多轮/权限 | closed | 0 | 0 | ~40min |
| 0211 | collab 立场（spec） | closed | 0 | 0 | ~20min |
| 0212 | workspace：只读 AGENTS.md | closed | 0 | 0 | ~20min |
| 0214 | 流式输出（进度可见） | closed | 0 | 0 | ~25min |
| 0215 | 记忆召回（含 4 处设计变更） | closed | 0 | 0 | ~40min |
| 0216 | 外部上下文结构（spec） | closed | 0 | 0 | ~20min |
| 0217 | 中断（不丢事件） | closed | 0 | 0 | ~20min |
| 0218 | 上下文压缩（配置+可见性） | closed | 0 | 0 | ~25min |
| 0219 | 会话隔离与恢复 | closed | 0 | 0 | ~25min |
| 0220 | Skills（渐进披露） | closed | 0 | 0 | ~35min |
| 0221 | STATE.md 近期状态 | closed | 0 | 0 | ~25min |
| 0222 | 覆盖率统计（双口径） | closed | 0 | 0 | ~35min |
| 0223 | TUI + 长驻会话 | closed（TUI 待人工验证） | 0 | 0 | ~45min |
| 0224 | 启动器 + 按需密钥 | closed | 0 | 0 | ~20min |
| 0225 | 空项目行为 + myos init | closed | 0 | 0 | ~30min |
| 0226 | 斜杠命令（/init 等） | closed | 0 | 0 | ~25min |
| 0227 | 搜索三件套 + 工具事件 | closed | 0 | 0 | ~40min |
| 0228 | 判断采集（燃料入口） | closed | 0 | 0 | ~40min |
| 0229 | OTLP 导出（Langfuse/TLS） | closed（面板未验证） | 0 | 0 | ~45min |
| 0230 | 会话内 /new /resume /model /thinking | closed | 0 | 0 | ~40min |
| 0231 | 项目信任 + 诚实边界 | closed | 0 | 0 | ~40min |
| 0232 | 自我修改：扩展点+监督者+回滚 | closed | 0 | 0 | ~60min |
| 0233 | 阶段闸门 + review 包 + 试用清单 | closed | 0 | 0 | ~30min |
| 0234 | /model 支持任意模型名 | closed | 0 | 0 | ~20min |
| 0235 | 按 review 修 #1-#6 | closed | 0 | 0 | ~1.5h |
| 0236 | 按 review 修 #7-#10 + 补测试 | closed | 0 | +6 | ~1h |
| 0237 | TUI 修好（三处叠加） | closed | 0 | 0 | ~40min |
| 0238 | /thinking 选档位（bug + 复盘） | closed | 0 | +1 | 用户报的，耗时长（见 notes 复盘） |
| 0239 | P0：compact 实测 + 工具结果/折叠 + /tree 交互 | closed | 0 | +1 | ~1h |
| 0240 | subagent：`delegate`（并行、weak 默认、上限 8、失败隔离） | closed | 0 | +8 | ~2h |
| 0241 | 委派返工：只读子工具、取消传导、父轮额度、事件归属、档位 | closed | 0 | +4 | ~1.5h |
| 0242 | 委派复审返工：实际子会话权限、初始化取消、按轮用量、失败用量 | closed | 0 | +4 | ~1h |
| 0243 | OTLP 导出漏 trace：中断轮也导出、close 全量 flush | closed | 0 | +3 | ~1h |
| 0244 | 新进程自动加载私有 otel.env（白名单/0600/不混用） | closed | 0 | +3 | ~1h |
| 0245 | 默认 reviewer 首次派发路由到 weak | closed | 0 | 0 | ~20min |
| 0246 | Decision L0 离线决策观察器（只读回放三判） | closed | 0 | 0 | ~1h |
| 0248 | 灵活模型路由：运行时证明与 Phase 1（Cards 0-6） | closed | 0 | 0 | ~5h |
| 0249 | Pi 独立可选模型路由扩展（route/<name>、429 一次回退、本地冷却、免费同意） | green | 0 | +31 | ~2h |
| 0250 | 固定评审物理模型路由（reviewer/review 固定 Astra high、弱档遮蔽、不可用 fail-closed） | green | 0 | 0 | ~1h |
| 0251 | 路由具名查询契约（仅 policyPath 时 CLI/TUI 裸名与 policy: 一致可查） | green | 0 | 0 | ~1h |
