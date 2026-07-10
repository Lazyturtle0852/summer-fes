#!/usr/bin/env python3
"""
tracker — 天井 Pi カメラでスマホ背面 ArUco（id>=4）を検出し、
camera->pool ホモグラフィで pool 座標へ変換して、ハブへ positions を送る。

  camera frame --aruco--> 各 phone マーカー中心(px) --H--> pool(x,y)
  --ws--> {"type":"positions","phones":{"4":{"x":..,"y":..}, ...}}

使い方（Pi 上、server/main.py と同じホストで）:
  python3 server/tracker.py
環境変数:
  HUB_URL(既定 ws://localhost:8080/ws)  CAMERA(picam|cv:0)  FPS(既定 20)
先に calibrate.py で config/calib.json を作っておくこと。
"""
from __future__ import annotations

import os
import ssl
import json
import time
import asyncio
import pathlib

import numpy as np
import aiohttp

from camera import open_camera
from aruco_util import make_detector, centers_by_id, to_gray, CORNER_IDS

HERE = pathlib.Path(__file__).resolve().parent
CALIB_PATH = HERE / "config" / "calib.json"

HUB_URL = os.environ.get("HUB_URL", "ws://localhost:8080/ws")
FPS = float(os.environ.get("FPS", "20"))
EMA_ALPHA = 0.5          # 位置の平滑化（0..1、大きいほど追従が速い）
POOL_W, POOL_H = 960, 540


def load_homography() -> np.ndarray:
    if not CALIB_PATH.exists():
        raise SystemExit(f"calib が無い: {CALIB_PATH}\n先に `python3 server/calibrate.py` を実行してください。")
    data = json.loads(CALIB_PATH.read_text(encoding="utf-8"))
    return np.array(data["homography"], dtype=np.float64)


def cam_to_pool(H, x, y):
    v = H @ np.array([x, y, 1.0])
    if abs(v[2]) < 1e-9:
        return None
    return float(v[0] / v[2]), float(v[1] / v[2])


class Tracker:
    def __init__(self):
        self.H = load_homography()
        self.detect = make_detector()
        self.cam = open_camera()
        self.smooth: dict[str, tuple[float, float]] = {}

    def scan_once(self) -> dict[str, dict]:
        """1 フレーム処理して {id: {x,y}} を返す（ブロッキング / executor で回す）。"""
        frame = self.cam.read()
        if frame is None:
            return {}
        corners, ids = self.detect(to_gray(frame))
        centers = centers_by_id(corners, ids)
        out: dict[str, dict] = {}
        for mid, (cx, cy) in centers.items():
            if mid in CORNER_IDS:      # 四隅は位置ではないので除外
                continue
            pooled = cam_to_pool(self.H, cx, cy)
            if pooled is None:
                continue
            px, py = pooled
            key = str(mid)
            if key in self.smooth:
                ox, oy = self.smooth[key]
                px = EMA_ALPHA * px + (1 - EMA_ALPHA) * ox
                py = EMA_ALPHA * py + (1 - EMA_ALPHA) * oy
            self.smooth[key] = (px, py)
            out[key] = {"x": px, "y": py}
        # 見えなくなった id は平滑化状態を捨てる
        for gone in set(self.smooth) - set(out):
            del self.smooth[gone]
        return out

    def close(self):
        self.cam.close()


async def run():
    tracker = Tracker()
    period = 1.0 / FPS
    ssl_ctx = None
    if HUB_URL.startswith("wss"):
        ssl_ctx = ssl.create_default_context()
        ssl_ctx.check_hostname = False
        ssl_ctx.verify_mode = ssl.CERT_NONE  # 自己署名を許容

    loop = asyncio.get_event_loop()
    print(f"[tracker] hub={HUB_URL} fps={FPS}")
    try:
        while True:
            try:
                async with aiohttp.ClientSession() as s:
                    async with s.ws_connect(HUB_URL, ssl=ssl_ctx) as ws:
                        await ws.send_json({"type": "join", "role": "tracker"})
                        print("[tracker] connected")
                        while True:
                            t0 = time.perf_counter()
                            phones = await loop.run_in_executor(None, tracker.scan_once)
                            await ws.send_json({"type": "positions", "phones": phones})
                            dt = time.perf_counter() - t0
                            await asyncio.sleep(max(0, period - dt))
            except (aiohttp.ClientError, ConnectionError) as e:
                print(f"[tracker] 接続断 ({e}) 1s 後に再接続")
                await asyncio.sleep(1)
    finally:
        tracker.close()


if __name__ == "__main__":
    try:
        asyncio.run(run())
    except KeyboardInterrupt:
        pass
