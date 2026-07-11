#!/usr/bin/env python3
"""
paddle_tracker をカメラ無しで検証する合成 ArUco フレームテスト。

  python3 server/test_paddle_tracker.py

検証すること:
  1) id12 マーカーが検出され、プール座標(960x540)へ正しく写像される
  2) 四隅(id0-3)や無関係マーカー(id5)は positions に出ない
  3) マーカーが消えても LOST_FRAMES 回は直前位置で visible 維持 → その後消える
  4) EMA 平滑で座標が一気に飛ばない
  5) FLIP=1 相当で x が鏡像になる（paddle_tracker.FLIP を差し替えて確認）
"""
from __future__ import annotations

import cv2
import numpy as np

import paddle_tracker
from paddle_tracker import PaddleTracker, POOL_W, POOL_H, LOST_FRAMES

W, H = 960, 540  # フレーム=プール比率（identity で座標が一致する）
DICT = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50)


def frame_with_markers(placements):
    """placements: [(marker_id, cx, cy, size_px)] を白背景に貼った BGR フレーム。"""
    img = np.full((H, W), 255, dtype=np.uint8)
    for mid, cx, cy, size in placements:
        marker = cv2.aruco.generateImageMarker(DICT, mid, size, 1)
        x0, y0 = int(cx - size / 2), int(cy - size / 2)
        img[y0:y0 + size, x0:x0 + size] = marker
    return cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)


def main():
    assert paddle_tracker.FLIP is False, "テストは FLIP 無しの環境で実行してください"

    # 1) 検出と写像（identity: フレーム座標=プール座標）
    tr = PaddleTracker(None, paddle_ids=(12,))
    out = tr.process(frame_with_markers([(12, 300, 200, 120)]))
    assert "12" in out, f"id12 が検出されない: {out}"
    p = out["12"]
    assert abs(p["x"] - 300) < 5 and abs(p["y"] - 200) < 5, f"写像がずれている: {p}"
    assert p["open"] is True

    # 2) 四隅・無関係 id は無視（id12 と同居しても id12 だけ通る）
    out = tr.process(frame_with_markers([
        (0, 60, 60, 80), (3, 60, 480, 80), (5, 700, 200, 120), (12, 300, 200, 120),
    ]))
    assert set(out.keys()) == {"12"}, f"id12 以外が混入: {set(out.keys())}"

    # 3) 取りこぼし猶予: 消えても LOST_FRAMES 回は直前位置で維持
    empty = frame_with_markers([])
    for i in range(LOST_FRAMES):
        out = tr.process(empty)
        assert "12" in out, f"猶予 {i + 1}/{LOST_FRAMES} 回目で消えた"
        assert abs(out["12"]["x"] - 300) < 5
    out = tr.process(empty)
    assert out == {}, f"猶予を超えたのに残っている: {out}"

    # 4) EMA: 大きく動かしても 1 フレームでは中間までしか動かない
    tr = PaddleTracker(None, paddle_ids=(12,))
    tr.process(frame_with_markers([(12, 200, 270, 120)]))
    out = tr.process(frame_with_markers([(12, 600, 270, 120)]))
    x = out["12"]["x"]
    assert 350 < x < 450, f"EMA が効いていない（期待 ~400）: {x}"

    # 5) FLIP: プール x だけ鏡像になる（画像は反転しないので検出は生きる）
    paddle_tracker.FLIP = True
    try:
        tr = PaddleTracker(None, paddle_ids=(12,))
        out = tr.process(frame_with_markers([(12, 300, 200, 120)]))
        assert abs(out["12"]["x"] - (POOL_W - 300)) < 5, f"FLIP の x が違う: {out}"
        assert abs(out["12"]["y"] - 200) < 5
    finally:
        paddle_tracker.FLIP = False

    print("OK: 全テスト通過")


if __name__ == "__main__":
    main()
