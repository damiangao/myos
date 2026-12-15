# H18 上下文压缩（配置 + 可见性）

## 验收
1. Harness 的 compaction 设置可配置（否则长会话成本失控）
2. 压缩发生时能识别并落 `context.compacted` 事件（trigger / blocking / attempt）
3. 事件模型补上该类型
4. **诚实**：端到端未验证（见 notes）
