"""cv2.aruco の新旧 API 差を吸収する薄いラッパ（DICT_4X4_50 固定）。

- OpenCV 4.7+ : cv2.aruco.ArucoDetector クラス
- それ以前     : cv2.aruco.detectMarkers(...) 関数

コーナー用マーカー = id 0..3、スマホ用 = id >= 4（既存 web 側の割当と一致）。
"""
from __future__ import annotations

import numpy as np
import cv2

CORNER_IDS = (0, 1, 2, 3)  # 0=左上 1=右上 2=右下 3=左下


def make_detector():
    dictionary = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50)
    if hasattr(cv2.aruco, "ArucoDetector"):
        params = cv2.aruco.DetectorParameters()
        detector = cv2.aruco.ArucoDetector(dictionary, params)

        def detect(gray):
            corners, ids, _ = detector.detectMarkers(gray)
            return corners, ids
    else:  # 旧 API
        params = cv2.aruco.DetectorParameters_create()

        def detect(gray):
            corners, ids, _ = cv2.aruco.detectMarkers(gray, dictionary, parameters=params)
            return corners, ids

    return detect


def centers_by_id(corners, ids) -> dict[int, tuple[float, float]]:
    """detectMarkers の結果を {id: (cx, cy)} に。cx,cy はカメラ画素座標。"""
    out: dict[int, tuple[float, float]] = {}
    if ids is None:
        return out
    for c, i in zip(corners, ids.flatten()):
        pts = c.reshape(-1, 2)
        out[int(i)] = (float(pts[:, 0].mean()), float(pts[:, 1].mean()))
    return out


def to_gray(frame_bgr):
    return cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY)
