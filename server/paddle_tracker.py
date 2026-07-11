#!/usr/bin/env python3
"""
paddle_tracker — 天井 Pi カメラで ArUco マーカー付き卓球ラケット（=ポイ）を追跡し、
ハブへ positions を送る（ラケットすくいモード。tracker.py の後継）。

  camera frame --aruco(DICT_4X4_50)--> id12 マーカー中心(px)
  --H(calib)--> pool(x,y) --ws--> {"type":"positions","phones":{"12":{...}}}

捕獲判定はカメラ側では行わない: projector 側の dwell（金魚の上に
CONFIG.catchOnDwellSec 秒かざすと自動キャッチ）が捕獲のすべて。
このプロセスは位置だけを流す。shake は送らない。

使い方（Pi 上、server/main.py と同じホストで）:
  python3 server/paddle_tracker.py
環境変数:
  HUB_URL(既定 ws://localhost:8080/ws)  CAMERA(picam|cv:0)  FPS(既定 20)
  PADDLE_IDS(既定 "12" カンマ区切りで複数可。ラケット 1 本 = 1 id)
  CALIB=identity … calib.json を使わずカメラ全面=プールとみなす（Mac 試験用）
  FLIP=1         … プール x 座標を鏡像反転（自分向きカメラ用）。
                   画像自体は反転しない（反転すると ArUco が検出不能になるため）
  DEBUG=1        … ポート 8090 で MJPEG デバッグストリームを配信
Mac での一発起動: scripts/dev_webcam.sh（ハブ+トラッカー+ブラウザ）
"""
from __future__ import annotations

import os
import ssl
import json
import time
import asyncio
import pathlib

import cv2
import numpy as np
import aiohttp
from aiohttp import web

from camera import open_camera
from aruco_util import make_detector, centers_by_id, to_gray

HERE = pathlib.Path(__file__).resolve().parent
CALIB_PATH = HERE / "config" / "calib.json"

HUB_URL = os.environ.get("HUB_URL", "ws://localhost:8080/ws")
FPS = float(os.environ.get("FPS", "20"))
FLIP = os.environ.get("FLIP", "") == "1"
DEBUG = os.environ.get("DEBUG", "") == "1"
DEBUG_PORT = int(os.environ.get("DEBUG_PORT", "8090"))
PADDLE_IDS = tuple(
    int(s) for s in os.environ.get("PADDLE_IDS", "12").split(",") if s.strip()
)
POOL_W, POOL_H = 960, 540

EMA_ALPHA = 0.5    # 位置の平滑化（0..1、大きいほど追従が速い）
LOST_FRAMES = 6    # 取りこぼし猶予: この回数までは直前位置で visible 維持
                   # （ラケットの傾き・ブレで一瞬検出が切れても dwell が途切れないように）


def load_homography() -> np.ndarray | None:
    """camera px -> pool(960x540)。CALIB=identity なら None（最初のフレームで生成）。"""
    if os.environ.get("CALIB", "") == "identity":
        return None
    if not CALIB_PATH.exists():
        raise SystemExit(
            f"calib が無い: {CALIB_PATH}\n"
            "先に `python3 server/calibrate.py` を実行してください"
            "（Mac 試験は CALIB=identity で省略可）。")
    data = json.loads(CALIB_PATH.read_text(encoding="utf-8"))
    return np.array(data["homography"], dtype=np.float64)


def identity_homography(frame_w: int, frame_h: int) -> np.ndarray:
    """カメラ全面をプール全面とみなす H（Mac ウェブカメラ試験用）。"""
    src = np.float32([[0, 0], [frame_w, 0], [frame_w, frame_h], [0, frame_h]])
    dst = np.float32([[0, 0], [POOL_W, 0], [POOL_W, POOL_H], [0, POOL_H]])
    return cv2.getPerspectiveTransform(src, dst).astype(np.float64)


def cam_to_pool(H, x, y):
    v = H @ np.array([x, y, 1.0])
    if abs(v[2]) < 1e-9:
        return None
    return float(v[0] / v[2]), float(v[1] / v[2])


