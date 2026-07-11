#!/usr/bin/env bash
# Raspberry Pi 本番/リハ起動: ハブ(main.py) + ラケット追跡(paddle_tracker.py) を起動する。
#
# 使い方:
#   scripts/run_pi.sh                # ハブ + トラッカーのみ（投影は手動でブラウザを開く）
#   scripts/run_pi.sh --debug        # + http://<PiのIP>:8090/ に検出デバッグを配信
#   scripts/run_pi.sh --kiosk        # + Chromium キオスクで投影ページも開く
#   scripts/run_pi.sh --debug --kiosk
# 環境変数（任意）: PORT=8080  CAMERA=picam  FPS=15  SWAP_RB=1（色が逆に見えるとき）
set -euo pipefail
cd "$(dirname "$0")/.."

DEBUG_ON=0; KIOSK=0
for a in "$@"; do
  case "$a" in
    --debug) DEBUG_ON=1 ;;
    --kiosk) KIOSK=1 ;;
    *) echo "不明な引数: $a"; exit 1 ;;
  esac
done

PORT="${PORT:-8080}"

if [ ! -f server/config/calib.json ]; then
  echo "server/config/calib.json がありません。"
  echo "四隅マーカー(id0-3)を投影されたプールの四隅に置いて、先にこれを実行:"
  echo "  python3 server/calibrate.py"
  exit 1
fi

trap 'kill 0' EXIT INT TERM

PORT="$PORT" python3 server/main.py &
sleep 1
DEBUG="$DEBUG_ON" HUB_URL="ws://localhost:$PORT/ws" python3 server/paddle_tracker.py &
sleep 2

if [ "$KIOSK" = 1 ]; then
  BROWSER="$(command -v chromium-browser || command -v chromium || true)"
  if [ -n "$BROWSER" ]; then
    "$BROWSER" --kiosk --noerrdialogs --disable-session-crashed-bubble \
      "http://localhost:$PORT/projector.html" &
    echo "キオスク投影を起動（S/R/G キーはこのウィンドウにフォーカスして操作）"
  else
    echo "chromium が見つかりません。手動で http://localhost:$PORT/projector.html を開いてください。"
  fi
fi

IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo
echo "投影ページ: http://localhost:$PORT/projector.html  (S=開始 / R=リセット)"
[ "$DEBUG_ON" = 1 ] && echo "検出デバッグ: http://${IP:-<PiのIP>}:8090/  （ラケットの id12 マーカーに緑枠が出ればOK）"
echo "終了: Ctrl-C"
wait
