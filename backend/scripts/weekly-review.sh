#!/bin/bash
# 每周复盘定时入口 —— launchd 每周日 23:50 调本脚本。
# 职责：确认工作台后端可达 → POST /api/review/weekly（收本周素材 + 派给「自我复盘」AI 写周报）。
# 日志：backend/data/weekly-review.log（追加入；不对就来看这里）。
# 说明：后端端口跟着 dsh web 启动环境走（当前是 3082 加 /workbench 前缀），所以按候选顺序探测。
set -u

DIR="$(cd "$(dirname "$0")/.." && pwd)"   # …/workbench/backend
LOG="$DIR/data/weekly-review.log"
mkdir -p "$DIR/data"
RESP="$(mktemp)"
trap 'rm -f "$RESP"' EXIT

ts() { date '+%Y-%m-%d %H:%M:%S'; }
say() { echo "[$(ts)] $*" >>"$LOG"; }

say "── launchd 触发 ──"

for base in "http://127.0.0.1:3082/workbench" "http://127.0.0.1:3081/workbench" "http://127.0.0.1:3081" "http://127.0.0.1:3080/workbench"; do
  code=$(curl -s -m 30 -X POST "$base/api/review/weekly" \
    -H 'content-type: application/json' -d '{"source":"launchd"}' \
    -w '%{http_code}' -o "$RESP" 2>>"$LOG")
  say "POST $base/api/review/weekly → HTTP $code $(tr -d '\n' <"$RESP" | head -c 300)"
  case "$code" in
    200) say "✓ 派单成功，等「自我复盘」AI 交卷（回执会落在 _共享记忆/_回执/）"; exit 0 ;;
    000|404) continue ;;   # 口不通 / 还跑着旧代码没这个路由 —— 试下一个
  esac
  # 连上了但被拒（引擎未认证 401 / 负载闸 409 / 参数错 400）—— 换端口也一样，直接收工
  say "⛔ 后端拒绝了这个请求（上面是原话），不再试下一个端口"
  exit 1
done

say "⛔ 候选端口全不通 —— dsh web 没在跑？起一下再等下个周日，或手动跑：bash '$0'"
exit 1