class PaddleTracker:
    """1 フレーム処理して positions 用の {id: {x,y,open}} を返す（プール座標系 960x540）。"""

    def __init__(self, H: np.ndarray | None, paddle_ids: tuple[int, ...] = PADDLE_IDS):
        self.H = H  # None のときは最初のフレームで identity を作る
        self.paddle_ids = paddle_ids
        self.detect = make_detector()
        self.smooth: dict[str, tuple[float, float]] = {}
        self.lost: dict[str, int] = {}
        # デバッグ用
        self.debug_jpeg: bytes | None = None
        self.last_info = ""

    def process(self, frame) -> dict[str, dict]:
        if self.H is None:
            h, w = frame.shape[:2]
            self.H = identity_homography(w, h)
            print(f"[paddle] CALIB=identity: カメラ {w}x{h} 全面をプールとみなす")

        # 注意: FLIP でも画像は反転しない（反転画像の ArUco は辞書に無く検出できない）
        corners, ids = self.detect(to_gray(frame))
        centers = centers_by_id(corners, ids)

        out: dict[str, dict] = {}
        for mid, (cx, cy) in centers.items():
            if mid not in self.paddle_ids:
                continue  # 四隅(0-3)・無関係マーカーは無視
            pooled = cam_to_pool(self.H, cx, cy)
            if pooled is None:
                continue
            px, py = pooled
            if FLIP:
                px = POOL_W - px  # 鏡像は座標だけ反転（自分向きカメラで直感に合わせる）
            key = str(mid)
            if key in self.smooth:
                ox, oy = self.smooth[key]
                px = EMA_ALPHA * px + (1 - EMA_ALPHA) * ox
                py = EMA_ALPHA * py + (1 - EMA_ALPHA) * oy
            self.smooth[key] = (px, py)
            self.lost[key] = 0
            out[key] = {"x": px, "y": py, "open": True}

        # 取りこぼし猶予: 一瞬消えても LOST_FRAMES 回までは直前位置で維持
        for key in list(self.smooth):
            if key in out:
                continue
            self.lost[key] = self.lost.get(key, 0) + 1
            if self.lost[key] <= LOST_FRAMES:
                px, py = self.smooth[key]
                out[key] = {"x": px, "y": py, "open": True}
            else:
                del self.smooth[key]
                del self.lost[key]

        self.last_info = " ".join(
            f"id{k}=({v['x']:.0f},{v['y']:.0f}{' lost' if self.lost.get(k) else ''})"
            for k, v in sorted(out.items())) or "no paddle"
        if DEBUG:
            self._render_debug(frame, corners, ids, out)
        return out

    def _render_debug(self, frame, corners, ids, out):
        vis = frame.copy()
        if ids is not None:
            cv2.aruco.drawDetectedMarkers(vis, corners, ids)

        def text(y, s, color):
            # 明るい背景でも読めるよう黒縁取り
            cv2.putText(vis, s, (8, y), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 0, 0), 4)
            cv2.putText(vis, s, (8, y), cv2.FONT_HERSHEY_SIMPLEX, 0.6, color, 2)

        text(22, f"paddle_ids={list(self.paddle_ids)} flip={int(FLIP)}", (255, 255, 255))
        for i, (key, v) in enumerate(sorted(out.items())):
            lost = " (lost)" if self.lost.get(key) else ""
            color = (0, 200, 255) if lost else (0, 255, 0)
            text(48 + 24 * i, f"id{key} pool=({v['x']:.0f},{v['y']:.0f}){lost}", color)
        ok, buf = cv2.imencode(".jpg", vis, [cv2.IMWRITE_JPEG_QUALITY, 70])
        if ok:
            self.debug_jpeg = buf.tobytes()


# ---------------- デバッグ MJPEG 配信 ----------------

INDEX_HTML = """<!DOCTYPE html>
<html lang="ja"><head><meta charset="UTF-8"><title>paddle_tracker debug</title>
<style>body{background:#111;color:#eee;font-family:sans-serif;text-align:center}
img{max-width:100%;image-rendering:pixelated}</style></head>
<body><h3>paddle_tracker デバッグ（ArUco 検出枠とプール座標）</h3>
<img src="/stream"><p>ラケットのマーカー(id12)に緑の枠が出れば追跡できています。</p></body></html>"""


def start_debug_server(tracker: PaddleTracker):
    async def index(_):
        return web.Response(text=INDEX_HTML, content_type="text/html")

    async def stream(request):
        resp = web.StreamResponse(headers={
            "Content-Type": "multipart/x-mixed-replace; boundary=frame",
            "Cache-Control": "no-cache",
        })
        await resp.prepare(request)
        try:
            while True:
                jpeg = tracker.debug_jpeg
                if jpeg:
                    await resp.write(b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + jpeg + b"\r\n")
                await asyncio.sleep(0.1)
        except (ConnectionResetError, asyncio.CancelledError):
            pass
        return resp

    app = web.Application()
    app.router.add_get("/", index)
    app.router.add_get("/stream", stream)
    runner = web.AppRunner(app)

    async def _start():
        await runner.setup()
        site = web.TCPSite(runner, "0.0.0.0", DEBUG_PORT)
        await site.start()
        print(f"[paddle] デバッグストリーム: http://0.0.0.0:{DEBUG_PORT}/")

    return _start()


# ---------------- メインループ ----------------

async def run():
    tracker = PaddleTracker(load_homography())
    cam = open_camera()
    period = 1.0 / FPS

    ssl_ctx = None
    if HUB_URL.startswith("wss"):
        ssl_ctx = ssl.create_default_context()
        ssl_ctx.check_hostname = False
        ssl_ctx.verify_mode = ssl.CERT_NONE  # 自己署名を許容

    if DEBUG:
        await start_debug_server(tracker)

    loop = asyncio.get_event_loop()
    print(f"[paddle] hub={HUB_URL} fps={FPS} ids={list(PADDLE_IDS)} debug={DEBUG}")

    def scan_once():
        frame = cam.read()
        if frame is None:
            return None
        return tracker.process(frame)

    try:
        while True:
            try:
                async with aiohttp.ClientSession() as s:
                    async with s.ws_connect(HUB_URL, ssl=ssl_ctx) as ws:
                        await ws.send_json({"type": "join", "role": "tracker"})
                        print("[paddle] connected")
                        while True:
                            t0 = time.perf_counter()
                            phones = await loop.run_in_executor(None, scan_once)
                            if phones is not None:
                                await ws.send_json({"type": "positions", "phones": phones})
                            dt = time.perf_counter() - t0
                            await asyncio.sleep(max(0, period - dt))
            except (aiohttp.ClientError, ConnectionError) as e:
                print(f"[paddle] 接続断 ({e}) 1s 後に再接続")
                await asyncio.sleep(1)
    finally:
        cam.close()


if __name__ == "__main__":
    try:
        asyncio.run(run())
    except KeyboardInterrupt:
        pass
