#!/usr/bin/env python3
"""
hand_tracker — 天井 Pi カメラで「素手」を検出し、パー/グーを分類して、
ハブへ positions / shake を送る（手すくいモード）。

MediaPipe は 32bit Pi 4 で使えないため、古典的 OpenCV で検出する:
  カメラ frame --H(calib)--> プール平面へ平面化(480x270)
  --MOG2 背景差分(+任意で肌色融合)--> 手ブロブ
  --distanceTransform--> 手のひら中心 + 内接円半径 R（腕の重心ズレ対策）
  --リング判定(主) + 凸包欠陥の指カウント(補助)--> パー(OPEN)/グー(CLOSED)
  OPEN→CLOSED の確定エッジ = 「にぎった」 → {"type":"shake","markerId":"hand"}

パー/グーの主信号は「リング判定」: 掌中心の半径 ring_k*R の円周上でマスクの
被覆角と弧の本数を測る。グーは腕の弧だけ（被覆角小）、パーは掌・指の弧が加わる
（被覆角大 or 弧が多い）。シルエット外形しか見ないので、天井カメラで手の甲側
から見ても成立する（指の谷＝凸包欠陥は俯瞰ではほぼ写らないため補助に格下げ）。

projector.js は positions の未知 id を自動登録するので、
"hand" という 1 台の疑似 phone として振る舞えばハブ/プロジェクタは無改造で済む。

使い方（Pi 上、server/main.py と同じホストで）:
  python3 server/hand_tracker.py
環境変数:
  HUB_URL(既定 ws://localhost:8080/ws)  CAMERA(picam|cv:0)  FPS(既定 15)
  CALIB=identity  … calib.json を使わずカメラ全面=プールとみなす（Mac 試験用）
  FLIP=1         … 映像を左右反転（自分に向いた Web カメラで手の動きを直感に合わせる）
  DEBUG=1        … ポート 8090 で MJPEG デバッグストリームを配信
  DEBUG_SAVE=1   … config/debug/ に 2 秒ごと注釈付き JPEG を保存
Mac での一発起動: scripts/dev_webcam.sh（ハブ+トラッカー+ブラウザ）
チューニングは config/hand.json（初回起動で自動生成、2 秒ごとホットリロード）。
"""
from __future__ import annotations

import os
import ssl
import json
import math
import time
import asyncio
import pathlib

import cv2
import numpy as np
import aiohttp
from aiohttp import web

from camera import open_camera

HERE = pathlib.Path(__file__).resolve().parent
CALIB_PATH = HERE / "config" / "calib.json"
HAND_CFG_PATH = HERE / "config" / "hand.json"
DEBUG_DIR = HERE / "config" / "debug"

HUB_URL = os.environ.get("HUB_URL", "ws://localhost:8080/ws")
FPS = float(os.environ.get("FPS", "15"))
FLIP = os.environ.get("FLIP", "") == "1"
DEBUG = os.environ.get("DEBUG", "") == "1"
DEBUG_SAVE = os.environ.get("DEBUG_SAVE", "") == "1"
DEBUG_PORT = int(os.environ.get("DEBUG_PORT", "8090"))
POOL_W, POOL_H = 960, 540

