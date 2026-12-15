#!/usr/bin/env bash
# TUI 冒烟：真实终端不好自动化，这里用 script(1) 开一个 pty，喂几步输入，检查输出。
#
# 为什么需要它：TUI「能启动」和「能用」差得远。之前只验到启动，
# 结果一发消息就因为 Loader 构造参数写错崩掉，回答也不显示。
#
# 用法：bash scripts/tui-smoke.sh [工作目录]
set -uo pipefail
DIR="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
OUT=$(mktemp)
fails=0

feed() { sleep "$1"; printf '%s' "$2"; [ -n "${3:-}" ] && printf '\r'; }

( feed 4 '记住口令 PINEAPPLE-31，只回复好' enter
  sleep 18
  printf '/new\r'; sleep 3
  feed 2 '口令是什么？不知道就只回答不知道' enter
  sleep 18
  printf '/exit\r'; sleep 2
) | timeout 90 script -q /dev/null bash -c "cd '$DIR' && myos --inline" > "$OUT" 2>&1

clean() { LC_ALL=C tr '\r' '\n' < "$OUT" | sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g;s/\x1b\][^\x07]*\x07//g'; }

check() { if clean | grep -aq "$1"; then echo "  PASS $2"; else echo "  FAIL $2"; fails=$((fails+1)); fi; }

echo "TUI 冒烟：$DIR"
check 'MYOS ·' '界面上有标题'
check '会话已就绪' '启动就绪'
check '你 ▸ ' '输入被接管并回显'
check "ok" "一轮问答跑完"
check '新会话' '/new 生效'
check '不知道' '/new 之后不记得旧会话'
if clean | grep -aq 'TypeError\|not a function'; then echo "  FAIL 无运行时异常"; fails=$((fails+1)); else echo "  PASS 无运行时异常"; fi

rm -f "$OUT"

# 忙时提交不能吞掉用户输入（2026-12-09 实测：/reload 期间提交 /thinking off，输入直接消失）
BUSY_DIR=$(mktemp -d)
mkdir -p "$BUSY_DIR/.myos/extensions"
cat > "$BUSY_DIR/.myos/extensions/slow.mjs" <<'EXT'
import { writeFileSync } from 'node:fs';
writeFileSync('loading', '');
await new Promise((resolve) => setTimeout(resolve, 900));
export const extension = { name: 'slow-fixture', tools: [] };
EXT
BOUT=$(mktemp)
(
  sleep 4; printf '/reload\r'
  while [ ! -f "$BUSY_DIR/loading" ]; do sleep 0.1; done
  printf '/thinking off\r'; sleep 0.2
  printf '\r'; sleep 3
  printf '/exit\r'; sleep 2
) | timeout 60 script -q /dev/null bash -c "cd '$BUSY_DIR' && myos --inline --approve --no-memory" > "$BOUT" 2>&1

bclean() { LC_ALL=C tr '\r' '\n' < "$BOUT" | sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g;s/\x1b\][^\x07]*\x07//g'; }
if bclean | grep -aq '还在忙上一条'; then echo '  PASS 忙时提交保留输入'; else echo '  FAIL 忙时提交保留输入'; fails=$((fails+1)); fi
if bclean | grep -aq '思考档位已设为 off'; then echo '  PASS 忙后回车能执行'; else echo '  FAIL 忙后回车能执行'; fails=$((fails+1)); fi
rm -rf "$BUSY_DIR" "$BOUT"

# 终端回报 cell size 会触发 TuiMainScreen.invalidate → 自定义组件必须实现 invalidate
RESIZE_DIR=$(mktemp -d); mkdir -p "$RESIZE_DIR/proj"; printf '# t\n' > "$RESIZE_DIR/proj/AGENTS.md"
ROUT=$(mktemp)
(
  sleep 4; printf '\033[8;30;100t'; sleep 2; printf '/exit\r'; sleep 2
) | MYOS_HOME="$RESIZE_DIR/data" HOME="$RESIZE_DIR/home" timeout 30 \
    script -q /dev/null bash -c "cd '$RESIZE_DIR/proj' && myos --no-memory" > "$ROUT" 2>&1
