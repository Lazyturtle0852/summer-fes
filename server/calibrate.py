#!/usr/bin/env python3
"""
設置キャリブレーション（ワンショット）。

四隅に貼った ArUco（id0=左上, 1=右上, 2=右下, 3=左下）をカメラで検出し、
camera(画素) -> pool(960x540 論理) のホモグラフィを求めて config/calib.json に保存する。
tracker.py がこれを読み込み、スマホ背面マーカーの中心を pool 座標へ変換する。

使い方（Pi 上）:
  python3 server/calibrate.py                 # picamera2
  CAMERA=cv:0 python3 server/calibrate.py     # USB/V4L2 カメラ
"""
from __future__ import annotations

import os
import json
import time
import pathlib

import numpy as np
import cv2

from camera import open_camera
from aruco_util import make_detector, centers_by_id, to_gray, CORNER_IDS

HERE = pathlib.Path(__file__).resolve().parent
CONFIG_DIR = HERE / "config"
CALIB_PATH = CONFIG_DIR / "calib.json"

POOL_W, POOL_H = 960, 540
# 四隅 id -> pool 目標座標
DST = {
    0: (0.0, 0.0),
    1: (POOL_W, 0.0),
    2: (POOL_W, POOL_H),
    3: (0.0, POOL_H),
}


def main():
    CONFIG_DIR.mkdir(exist_ok=True)
    detect = make_detector()
    cam = open_camera()
    print("[calib] 四隅マーカー id0-3 を探しています… (Ctrl-C で中断)")

    found = None
    deadline = time.time() + 60
    try:
        while time.time() < deadline:
            frame = cam.read()
            if frame is None:
                continue
            corners, ids = detect(to_gray(frame))
            centers = centers_by_id(corners, ids)
            seen = [i for i in CORNER_IDS if i in centers]
            print(f"\r  検出: {sorted(centers.keys())}  四隅そろい: {len(seen)}/4 ", end="")
            if all(i in centers for i in CORNER_IDS):
                found = centers
                break
    except KeyboardInterrupt:
        pass
    finally:
        cam.close()
    print()

    if not found:
        raise SystemExit("四隅マーカーを検出できませんでした。照明/貼付位置/解像度を確認してください。")

    src = np.array([found[i] for i in CORNER_IDS], dtype=np.float32)
    dst = np.array([DST[i] for i in CORNER_IDS], dtype=np.float32)
    H = cv2.getPerspectiveTransform(src, dst)

    payload = {
        "version": 1,
        "dictionary": "DICT_4X4_50",
        "cornerIds": list(CORNER_IDS),
        "poolSize": [POOL_W, POOL_H],
        "srcPoints": src.tolist(),
        "dstPoints": dst.tolist(),
        "homography": H.tolist(),  # camera(px) -> pool
        "savedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    with open(CALIB_PATH, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    print(f"[calib] 保存: {CALIB_PATH}")
    print("[calib] homography=\n", np.array(payload["homography"]))


if __name__ == "__main__":
    main()
