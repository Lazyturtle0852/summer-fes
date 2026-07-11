#!/usr/bin/env python3
"""
金魚すくいリザルトレシート — 58mm(384px) サーマルプリンタ出力。

レンダリング: Pillow の 1-bit 384px 画像（金魚アイコンの池つきリザルト）
印刷:         ESC/POS ラスタ (GS v 0) を手組みして /dev/usb/lp0 へ直接 write
              （カーネル usblp ドライバ任せ。python-escpos などの追加ライブラリ不要）
フォールバック: PRINTER_DEVICE が空 or 存在しないときは PNG を server/out/ に保存
              （Mac 開発・プリンタ未接続時の確認用）

環境変数:
  PRINTER_DEVICE  プリンタのデバイスパス（既定 /dev/usb/lp0。"" で常に PNG 保存）
  RECEIPT_FONT    日本語 TrueType フォントのパス（既定は下の候補から自動検出）

単体テスト:
  python3 server/receipt.py --player えーえす --count 5     # server/out/ に PNG
  python3 server/receipt.py --count 3 --print               # 実機プリンタへ
"""

from __future__ import print_function

import argparse
import os
from datetime import datetime

from PIL import Image, ImageDraw, ImageFont


WIDTH = 384
MAX_HEIGHT = 2500
MARGIN_X = 18
TOP_MARGIN = 16
BOTTOM_MARGIN = 14
MAX_COUNT = 20

HERE = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.join(HERE, "out")


def _font_path():
    env = os.environ.get("RECEIPT_FONT")
    if env:
        return env
    candidates = [
        "/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf",
        "/usr/share/fonts/truetype/fonts-japanese-gothic.ttf",
        "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf",
        "/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc",
    ]
    for path in candidates:
        if os.path.exists(path):
            return path
    raise RuntimeError(
        "日本語フォントが見つかりません。RECEIPT_FONT で指定するか "
        "sudo apt install -y fonts-ipafont-gothic"
    )


def _font(path, size):
    return ImageFont.truetype(path, size)


def _text_size(draw, text, font):
    box = draw.textbbox((0, 0), text, font=font)
    return box[2] - box[0], max(1, box[3] - box[1])