if LC_ALL=C grep -aq '1049h' "$ROUT"; then echo '  PASS 进入全屏（alt screen，可滚动）'; else echo '  FAIL 进入全屏'; fails=$((fails+1)); fi
if LC_ALL=C grep -aq '1049l' "$ROUT"; then echo '  PASS 退出时恢复屏幕'; else echo '  FAIL 退出时恢复屏幕'; fails=$((fails+1)); fi
if LC_ALL=C grep -aq 'invalidate is not a function' "$ROUT"; then echo '  FAIL resize 不崩溃'; fails=$((fails+1)); else echo '  PASS resize 不崩溃'; fi
rm -rf "$RESIZE_DIR" "$ROUT"

# 卡住时能看见耗时、且 Ctrl-C 能中断（没有超时/进度的 agent 看起来和死了一样）
STUCK_DIR=$(mktemp -d); mkdir -p "$STUCK_DIR/proj"; printf '# t\n' > "$STUCK_DIR/proj/AGENTS.md"
SOUT=$(mktemp)
DS_KEY=$(python3 -c "import json,os;print(json.load(open(os.path.expanduser('~/.pi/agent/auth.json')),{}).get('deepseek',{}).get('key',''))" 2>/dev/null)
if [ -z "${DS_KEY:-}" ]; then
  echo '  SKIP 长请求断言（没有 deepseek key：请求会立刻失败，测不到"等待中"）'
else
(
  sleep 4; printf '写一篇 3000 字的文章\r'; sleep 6; printf '\003'; sleep 3; printf '/exit\r'; sleep 2
) | DEEPSEEK_API_KEY="$DS_KEY" MYOS_HOME="$STUCK_DIR/data" HOME="$STUCK_DIR/home" timeout 40 \
    script -q /dev/null bash -c "cd '$STUCK_DIR/proj' && myos --inline --no-memory" > "$SOUT" 2>&1
sclean() { LC_ALL=C tr '\r' '\n' < "$SOUT" | sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g;s/\x1b\][^\x07]*\x07//g'; }
if sclean | grep -aq 'Ctrl-C 可中断'; then echo '  PASS 长请求显示已等待时间'; else echo '  FAIL 长请求显示已等待时间'; fails=$((fails+1)); fi
if sclean | grep -aq '正在收尾'; then echo '  PASS Ctrl-C 能中断长请求'; else echo '  FAIL Ctrl-C 能中断长请求'; fails=$((fails+1)); fi
fi
rm -rf "$STUCK_DIR" "$SOUT"

# /fork 与 /tree 需要会话里真有消息（空会话不能分叉）
FORK_DIR=$(mktemp -d); mkdir -p "$FORK_DIR/proj"; printf '# t\n' > "$FORK_DIR/proj/AGENTS.md"
FOUT=$(mktemp)
if [ -z "${DS_KEY:-}" ]; then
  echo '  SKIP /fork 断言（没有 deepseek key）'
else
(
  sleep 4; printf '只回复 OK\r'; sleep 20
  printf '/btw 刚才我说了什么？一句话\r'; sleep 14
  printf '\x1b'; sleep 1
  printf '/fork\r'; sleep 2
  printf '/tree\r'; sleep 1
  printf '/exit\r'; sleep 2
) | DEEPSEEK_API_KEY="$DS_KEY" MYOS_HOME="$FORK_DIR/data" HOME="$FORK_DIR/home" timeout 70 \
    script -q /dev/null bash -c "cd '$FORK_DIR/proj' && myos --inline --no-memory" > "$FOUT" 2>&1
fclean() { LC_ALL=C tr '\r' '\n' < "$FOUT" | sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g;s/\x1b\][^\x07]*\x07//g'; }
if fclean | grep -aq '已从此处分叉'; then echo '  PASS /fork 分出子会话'; else echo '  FAIL /fork 分出子会话'; fails=$((fails+1)); fi
if fclean | grep -aq '当前'; then echo '  PASS /tree 显示会话树'; else echo '  FAIL /tree 显示会话树'; fails=$((fails+1)); fi
if fclean | grep -aq '旁问'; then echo '  PASS /btw 旁问（不入历史）'; else echo '  FAIL /btw 旁问'; fails=$((fails+1)); fi
fi
rm -rf "$FORK_DIR" "$FOUT"

