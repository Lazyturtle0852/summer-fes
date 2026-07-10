#!/usr/bin/env bash
# Raspberry Pi 4（32bit Raspberry Pi OS）のセットアップ。Pi 上で 1 回実行する:
#   bash scripts/setup_pi.sh
# 入れるもの: picamera2(apt) / aiohttp・opencv・numpy(pip, piwheels) / chromium
set -euo pipefail

echo "== apt パッケージ =="
sudo apt update
sudo apt install -y python3-picamera2 python3-pip
# 投影用ブラウザ（イメージによりパッケージ名が違う）
sudo apt install -y chromium-browser 2>/dev/null || sudo apt install -y chromium || true

echo "== pip 版 opencv/numpy が必要とする実行時ライブラリ =="
# 入れないと import cv2 が「libopenblas.so.0: cannot open shared object file」等で落ちる
sudo apt install -y libopenblas0 2>/dev/null || sudo apt install -y libopenblas-base || true
sudo apt install -y libgtk-3-0 libopenjp2-7 || true
sudo apt install -y libjpeg62-turbo 2>/dev/null || sudo apt install -y libjpeg62 || true
sudo apt install -y libtiff6 2>/dev/null || sudo apt install -y libtiff5 || true
sudo apt install -y libavcodec-extra libavformat-dev libswscale-dev 2>/dev/null || sudo apt install -y ffmpeg || true

echo "== pip パッケージ（32bit は piwheels からビルド済みが入る） =="
PIP_FLAGS=""
# Bookworm 以降は PEP668 で system pip がブロックされるので明示的に許可
if pip3 install --help 2>/dev/null | grep -q "break-system-packages"; then
  PIP_FLAGS="--break-system-packages"
fi
pip3 install $PIP_FLAGS "aiohttp>=3.9" "opencv-python>=4.8" numpy \
  || { echo "pip の opencv が入らない場合は: sudo apt install -y python3-opencv python3-numpy python3-aiohttp"; exit 1; }

echo "== 動作確認 =="
python3 - <<'EOF'
import sys
try:
    import cv2, numpy, aiohttp
    assert hasattr(cv2, "aruco"), "cv2.aruco が無い（calibrate に必要）"
    print("OK: cv2", cv2.__version__, "/ numpy", numpy.__version__, "/ aiohttp", aiohttp.__version__)
except (ImportError, AssertionError) as e:
    print("!! cv2/numpy/aiohttp の import に失敗:", e)
    print("   共有ライブラリ不足なら: sudo apt install -y libopenblas0 ffmpeg")
    print("   それでもダメなら pip 版をやめて apt 版に切り替える:")
    print("     pip3 uninstall -y opencv-python numpy   # 拒否されたら --break-system-packages")
    print("     sudo apt install -y python3-opencv python3-numpy python3-aiohttp")
    sys.exit(1)
try:
    from picamera2 import Picamera2
    print("OK: picamera2（カメラ接続は run 時に確認）")
except Exception as e:
    print("!! picamera2 が import できません:", e)
    print("   raspi-config で legacy camera が ON だと libcamera が使えません。OFF にしてください。")
EOF

echo
echo "セットアップ完了。次の手順:"
echo "  1) 四隅マーカー(id0-3)を投影の四隅に置いて: python3 server/calibrate.py"
echo "  2) 起動: scripts/run_pi.sh --debug   （調整が済んだら --debug なし + --kiosk）"
