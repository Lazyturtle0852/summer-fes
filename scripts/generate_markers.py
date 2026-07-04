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


def main() -> None:
    os.makedirs(MARKER_DIR, exist_ok=True)
    dictionary = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50)

    grids = []
    for mid in range(50):
        img = cv2.aruco.generateImageMarker(dictionary, mid, 6, 1)
        inner = (img[1:5, 1:5] // 255).astype(int).tolist()
        grids.append(inner)

    for mid, label in LABELS.items():
        img = cv2.aruco.generateImageMarker(dictionary, mid, 200, 1)
        path = os.path.join(MARKER_DIR, f"aruco-id{mid}-{label}.png")
        cv2.imwrite(path, img)
        print("wrote", path)

    with open(DICT_JS, "w", encoding="utf-8") as f:
        f.write("/** Auto-generated DICT_4X4_50 inner 4x4 grids */\n")
        f.write("export const ARUCO_DICT_4X4_50 = ")
        json.dump(grids, f)
        f.write(";\n")
    print("wrote", DICT_JS)


if __name__ == "__main__":
    main()
