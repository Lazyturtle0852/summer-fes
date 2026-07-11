#!/usr/bin/env python3
"""
hand_tracker のパー/グー判定をカメラ無しで検証する合成シルエットテスト。

  python3 server/test_hand_classify.py        # assert が全部通れば OK
  python3 server/test_hand_classify.py -v     # 各ポーズの ring/arcs/fingers を表示

ポーズは 3 種:
  open_spread   … 指を開いたパー（正面向きの理想形）
  open_together … 指を閉じたパー（俯瞰＝手の甲側で指の谷が見えない想定）
  fist          … グー（拳 + 腕）
検証すること:
  1) 両方のパーで OPEN が確定する
  2) パー→グーで grab（shake エッジ）がちょうど 1 回出る
  3) グーで OPEN に化けない
"""
from __future__ import annotations

import math
import sys

import cv2
import numpy as np

import hand_tracker
from hand_tracker import HandDetector, OPEN, CLOSED

W, H = 480, 270            # rect と同サイズにして warp を実質恒等にする
BG = (60, 60, 60)
HAND = (200, 190, 180)
CX, CY = 260, 140          # 掌中心
VERBOSE = "-v" in sys.argv


class FakeCfg:
    """hand.json を読まない固定設定（DEFAULT_CFG そのまま）。"""

    def __init__(self, **over):
        self.data = {**hand_tracker.DEFAULT_CFG, **over}

    def poll(self):
        pass

    def __getitem__(self, key):
        return self.data[key]


def bg_frame():
    return np.full((H, W, 3), BG, dtype=np.uint8)


def _arm(img, to_x):
    """左端からの腕（幅 44px）。require_border_touch を満たす。"""
    cv2.rectangle(img, (0, CY - 22), (to_x, CY + 22), HAND, thickness=-1)


def frame_open_spread():
    """指を開いたパー: 掌円 + 放射状の指 5 本。"""
    img = bg_frame()
    _arm(img, CX - 12)
    cv2.circle(img, (CX, CY), 30, HAND, thickness=-1)
    for deg in (-60, -30, 0, 30, 60):
        a = math.radians(deg)
        p0 = (int(CX + 26 * math.cos(a)), int(CY + 26 * math.sin(a)))
        p1 = (int(CX + 88 * math.cos(a)), int(CY + 88 * math.sin(a)))
        cv2.line(img, p0, p1, HAND, thickness=10)
    return img


def frame_open_together():
    """指を閉じたパー（俯瞰想定）: 掌 + 指のスラブ。指の谷・隙間は一切無い。"""
    img = bg_frame()
    _arm(img, CX - 12)
    cv2.circle(img, (CX, CY), 30, HAND, thickness=-1)
    # 掌から指先まで一枚板（中心 +25px, 横 60 x 縦 32 の楕円）
    cv2.ellipse(img, (CX + 25, CY), (60, 32), 0, 0, 360, HAND, thickness=-1)
    return img


def frame_fist():
    """グー: 拳（大きめの円）+ 腕。"""
    img = bg_frame()
    _arm(img, CX - 24)
    cv2.circle(img, (CX, CY), 36, HAND, thickness=-1)
    return img


def new_detector():
    det = HandDetector(FakeCfg(), None)
    for _ in range(60):  # 背景学習
        det.process(bg_frame())
    return det


def feed(det, frame, n):
    """同じフレームを n 回処理し、(最後の result, grab が出た回数) を返す。"""
    grabs = 0
    res = None
    for _ in range(n):
        res = det.process(frame)
        grabs += int(res["grab"])
        if VERBOSE:
            print("   ", det.last_info)
    return res, grabs


def check_pose(name, make_frame, expect_state):
    det = new_detector()
    res, _ = feed(det, make_frame(), 6)
    print(f"[{name}] {det.last_info}")
    assert res["visible"], f"{name}: 手が検出されていない"
    assert det.state == expect_state, \
        f"{name}: state={det.state} (期待: {expect_state})"
    return det


def check_grab(name, open_frame):
    """パー確定 → グーに切り替えて grab がちょうど 1 回出ること。"""
    det = new_detector()
    feed(det, open_frame, 6)
    assert det.state == OPEN, f"{name}: パーが確定しない (state={det.state})"
    res, grabs = feed(det, frame_fist(), 8)
    print(f"[{name}→fist] {det.last_info} grabs={grabs}")
    assert det.state == CLOSED, f"{name}→fist: グーが確定しない (state={det.state})"
    assert grabs == 1, f"{name}→fist: grab 回数={grabs} (期待: 1)"
    assert res["open"] is False


def main():
    check_pose("open_spread", frame_open_spread, OPEN)
    check_pose("open_together", frame_open_together, OPEN)  # 俯瞰想定: 谷・隙間なし
    check_pose("fist", frame_fist, CLOSED)
    check_grab("open_spread", frame_open_spread())
    check_grab("open_together", frame_open_together())
    # グーのまま維持しても grab が増えないこと
    det = new_detector()
    feed(det, frame_open_together(), 6)
    _, g1 = feed(det, frame_fist(), 8)
    _, g2 = feed(det, frame_fist(), 20)
    assert (g1, g2) == (1, 0), f"グー維持中に grab が再発火: {g1}, {g2}"
    # デバッグ描画（:8090 用）がエラーなく生成されること
    hand_tracker.DEBUG = True
    try:
        det = new_detector()
        feed(det, frame_open_spread(), 3)
        assert det.debug_jpeg, "デバッグ JPEG が生成されていない"
        if "--save-debug" in sys.argv:
            path = "/tmp/hand_debug.jpg"
            with open(path, "wb") as f:
                f.write(det.debug_jpeg)
            print("debug jpeg ->", path)
    finally:
        hand_tracker.DEBUG = False
    print("OK: 全テスト通過")


if __name__ == "__main__":
    main()
