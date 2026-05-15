#!/usr/bin/env bash
# 启动本地调试 Chrome + gost SOCKS5 代理转发
#
# 用法：
#   ./scripts/start-local-chrome.sh           # 默认参数启动
#   PORT=9224 ./scripts/start-local-chrome.sh # 覆盖调试端口
#
# 说明：
# - gost 在 127.0.0.1:1080 起一个本地 SOCKS5 端口，转发到上游 hassium 代理
# - Chrome 用独立 user-data-dir，开启 CDP 远程调试，整个浏览器走本地 SOCKS5
# - 脚本退出时会一并杀掉 gost
set -euo pipefail

# ====== 可调参数 ======
GOST_LOCAL="${GOST_LOCAL:-socks5://127.0.0.1:1080}"
GOST_UPSTREAM="${GOST_UPSTREAM:-socks5://hassium:hassium@172.16.1.96:5129}"

CHROME_BIN="${CHROME_BIN:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
PORT="${PORT:-9223}"
ADDR="${ADDR:-0.0.0.0}"
USER_DATA_DIR="${USER_DATA_DIR:-/tmp/playwright-chrome-data}"
LANG_TAG="${LANG_TAG:-en-US}"
PROXY_SERVER="${PROXY_SERVER:-socks5://127.0.0.1:1080}"
PROXY_BYPASS="${PROXY_BYPASS:-localhost;127.0.0.1;<local>}"

# ====== 前置检查 ======
if ! command -v gost >/dev/null 2>&1; then
  echo "[start-local-chrome] gost not found in PATH; install via 'brew install gost'" >&2
  exit 1
fi
if [[ ! -x "$CHROME_BIN" ]]; then
  echo "[start-local-chrome] Chrome not found at: $CHROME_BIN" >&2
  exit 1
fi

mkdir -p "$USER_DATA_DIR"

# ====== 启动 gost（后台） ======
echo "[start-local-chrome] starting gost: $GOST_LOCAL -F $GOST_UPSTREAM"
gost -L "$GOST_LOCAL" -F "$GOST_UPSTREAM" >/tmp/gost.log 2>&1 &
GOST_PID=$!

cleanup() {
  echo
  echo "[start-local-chrome] cleaning up gost (pid=$GOST_PID)"
  kill "$GOST_PID" 2>/dev/null || true
  wait "$GOST_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# 等 gost 起来（最长 5s）
for _ in $(seq 1 25); do
  if lsof -iTCP:1080 -sTCP:LISTEN -n -P >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done
if ! lsof -iTCP:1080 -sTCP:LISTEN -n -P >/dev/null 2>&1; then
  echo "[start-local-chrome] gost did not start listening on 1080; see /tmp/gost.log" >&2
  exit 1
fi
echo "[start-local-chrome] gost listening on 127.0.0.1:1080 (log: /tmp/gost.log)"

# ====== 启动 Chrome（前台，关闭即退出） ======
echo "[start-local-chrome] launching Chrome with CDP on $ADDR:$PORT (data-dir: $USER_DATA_DIR)"
"$CHROME_BIN" \
  --remote-debugging-address="$ADDR" \
  --remote-debugging-port="$PORT" \
  --user-data-dir="$USER_DATA_DIR" \
  --lang="$LANG_TAG" \
  --accept-lang="$LANG_TAG" \
  --proxy-server="$PROXY_SERVER" \
  --proxy-bypass-list="$PROXY_BYPASS"