DEFAULT_CFG = {
    # 平面化解像度（プール 960x540 の 1/2）
    "rect_w": 480, "rect_h": 270,
    # 前景マスクの作り方: "bg"(背景差分のみ・既定) | "skin" | "and" | "or"
    # 投影される金魚がオレンジ=肌色相なので、肌色を主信号にしないこと。
    "fuse_mode": "bg",
    "bg_history": 300, "bg_var_threshold": 40, "bg_detect_shadows": True, "use_shadow_px": False,
    "skin_cr": [133, 180], "skin_cb": [77, 133],
    # モルフォロジーは弱め（強い close/dilate は指の隙間を潰し、パー検出を殺す）
    "morph_open": 3, "morph_close": 5, "morph_dilate": 3,
    # 手ブロブの採用条件（腕は必ず画面端を跨ぐ / 全面フラッシュは面積上限で棄却）
    "min_area": 3500, "max_area_ratio": 0.5, "require_border_touch": True, "border_margin": 8,
    # 手のひら内接円半径の許容範囲（px, rect 座標系）
    "palm_r_min": 16, "palm_r_max": 75, "palm_crop_k": 3.0,
    # リング判定（パー/グーの主信号・俯瞰＝手の甲側でも成立）:
    #   掌中心の半径 ring_k*R 円周上のマスク被覆角(deg)と弧の本数で判定する
    #   パー: 被覆角 >= open_ring_deg または 弧 >= ring_min_arcs_open（指を開いた場合）
    #   グー: 被覆角 <= closed_ring_deg（腕の弧だけ）
    #   （目安: グー=腕のみ 40〜70°、指閉じパー 100〜130°、指開きパー 130°+ で弧多数）
    "ring_k": 1.7, "open_ring_deg": 100, "closed_ring_deg": 75, "ring_min_arcs_open": 3,
    # 指カウント（凸包欠陥・補助信号）: 深さ > defect_depth_k*R かつ 谷の角度 < defect_angle_max_deg
    "defect_depth_k": 0.25, "defect_angle_max_deg": 100,
    "open_min_fingers": 2, "closed_max_fingers": 0,
    # 状態確定・喪失
    "stable_frames": 3, "lost_frames": 4,
    "ema_alpha": 0.5, "grab_cooldown_sec": 0.8, "lock_ae": True,
}

OPEN, CLOSED = "open", "closed"


# ---------------- 設定（ホットリロード） ----------------

class HandConfig:
    def __init__(self):
        self.data = dict(DEFAULT_CFG)
        self._mtime = 0.0
        self._last_check = 0.0
        HAND_CFG_PATH.parent.mkdir(parents=True, exist_ok=True)
        if not HAND_CFG_PATH.exists():
            HAND_CFG_PATH.write_text(
                json.dumps(DEFAULT_CFG, indent=2, ensure_ascii=False), encoding="utf-8")
            print(f"[hand] 既定設定を書き出した: {HAND_CFG_PATH}")
        self._reload()

    def _reload(self):
        try:
            self._mtime = HAND_CFG_PATH.stat().st_mtime
            loaded = json.loads(HAND_CFG_PATH.read_text(encoding="utf-8"))
            self.data = {**DEFAULT_CFG, **loaded}
            if "ring_k" not in loaded:
                print("[hand] 注意: hand.json がリング判定導入前の形式です。新キーは既定値で"
                      "補完しますが、古い morph_close/morph_dilate が残っていると指の隙間が"
                      "潰れます。config/hand.json を削除して再生成するのを推奨します。")
        except Exception as e:
            print(f"[hand] hand.json 読込失敗（前の値を維持）: {e}")

    def poll(self):
        """2 秒ごとに mtime を見て変更があれば再読込。"""
        now = time.monotonic()
        if now - self._last_check < 2.0:
            return
        self._last_check = now
        try:
            m = HAND_CFG_PATH.stat().st_mtime
        except FileNotFoundError:
            return
        if m != self._mtime:
            self._reload()
            print("[hand] hand.json をリロードした")

    def __getitem__(self, key):
        return self.data[key]


# ---------------- キャリブレーション ----------------

def load_homography() -> np.ndarray | None:
    """camera px -> pool(960x540) のホモグラフィ。CALIB=identity なら None（遅延生成）。"""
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


# ---------------- 手検出 ----------------

