# H12 collab 立场定稿（只写 spec，不写码）

## 用户的态度
「collab 这个事情要很慎重考虑，我懂的不多，不能给出很好的建议。」
→ 所以这件事不该靠他的判断，而应靠两样东西：先例证据 + 可测的对照实验。

## 结论
1. collab 是**待验证假设**，不是交付功能。
2. 只允许三种形态：delegate（单写者）、peer（跨机，用 durable signal）、不做 shared-memory。
3. 上线门槛写死为对照实验：质量显著变好才上，噪声内且更贵就拒绝。

## 三条先例（已核）
MAST (arXiv 2503.13657) / Cognition Don't Build Multi-Agents / Anthropic 多 agent 15× token