# 启动时的项目信任询问（Claude Code / pi 的做法）：有受保护资源、没保存过决定时必须问一次
TRUST_DIR=$(mktemp -d)
mkdir -p "$TRUST_DIR/proj/.myos/extensions"
echo 'export const extension = { name: "trust-fixture", tools: [] };' > "$TRUST_DIR/proj/.myos/extensions/x.mjs"
TOUT=$(mktemp)
(
  sleep 4; printf '\r'          # 默认项 = 这次不加载
  sleep 1; printf '/exit\r'; sleep 2
) | MYOS_HOME="$TRUST_DIR/data" HOME="$TRUST_DIR/home" timeout 30 \
    script -q /dev/null bash -c "cd '$TRUST_DIR/proj' && myos --inline --no-memory" > "$TOUT" 2>&1

tclean() { LC_ALL=C tr '\r' '\n' < "$TOUT" | sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g;s/\x1b\][^\x07]*\x07//g'; }
if tclean | grep -aq '要不要加载'; then echo '  PASS 启动询问项目信任'; else echo '  FAIL 启动询问项目信任'; fails=$((fails+1)); fi
if tclean | grep -aq 'myos/extensions'; then echo '  PASS 询问里列出来源'; else echo '  FAIL 询问里列出来源'; fails=$((fails+1)); fi
rm -rf "$TRUST_DIR" "$TOUT"

# 交互习惯（对齐 pi）：状态行、`/` 命令补全、退出时的 resume 提示
HABIT_DIR=$(mktemp -d)
mkdir -p "$HABIT_DIR/proj"; printf '# t\n' > "$HABIT_DIR/proj/AGENTS.md"
HOUT=$(mktemp)
(
  sleep 4
  printf '/new\r'; sleep 1          # 建第二个会话，/resume 才会出列表
  printf '/resume\r'; sleep 1
  printf '\x1b'; sleep 0.6         # 关掉选择器
  printf '/'; sleep 1               # 命令补全
  printf '\x1b'; sleep 0.6
  printf '\x15'; sleep 0.5
  printf '/model\r'; sleep 1        # 模型选择器
  printf '\x1b'; sleep 0.6
  printf '/settings\r'; sleep 0.8
  printf '/hotkeys\r'; sleep 0.8
  printf '/exit\r'; sleep 2
) | MYOS_HOME="$HABIT_DIR/data" HOME="$HABIT_DIR/home" timeout 40 \
    script -q /dev/null bash -c "cd '$HABIT_DIR/proj' && myos --inline --no-memory" > "$HOUT" 2>&1

hclean() { LC_ALL=C tr '\r' '\n' < "$HOUT" | sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g;s/\x1b\][^\x07]*\x07//g'; }
hcheck() { if hclean | grep -aq "$1"; then echo "  PASS $2"; else echo "  FAIL $2"; fails=$((fails+1)); fi; }
hcheck '(auto)' 'footer 显示上下文占用与自动压缩标记'
hcheck 'weak(deepseek-flash)' 'footer 右侧显示模型与档位'
hcheck '切到第 n 个会话\|切到某个会话' '打 / 弹出命令补全'
hcheck 'myos --resume [0-9a-f]\{8\}' '退出时打印 resume 命令（含会话 id）'
hcheck '输入可筛选' '会话选择器可搜索（/resume）'
hcheck '换哪个模型' '/model 打开选择器'
hcheck '当前设置' '/settings 显示设置'
hcheck '快捷键' '/hotkeys 显示键位'
rm -rf "$HABIT_DIR" "$HOUT"

[ "$fails" -eq 0 ] && echo "全部通过" || echo "失败 $fails 项"
exit $((fails > 0))
