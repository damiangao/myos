# H10 host → chat / agent 改名

## 验收
1. `myos chat "<msg>"` 默认走 MYOS harness，`--driver pi-cli` 走对照组
2. `src/host/` 改名为 `src/agent/`，`hostOnce` 改名 `runDriver`
3. `--version` 仍在 200ms 内（懒加载，不拖入 durable）
4. 文档不再用「host」指代模式