def _center_text(draw, y, text, font, gap=8):
    w, h = _text_size(draw, text, font)
    x = max(MARGIN_X, (WIDTH - w) // 2)
    draw.text((x, y), text, font=font, fill=0)
    return y + h + gap


def _strip_unprintable(text):
    """IPA ゴシックに無い絵文字などを落とす（レシートで豆腐にならないように）。"""
    drop = (
        (0x1F000, 0x1FFFF),  # 絵文字ブロック全般
        (0x2600, 0x27BF),    # ☀〜➿ (Dingbats 含む。✨ など)
        (0x2B00, 0x2BFF),    # ⬀〜⯿ (⭐ など)
        (0xFE00, 0xFE0F),    # 異体字セレクタ
        (0x200D, 0x200D),    # ZWJ
    )
    out = []
    for ch in text:
        cp = ord(ch)
        if any(lo <= cp <= hi for lo, hi in drop):
            continue
        out.append(ch)
    return "".join(out).strip()


# _draw_pond / _rule 用の小さいフォント（render 時にセットされる）
_scratch_font = None


def _draw_goldfish(draw, cx, cy, scale=1.0, flip=False):
    """1-bit の金魚アイコンを (cx, cy) 中心に描く。"""
    s = scale
    direction = -1 if flip else 1

    def px(x, y):
        return (int(round(cx + direction * x * s)), int(round(cy + y * s)))

    # 胴体
    body = [px(-10, -7), px(8, -8), px(14, 0), px(8, 8), px(-10, 7), px(-14, 0)]
    draw.polygon(body, outline=0, fill=0)
    # 目（白抜き→瞳）
    ex, ey = px(-8, -1)
    draw.ellipse([ex - 3, ey - 3, ex + 3, ey + 3], fill=1, outline=0)
    draw.ellipse([ex - 1, ey - 1, ex + 1, ey + 1], fill=0)
    # 尾びれ
    tail = [px(12, 0), px(22, -9), px(18, 0), px(22, 9)]
    draw.polygon(tail, outline=0, fill=0)
    # 背びれ・腹びれ
    draw.polygon([px(-2, -7), px(2, -14), px(6, -7)], outline=0, fill=0)
    draw.polygon([px(-2, 7), px(2, 14), px(6, 7)], outline=0, fill=0)


def _pond_layout(count):
    """1..20 匹が 384px に収まる (cols, cell_h, scale) を返す。"""
    if count <= 0:
        return 1, 72, 1.0
    if count <= 4:
        return max(count, 1), 48, 1.25
    if count <= 10:
        return 5, 40, 1.05
    # 11..20
    return 5, 36, 0.92


def _pond_height(count):
    if count <= 0:
        return 72
    cols, cell_h, _scale = _pond_layout(count)
    rows = (count + cols - 1) // cols
    return 14 + rows * cell_h + 10


def _draw_pond(draw, top, count):
    left, right = MARGIN_X, WIDTH - MARGIN_X - 1
    height = _pond_height(count)
    bottom = top + height - 1
    draw.rectangle([left, top, right, bottom], outline=0, width=2)

    if count <= 0:
        msg = "まだ0匹…もう一回！"
        tw, th = _text_size(draw, msg, _scratch_font)
        draw.text(((WIDTH - tw) // 2, top + (height - th) // 2), msg, font=_scratch_font, fill=0)
        return bottom + 1

    cols, cell_h, scale = _pond_layout(count)
    cell_w = (right - left - 8) // cols
    for i in range(count):
        row, col = divmod(i, cols)
        cx = left + 8 + col * cell_w + cell_w // 2
        cy = top + 14 + row * cell_h + cell_h // 2
        _draw_goldfish(draw, cx, cy, scale=scale, flip=(i % 3 == 1))
    return bottom + 1


def render_goldfish_receipt(player, count, message, timestamp=None, font_path=None):
    font_path = font_path or _font_path()
    fonts = {
        "tiny": _font(font_path, 17),
        "body": _font(font_path, 27),
        "title": _font(font_path, 31),
        "score": _font(font_path, 48),
        "message": _font(font_path, 21),
    }
    global _scratch_font
    _scratch_font = fonts["tiny"]

    if timestamp is None:
        timestamp = datetime.now().astimezone().strftime("%Y.%m.%d %H:%M")

    count = max(0, min(MAX_COUNT, int(count)))
    player = _strip_unprintable(player or "ゲスト")[:20] or "ゲスト"
    message = _strip_unprintable(message or "")

    # 高さの見積もり
    pond_h = _pond_height(count)
    msg_lines = [line for line in message.splitlines() if line.strip()] if message else []
    est = (
        TOP_MARGIN
        + 22 + 13   # eyebrow
        + 34 + 8    # title
        + 18 + 14   # subtitle
        + 18 + 10   # meta
        + 18 + 8    # CAUGHT
        + 52 + 12   # score
        + 18 + 10   # rule
        + pond_h + 12
        + 18 + 10   # rule
        + sum(24 for _ in msg_lines) + 12
        + 18
        + BOTTOM_MARGIN
    )
    height = min(MAX_HEIGHT, max(est, 320))

    image = Image.new("1", (WIDTH, height), 1)
    draw = ImageDraw.Draw(image)
    y = TOP_MARGIN

    y = _center_text(draw, y, "NATSUMATSURI / GOLDFISH", fonts["tiny"], gap=10)
    y = _center_text(draw, y, "***", fonts["title"], gap=6)
    y = _center_text(draw, y, "金魚すくい", fonts["title"], gap=6)
    y = _center_text(draw, y, "RESULT RECEIPT", fonts["tiny"], gap=12)
    y = _center_text(draw, y, "*" * 32, fonts["tiny"], gap=10)

    # PLAYER / 日時の行（長い名前は日時と重ならないよう … で切り詰める）
    right = timestamp
    rw, rh = _text_size(draw, right, fonts["tiny"])
    max_left_w = WIDTH - MARGIN_X * 2 - rw - 12
    left = "PLAYER  %s" % player
    if _text_size(draw, left, fonts["tiny"])[0] > max_left_w:
        while player and _text_size(draw, "PLAYER  %s…" % player, fonts["tiny"])[0] > max_left_w:
            player = player[:-1]
        left = "PLAYER  %s…" % player
    lw, lh = _text_size(draw, left, fonts["tiny"])
    draw.text((MARGIN_X, y), left, font=fonts["tiny"], fill=0)
    draw.text((WIDTH - MARGIN_X - rw, y), right, font=fonts["tiny"], fill=0)
    y += max(lh, rh) + 12

    y = _center_text(draw, y, "CAUGHT", fonts["tiny"], gap=4)
    score = "%d匹" % count
    y = _center_text(draw, y, score, fonts["score"], gap=12)
    y = _center_text(draw, y, "-" * 28, fonts["tiny"], gap=10)

    y = _draw_pond(draw, y, count)
    y += 10
    y = _center_text(draw, y, "-" * 28, fonts["tiny"], gap=10)

    if msg_lines:
        for line in msg_lines:
            y = _center_text(draw, y, line, fonts["message"], gap=6)
        y += 4

    y = _center_text(draw, y, "TAKE THEM HOME", fonts["tiny"], gap=0)

    final_h = min(MAX_HEIGHT, y + BOTTOM_MARGIN)
    if final_h < image.height:
        image = image.crop((0, 0, WIDTH, final_h))
    return image


def escpos_raster(image):
    """1-bit 画像 → ESC/POS ラスタ (ESC @ + GS v 0 + MSB-first パック + 送り)。"""
    if image.mode != "1":
        image = image.convert("1")
    width, height = image.size
    if width % 8:
        padded = width + (8 - width % 8)
        canvas = Image.new("1", (padded, height), 1)
        canvas.paste(image, (0, 0))
        image = canvas
        width = padded

    width_bytes = width // 8
    pixels = image.load()
    raster = bytearray()
    for y in range(height):
        for byte_x in range(width_bytes):
            value = 0
            for bit in range(8):
                if pixels[byte_x * 8 + bit, y] == 0:  # 黒画素でビットを立てる
                    value |= 0x80 >> bit
            raster.append(value)

    header = bytes(bytearray([
        0x1B, 0x40,                                     # ESC @  初期化
        0x1D, 0x76, 0x30, 0x00,                         # GS v 0 ラスタビットイメージ
        width_bytes & 0xFF, (width_bytes >> 8) & 0xFF,  # xL xH（幅バイト数）
        height & 0xFF, (height >> 8) & 0xFF,            # yL yH（高さドット数）
    ]))
    # カットコマンドは無し（手切りモデル）。紙送りだけして止める
    footer = bytes(bytearray([0x0A, 0x0A, 0x0A, 0x1B, 0x64, 0x04]))
    return header + bytes(raster) + footer


def default_device():
    return os.environ.get("PRINTER_DEVICE", "/dev/usb/lp0")


def output_result(player, count, message, timestamp=None, device=None):
    """レシートを印刷する。プリンタが無ければ PNG を保存する。出力先パスを返す。"""
    image = render_goldfish_receipt(player, count, message, timestamp)
    if device is None:
        device = default_device()

    if device and os.path.exists(device):
        payload = escpos_raster(image)
        with open(device, "wb") as printer:
            written = printer.write(payload)
            printer.flush()
            if written is not None and written != len(payload):
                raise IOError("プリンタへの書き込みが途中で終了しました: %s" % device)
        return device

    # フォールバック: PNG 保存（開発時 / プリンタ未接続）
    os.makedirs(OUT_DIR, exist_ok=True)
    path = os.path.join(
        OUT_DIR, "receipt-%s.png" % datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    )
    image.save(path, format="PNG", optimize=True)
    return path


def main():
    parser = argparse.ArgumentParser(description="金魚すくいレシートの単体テスト")
    parser.add_argument("--player", default="")
    parser.add_argument("--count", type=int, default=3, help="0..%d" % MAX_COUNT)
    parser.add_argument("--message", default="おうちに連れて帰ろう。\n金魚すくい クリア！")
    parser.add_argument("--print", dest="do_print", action="store_true",
                        help="PRINTER_DEVICE（既定 /dev/usb/lp0）へ実際に印刷する")
    args = parser.parse_args()

    device = default_device() if args.do_print else ""
    dest = output_result(args.player, args.count, args.message, device=device)
    print("output ->", dest)


if __name__ == "__main__":
    main()