class HandDetector:
    """1 フレーム処理して {visible, x, y, open, grab} を返す（プール座標系 960x540）。"""

    def __init__(self, cfg: HandConfig, H: np.ndarray | None):
        self.cfg = cfg
        self.H = H  # None のときは最初のフレームで identity を作る
        self.bg = None
        self._bg_params = None
        self.smooth: tuple[float, float] | None = None
        self.hand_last_frame = False
        self.lost_count = 0
        # パー/グー状態機械
        self.state: str | None = None      # 確定状態
        self.raw_prev: str | None = None   # デバウンス中の候補
        self.raw_count = 0
        self.last_grab_t = 0.0
        # デバッグ用
        self.debug_jpeg: bytes | None = None
        self.last_info = ""

    # --- 部品 ---

    def _ensure_bg(self):
        """MOG2 を（パラメータ変更時も）作り直す。"""
        c = self.cfg
        params = (c["bg_history"], c["bg_var_threshold"], c["bg_detect_shadows"])
        if self.bg is None or params != self._bg_params:
            self.bg = cv2.createBackgroundSubtractorMOG2(
                history=int(params[0]), varThreshold=float(params[1]),
                detectShadows=bool(params[2]))
            self._bg_params = params

    def _rectify(self, frame):
        c = self.cfg
        rw, rh = int(c["rect_w"]), int(c["rect_h"])
        if self.H is None:
            h, w = frame.shape[:2]
            self.H = identity_homography(w, h)
            print(f"[hand] CALIB=identity: カメラ {w}x{h} 全面をプールとみなす")
        S = np.diag([rw / POOL_W, rh / POOL_H, 1.0])
        M = S @ self.H
        return cv2.warpPerspective(frame, M, (rw, rh))

    def _foreground(self, rect):
        c = self.cfg
        self._ensure_bg()
        # 手が居る間は学習を止める（静止した手が背景に吸収されるのを防ぐ）
        lr = 0.0 if self.hand_last_frame else -1.0
        fg = self.bg.apply(rect, learningRate=lr)
        if c["bg_detect_shadows"] and not c["use_shadow_px"]:
            _, fg = cv2.threshold(fg, 200, 255, cv2.THRESH_BINARY)  # 影(127)を捨てる
        else:
            _, fg = cv2.threshold(fg, 100, 255, cv2.THRESH_BINARY)
        return fg

    def _skin(self, rect):
        c = self.cfg
        ycrcb = cv2.cvtColor(rect, cv2.COLOR_BGR2YCrCb)
        lo = np.array([0, c["skin_cr"][0], c["skin_cb"][0]], dtype=np.uint8)
        hi = np.array([255, c["skin_cr"][1], c["skin_cb"][1]], dtype=np.uint8)
        return cv2.inRange(ycrcb, lo, hi)

    def _mask(self, rect):
        c = self.cfg
        mode = c["fuse_mode"]
        if mode == "skin":
            mask = self._skin(rect)
        elif mode in ("and", "or"):
            fg, sk = self._foreground(rect), self._skin(rect)
            mask = cv2.bitwise_and(fg, sk) if mode == "and" else cv2.bitwise_or(fg, sk)
        else:  # "bg"（既定）
            mask = self._foreground(rect)
        k = lambda n: cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (n, n))
        if c["morph_open"] > 1:
            mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, k(int(c["morph_open"])))
        if c["morph_close"] > 1:
            mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, k(int(c["morph_close"])), iterations=2)
        if c["morph_dilate"] > 1:
            mask = cv2.dilate(mask, k(int(c["morph_dilate"])))
        return mask

    def _candidate(self, mask):
        """採用条件を満たす最大ブロブの輪郭を返す（無ければ None）。"""
        c = self.cfg
        rw, rh = mask.shape[1], mask.shape[0]
        contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        best, best_area = None, 0.0
        for cnt in contours:
            area = cv2.contourArea(cnt)
            if area < float(c["min_area"]) or area > float(c["max_area_ratio"]) * rw * rh:
                continue
            if c["require_border_touch"]:
                x, y, w, h = cv2.boundingRect(cnt)
                m = int(c["border_margin"])
                if not (x <= m or y <= m or x + w >= rw - m or y + h >= rh - m):
                    continue  # 腕はプール縁を跨ぐはず。端に触れないブロブは投影物の誤検出
            if area > best_area:
                best, best_area = cnt, area
        return best

    def _palm(self, mask, contour):
        """distanceTransform で手のひら中心と内接円半径 R を求める。"""
        c = self.cfg
        blob = np.zeros(mask.shape, dtype=np.uint8)
        cv2.drawContours(blob, [contour], -1, 255, thickness=-1)
        dist = cv2.distanceTransform(blob, cv2.DIST_L2, 3)
        _, r, _, center = cv2.minMaxLoc(dist)
        if not (float(c["palm_r_min"]) <= r <= float(c["palm_r_max"])):
            return None  # 細い腕だけ / 巨大な照明ムラなどを棄却
        return blob, center, float(r)

    def _ring(self, blob, center, r):
        """掌中心の半径 ring_k*R 円周上のマスク被覆角(deg)・弧の本数・ON 点列を返す。

        シルエット外形だけを見るので俯瞰（手の甲側）でも成立する主信号:
        グーは腕の弧だけが残り被覆角が小さく、パーは掌・指の弧が加わって大きくなる。
        指を開いたパーは弧が複数本に分かれる。
        """
        c = self.cfg
        h, w = blob.shape
        radius = max(2.0, float(c["ring_k"]) * r)
        n = 120  # 3° 刻み
        angles = np.arange(n) * (2.0 * math.pi / n)
        xs = np.rint(center[0] + radius * np.cos(angles)).astype(int)
        ys = np.rint(center[1] + radius * np.sin(angles)).astype(int)
        inside = (xs >= 0) & (xs < w) & (ys >= 0) & (ys < h)
        if not inside.any():
            return 0.0, 0, []
        on = np.zeros(n, dtype=bool)
        on[inside] = blob[ys[inside], xs[inside]] > 0
        # 画面外にはみ出した分はサンプル数で正規化（端でも被覆「率」が変わらないように）
        coverage = 360.0 * float(np.count_nonzero(on)) / float(np.count_nonzero(inside))
        # 弧の本数（円環一周。2 サンプル未満のノイズ弧は数えない）
        arcs = 0
        if on.all():
            arcs = 1
        elif on.any():
            start = int(np.argmin(on))  # OFF の位置から一周すれば弧が分断されない
            run = 0
            for i in range(n):
                if on[(start + i) % n]:
                    run += 1
                else:
                    if run >= 2:
                        arcs += 1
                    run = 0
            if run >= 2:
                arcs += 1
        pts = [(int(x), int(y)) for x, y, o in zip(xs, ys, on) if o]
        return coverage, arcs, pts

    def _fingers(self, blob, center, r):
        """凸包欠陥で指の谷を数える（補助信号。俯瞰では谷が写らず 0 になりがち）。"""
        c = self.cfg
        local = np.zeros(blob.shape, dtype=np.uint8)
        cv2.circle(local, center, int(float(c["palm_crop_k"]) * r), 255, thickness=-1)
        local = cv2.bitwise_and(blob, local)
        contours, _ = cv2.findContours(local, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        if not contours:
            return 0, []
        cnt = max(contours, key=cv2.contourArea)
        if len(cnt) < 5:
            return 0, []
        try:
            hull = cv2.convexHull(cnt, returnPoints=False)
            if hull is None or len(hull) < 3:
                return 0, []
            defects = cv2.convexityDefects(cnt, hull)
        except cv2.error:
            return 0, []
        fingers, points = 0, []
        if defects is not None:
            for s, e, f, depth in np.asarray(defects).reshape(-1, 4):
                d = depth / 256.0
                if d < float(c["defect_depth_k"]) * r:
                    continue
                ps, pe, pf = cnt[s][0], cnt[e][0], cnt[f][0]
                a = np.hypot(*(ps - pf)); b = np.hypot(*(pe - pf))
                if a < 1 or b < 1:
                    continue
                cosang = float((ps - pf) @ (pe - pf)) / (a * b)
                ang = math.degrees(math.acos(max(-1.0, min(1.0, cosang))))
                if ang < float(c["defect_angle_max_deg"]):
                    fingers += 1
                    points.append(tuple(pf))
        return fingers, points

    def _classify(self, blob, center, r):
        """リング判定（主）+ 指カウント（補助）でパー/グーの生分類を返す（判定不能は None）。"""
        c = self.cfg
        ring_deg, arcs, ring_pts = self._ring(blob, center, r)
        fingers, defect_pts = self._fingers(blob, center, r)
        if (ring_deg >= float(c["open_ring_deg"])
                or arcs >= int(c["ring_min_arcs_open"])
                or fingers >= int(c["open_min_fingers"])):
            raw = OPEN
        elif ring_deg <= float(c["closed_ring_deg"]) and fingers <= int(c["closed_max_fingers"]):
            raw = CLOSED
        else:
            raw = None  # ヒステリシス帯: 前状態を維持
        return raw, {"ring_deg": ring_deg, "arcs": arcs, "ring_pts": ring_pts,
                     "fingers": fingers, "defect_pts": defect_pts}

    def _update_state(self, raw):
        """デバウンス付き状態機械。確定 OPEN→CLOSED エッジで grab=True を返す。"""
        c = self.cfg
        if raw is None:
            self.raw_prev, self.raw_count = None, 0
            return False
        if raw == self.raw_prev:
            self.raw_count += 1
        else:
            self.raw_prev, self.raw_count = raw, 1
        if self.raw_count < int(c["stable_frames"]) or raw == self.state:
            return False
        prev, self.state = self.state, raw
        if prev == OPEN and raw == CLOSED:
            now = time.monotonic()
            if now - self.last_grab_t >= float(c["grab_cooldown_sec"]):
                self.last_grab_t = now
                return True
        return False

    def _reset_hand(self):
        self.smooth = None
        self.state = None
        self.raw_prev, self.raw_count = None, 0

    # --- 本体 ---

    def process(self, frame) -> dict:
        c = self.cfg
        if FLIP:
            frame = cv2.flip(frame, 1)
        rect = self._rectify(frame)
        mask = self._mask(rect)
        contour = self._candidate(mask)
        palm = self._palm(mask, contour) if contour is not None else None

        result = {"visible": False, "x": 0.0, "y": 0.0, "open": False, "grab": False}
        cls = {"ring_deg": 0.0, "arcs": 0, "ring_pts": [], "fingers": 0, "defect_pts": []}
        center, r = None, 0.0

        if palm is not None:
            blob, center, r = palm
            raw, cls = self._classify(blob, center, r)
            grab = self._update_state(raw)
            # rect -> pool 座標（固定スケール）
            sx, sy = POOL_W / int(c["rect_w"]), POOL_H / int(c["rect_h"])
            px, py = center[0] * sx, center[1] * sy
            a = float(c["ema_alpha"])
            if self.smooth is not None:
                px = a * px + (1 - a) * self.smooth[0]
                py = a * py + (1 - a) * self.smooth[1]
            self.smooth = (px, py)
            self.hand_last_frame = True
            self.lost_count = 0
            result.update(visible=True, x=px, y=py,
                          open=(self.state != CLOSED), grab=grab)
        else:
            self.lost_count += 1
            if self.lost_count >= int(c["lost_frames"]):
                self.hand_last_frame = False
                self._reset_hand()
            elif self.smooth is not None:
                # 一瞬の取りこぼしは直前位置を維持（visible のまま）
                result.update(visible=True, x=self.smooth[0], y=self.smooth[1],
                              open=(self.state != CLOSED))

        self.last_info = (f"state={self.state or '-'} ring={cls['ring_deg']:.0f}deg "
                          f"arcs={cls['arcs']} fingers={cls['fingers']} "
                          f"r={r:.0f} lost={self.lost_count}")
        if DEBUG or DEBUG_SAVE:
            self._render_debug(rect, mask, contour, center, r, cls)
        return result

    def _render_debug(self, rect, mask, contour, center, r, cls):
        c = self.cfg
        vis = rect.copy()
        if contour is not None:
            cv2.drawContours(vis, [contour], -1, (0, 255, 0), 2)
        if center is not None:
            cv2.circle(vis, center, int(r), (0, 200, 255), 2)
            # リング（判定円）: 灰色の円 + マスク ON の弧を黄色で重ねる
            cv2.circle(vis, center, int(float(c["ring_k"]) * r), (160, 160, 160), 1)
            for p in cls["ring_pts"]:
                cv2.circle(vis, p, 2, (0, 255, 255), -1)
            cv2.circle(vis, center, 3, (0, 0, 255), -1)
        for p in cls["defect_pts"]:
            cv2.circle(vis, p, 4, (255, 0, 255), -1)
        text = (f"{self.state or '-'} ring={cls['ring_deg']:.0f} arcs={cls['arcs']} "
                f"fingers={cls['fingers']} r={r:.0f} "
                f"open>={c['open_ring_deg']} closed<={c['closed_ring_deg']}")
        cv2.putText(vis, text, (8, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 2)
        panel = np.hstack([vis, cv2.cvtColor(mask, cv2.COLOR_GRAY2BGR)])
        ok, buf = cv2.imencode(".jpg", panel, [cv2.IMWRITE_JPEG_QUALITY, 70])
        if ok:
            self.debug_jpeg = buf.tobytes()


# ---------------- デバッグ MJPEG 配信 ----------------

INDEX_HTML = """<!DOCTYPE html>
<html lang="ja"><head><meta charset="UTF-8"><title>hand_tracker debug</title>
<style>body{background:#111;color:#eee;font-family:sans-serif;text-align:center}
img{max-width:100%;image-rendering:pixelated}</style></head>
<body><h3>hand_tracker デバッグ（左: 検出結果 / 右: マスク）</h3>
<img src="/stream"><p>config/hand.json を編集すると 2 秒以内に反映されます。</p></body></html>"""


def start_debug_server(detector: HandDetector):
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
                jpeg = detector.debug_jpeg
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
        print(f"[hand] デバッグストリーム: http://0.0.0.0:{DEBUG_PORT}/")

    return _start()


# ---------------- メインループ ----------------

async def run():
    cfg = HandConfig()
    detector = HandDetector(cfg, load_homography())
    cam = open_camera()
    period = 1.0 / FPS
    warmup_frames = int(FPS * 2)
    frame_count = 0
    ae_locked = False
    last_save = 0.0

    ssl_ctx = None
    if HUB_URL.startswith("wss"):
        ssl_ctx = ssl.create_default_context()
        ssl_ctx.check_hostname = False
        ssl_ctx.verify_mode = ssl.CERT_NONE

    if DEBUG:
        await start_debug_server(detector)
    if DEBUG_SAVE:
        DEBUG_DIR.mkdir(parents=True, exist_ok=True)

    loop = asyncio.get_event_loop()
    print(f"[hand] hub={HUB_URL} fps={FPS} debug={DEBUG}")

    def scan_once():
        frame = cam.read()
        if frame is None:
            return None
        return detector.process(frame)

    try:
        while True:
            try:
                async with aiohttp.ClientSession() as s:
                    async with s.ws_connect(HUB_URL, ssl=ssl_ctx) as ws:
                        await ws.send_json({"type": "join", "role": "tracker"})
                        print("[hand] connected")
                        while True:
                            t0 = time.perf_counter()
                            cfg.poll()
                            res = await loop.run_in_executor(None, scan_once)
                            frame_count += 1
                            if (not ae_locked and cfg["lock_ae"]
                                    and frame_count >= warmup_frames):
                                cam.lock_exposure()
                                ae_locked = True
                                print("[hand] AE/AWB をロックした")
                            if res is not None:
                                phones = ({"hand": {"x": res["x"], "y": res["y"],
                                                    "open": res["open"]}}
                                          if res["visible"] else {})
                                await ws.send_json({"type": "positions", "phones": phones})
                                if res["grab"]:
                                    await ws.send_json({"type": "shake", "markerId": "hand"})
                                    print(f"[hand] grab! {detector.last_info}")
                            if DEBUG_SAVE and time.monotonic() - last_save > 2.0:
                                last_save = time.monotonic()
                                if detector.debug_jpeg:
                                    ts = time.strftime("%H%M%S")
                                    (DEBUG_DIR / f"hand-{ts}.jpg").write_bytes(detector.debug_jpeg)
                            dt = time.perf_counter() - t0
                            await asyncio.sleep(max(0, period - dt))
            except (aiohttp.ClientError, ConnectionError) as e:
                print(f"[hand] 接続断 ({e}) 1s 後に再接続")
                await asyncio.sleep(1)
    finally:
        cam.close()


if __name__ == "__main__":
    try:
        asyncio.run(run())
    except KeyboardInterrupt:
        pass
