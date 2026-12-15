# H02 profile：tier → 模型映射

## 验收
1. 默认 profile 通过校验，strong = claude-opus-5、weak = deepseek-flash
2. judge 与任一 tier 同族时校验失败（防 judge 自我偏好）
3. weak 与 strong 同族时给出提示（防档位差过小、测不出信号）
4. 未配置的 tier 取值时报错，不静默回退
