# L05 host 承载真实会话

## 验收
1. `myos host "<一句话>"` 起真实 pi 会话并退出
2. 事件流里恰好一条 `run.finished`
3. 至少一条 node 事件，且带真实 usage（input > 0）
