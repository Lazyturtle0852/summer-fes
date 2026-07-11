#!/usr/bin/env python3
"""ArUco マーカー PNG と web/js/aruco-dict.js を再生成する。"""

from __future__ import annotations

import json
import os

import cv2

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MARKER_DIR = os.path.join(ROOT, "web", "assets", "markers")
DICT_JS = os.path.join(ROOT, "web", "js", "aruco-dict.js")

LABELS = {0: "左上", 1: "右上", 2: "右下", 3: "左下"}
# スマホ背面に貼るマーカー（1 台 1 ID）。必要台数に応じて範囲を変える。
PHONE_IDS = range(4, 12)
# 卓球ラケット（ポイ）に貼るマーカー。paddle_tracker.py の PADDLE_IDS と対応。
PADDLE_IDS = (12,)


def _padded(marker_img, px):
    """白い余白（quiet zone）を足す。検出安定と印刷しやすさのため。"""
    import numpy as np
    h, w = marker_img.shape[:2]
    canvas = np.full((h + 2 * px, w + 2 * px), 255, dtype=np.uint8)
    canvas[px:px + h, px:px + w] = marker_img
    return canvas


def main() -> None:
    os.makedirs(MARKER_DIR, exist_ok=True)
    dictionary = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50)

    grids = []
    for mid in range(50):
        img = cv2.aruco.generateImageMarker(dictionary, mid, 6, 1)
        inner = (img[1:5, 1:5] // 255).astype(int).tolist()
        grids.append(inner)

    # 四隅キャリブ用マーカー（id0-3）
    for mid, label in LABELS.items():
        img = cv2.aruco.generateImageMarker(dictionary, mid, 200, 1)
        path = os.path.join(MARKER_DIR, f"aruco-id{mid}-{label}.png")
        cv2.imwrite(path, img)
        print("wrote", path)

    # スマホ背面用マーカー（id>=4）。天井カメラから見えるよう大きめ＋白余白つき。
    for mid in PHONE_IDS:
        img = cv2.aruco.generateImageMarker(dictionary, mid, 600, 1)
        img = _padded(img, 90)
        path = os.path.join(MARKER_DIR, f"aruco-phone-id{mid}.png")
        cv2.imwrite(path, img)
        print("wrote", path, "(スマホ背面用: 5-7cm 程度で印刷し poi.html?id=%d と対応)" % mid)

    # ラケット（ポイ）用マーカー。天井カメラから見えるよう大きめ＋白余白つき。
    for mid in PADDLE_IDS:
        img = cv2.aruco.generateImageMarker(dictionary, mid, 600, 1)
        img = _padded(img, 90)
        path = os.path.join(MARKER_DIR, f"aruco-paddle-id{mid}.png")
        cv2.imwrite(path, img)
        print("wrote", path, "(ラケット用: ラバー面いっぱい 10cm 程度で印刷して貼る)")

    with open(DICT_JS, "w", encoding="utf-8") as f:
        f.write("/** Auto-generated DICT_4X4_50 inner 4x4 grids */\n")
        f.write("export const ARUCO_DICT_4X4_50 = ")
        json.dump(grids, f)
        f.write(";\n")
    print("wrote", DICT_JS)


if __name__ == "__main__":
    main()
