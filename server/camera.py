"""カメラ抽象。picamera2 を優先し、無ければ cv2.VideoCapture にフォールバック。

Raspberry Pi Camera Rev1.3 (OV5647) は libcamera 経由の picamera2 が堅い。
返すフレームは常に BGR ndarray（OpenCV 標準）。
"""
from __future__ import annotations

import os
import cv2


class Camera:
    def read(self):  # -> np.ndarray (BGR) or None
        raise NotImplementedError

    def lock_exposure(self):
        """AE/AWB を固定する（対応カメラのみ）。投影アニメで露出が揺れると背景差分が崩れるため。"""
        pass

    def close(self):
        pass


class PiCamera2(Camera):
    def __init__(self, width, height):
        from picamera2 import Picamera2  # 遅延 import（Pi 以外では無い）
        self.picam = Picamera2()
        cfg = self.picam.create_video_configuration(
            main={"size": (width, height), "format": "RGB888"}
        )
        self.picam.configure(cfg)
        self.picam.start()

    def read(self):
        rgb = self.picam.capture_array()
        # RGB888 -> BGR
        return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)

    def lock_exposure(self):
        try:
            self.picam.set_controls({"AeEnable": False, "AwbEnable": False})
        except Exception as e:
            print(f"[camera] 露出ロック失敗（続行）: {e}")

    def close(self):
        try:
            self.picam.stop()
        except Exception:
            pass


class CvCamera(Camera):
    def __init__(self, index, width, height):
        self.cap = cv2.VideoCapture(index)
        self.cap.set(cv2.CAP_PROP_FRAME_WIDTH, width)
        self.cap.set(cv2.CAP_PROP_FRAME_HEIGHT, height)
        if not self.cap.isOpened():
            raise RuntimeError(f"cv2.VideoCapture({index}) を開けません")

    def read(self):
        ok, frame = self.cap.read()
        return frame if ok else None

    def close(self):
        self.cap.release()


def open_camera(width=1296, height=972) -> Camera:
    """CAMERA=cv:0 で cv2.VideoCapture(0)、既定は picamera2。"""
    spec = os.environ.get("CAMERA", "picam")
    if spec.startswith("cv"):
        index = int(spec.split(":")[1]) if ":" in spec else 0
        return CvCamera(index, width, height)
    try:
        return PiCamera2(width, height)
    except Exception as e:  # picamera2 が無い/使えない → cv フォールバック
        print(f"[camera] picamera2 不可 ({e}) -> cv2.VideoCapture(0) にフォールバック")
        return CvCamera(0, width, height)
