# H05 rubric 解析与打分

## 验收
1. 示例 rubric 解析通过（3 条目）
2. 缺 not_met 锚点被拒绝（无法判定不满足 = 在测感觉）
3. 缺 evidence 被拒绝（没有证据规则就拒不了编造）
4. unknown 不计入分母；unknownRate > 30% 时 score 为 null（无效样本）
5. 全部同值时标记 degenerate（零方差条目应退休）
