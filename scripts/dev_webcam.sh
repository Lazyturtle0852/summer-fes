#!/usr/bin/env bash
# Mac の Web カメラでラケットすくいをデバッグ起動する一発スクリプト。
#   ハブ(server/main.py) + ラケット追跡(Web カメラ / キャリブ省略 / デバッグ配信) を起動し、
#   投影ページとデバッグストリームをブラウザで開く。Ctrl-C で全部止まる。
#   ラケットの代わりに、印刷した id12 マーカー（web/assets/markers/）か
#   スマホに表示した同マーカーをカメラにかざせば動作確認できる。
#
# 使い方:
#   scripts/dev_webcam.sh
# 環境変数（任意）:
#   PORT=8080     ハブのポート
#   CAMERA=cv:0   カメラ指定（外付けなら cv:1 など）
#   FLIP=1        左右反転（自分向きカメラ用・既定 ON。俯瞰にするなら FLIP=0）
#   PY=python3    使う Python（.venv/venv があれば自動でそちらを優先）
set -euo pipefail
cd "$(dirname "$0")/.."

PY="${PY:-python3}"
for v in .venv venv; do
  [ -x "$v/bin/python" ] && PY="$v/bin/python"
done

if ! "$PY" -c "import cv2, numpy, aiohttp, PIL" 2>/dev/null; then
  echo "依存が足りません。次でインストールしてください:"
  echo "  $PY -m pip install aiohttp opencv-python numpy pillow"
  exit 1
fi

PORT="${PORT:-8080}"

# ポートが既に使われていたら（前回の残骸など）先に案内して止まる
for p in "$PORT" 8090; do
  if lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "ポート $p が使用中です。残っているプロセス:"
    lsof -nP -iTCP:"$p" -sTCP:LISTEN
    echo "止めるには: kill \$(lsof -t -iTCP:$p -sTCP:LISTEN)"
    exit 1
  fi
done

trap 'kill 0' EXIT INT TERM

# Mac にはプリンタが無いので PRINTER_DEVICE 空 → レシートは server/out/ に PNG 保存
PORT="$PORT" PRINTER_DEVICE="${PRINTER_DEVICE:-}" "$PY" server/main.py &
sleep 1
CALIB=identity CAMERA="${CAMERA:-cv:0}" DEBUG=1 FLIP="${FLIP:-1}" \
  HUB_URL="ws://localhost:$PORT/ws" "$PY" server/paddle_tracker.py &
sleep 2

open "http://localhost:$PORT/projector.html" 2>/dev/null || true
open "http://localhost:8090/" 2>/dev/null || true

echo
echo "投影:     http://localhost:$PORT/projector.html  (S=開始 / R=リセット / G=デバッグ捕獲)"
echo "スタッフ: http://localhost:$PORT/staff.html  (名前入力→スタート / 再印刷)"
echo "デバッグ: http://localhost:8090/  (id12 マーカーに緑枠が出れば追跡OK)"
echo "レシート: プリンタ未接続なので server/out/receipt-*.png に保存されます"
echo "ヒント: id12 マーカー（web/assets/markers/aruco-paddle-id12.png を印刷 or スマホ表示）をかざす"
echo "終了: Ctrl-C"
wait
