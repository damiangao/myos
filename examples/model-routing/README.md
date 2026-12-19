# Pi 模型路由示例

本目录仅为配置说明，不会自动加载，也不会产生真实调用。

- `route/chat` 固定使用 Astra high，`route/code` 固定使用付费 Ember。`route/batch` 仅在闲时使用 DeepSeek，忙时没有可用候选，不会自动排队。
- `route/work-peak-valley` 在上海时间周一至周五 09:00–12:00 和 14:00–18:00 使用付费 Ember。其他时段先选 DeepSeek Flash，可用的后备模型为付费 Ember。示例不含免费候选。
- 用法：把文件复制到 `<agentDir>/model-routing/policy.yaml`，再在 Pi 中加载本仓库的 `src/pi-route/index.ts`（`pi -e`），在 `/model` 里选择 `route/chat`、`route/code`、`route/batch` 或 `route/work-peak-valley`。
- 先在 Pi 中注册对应 provider 和模型，配置凭据。用 `/routes` 检查当前选择及候选跳过的原因。
- Pi 侧没有配额账本：不要写 `limits`/`rpm`/`daily`，它们在 Pi 里不执行，只会在 `/routes` 中提示。

离线验收使用 `tests/fixtures/pi-routing/` 的假 provider 与 `node scripts/pi-routing-smoke.mjs`，不依赖本示例的真实模型。
