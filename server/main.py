#!/usr/bin/env python3
"""
デジタル金魚すくい — ハブ + 静的配信サーバー（1プロセス）

役割:
  - `web/` 以下を静的配信（projector.html / poi.html など）
  - `/ws` の WebSocket ハブ。接続を role で区別してメッセージを中継するだけ
    （ゲームの権威 = projector.html。ここは "土管" に徹する）

メッセージ中継:
  phone     --join/shake-->  hub  --forward-->  projector
  tracker   --positions--->  hub  --forward-->  projector
  projector --state-------->  hub  --route by markerId-->  該当 phone
  *         --control------>  hub  --forward-->  projector

例外的にハブ自身が処理するもの（レシート印刷。receipt.py 参照）:
  projector --result------->  hub  … リザルトをレシート印刷（Pi 直結プリンタ）
  staff     --reprint------>  hub  … 直近リザルトを再印刷（紙詰まり救済）

起動:
  python3 server/main.py                # http://0.0.0.0:8080 (localhost はセキュアなので dev はこれでOK)
  TLS=1 python3 server/main.py          # https/wss（証明書 server/config/{cert.pem,key.pem} が必要）
環境変数:
  HOST(既定 0.0.0.0) PORT(既定 8080) TLS(1でTLS) WEB_DIR(既定 ../web)
  PRINTER_DEVICE(既定 /dev/usb/lp0。存在しない/空なら server/out/ に PNG 保存)
  RECEIPT_FONT(レシート用日本語フォントのパス。既定は自動検出)
"""
from __future__ import annotations

import os
import ssl
import json
import queue
import pathlib
import logging
import threading
from datetime import datetime

from aiohttp import web, WSMsgType

log = logging.getLogger("hub")

# レシート印刷は optional（Pillow が無い環境でもハブは動かす）
try:
    import receipt
    _receipt_err = None
except Exception as e:  # ImportError ほかフォント検出失敗など
    receipt = None
    _receipt_err = e

HERE = pathlib.Path(__file__).resolve().parent
WEB_DIR = pathlib.Path(os.environ.get("WEB_DIR", HERE.parent / "web")).resolve()
CONFIG_DIR = HERE / "config"


class PrintWorker:
    """レシート印刷の直列ワーカー。

    ブロッキングなプリンタ I/O を asyncio ループから隔離しつつ、
    キュー 1 本 + スレッド 1 本で印刷が重ならないようにする。
    印刷失敗はログに残すだけでサーバーは落とさない。
    """

    def __init__(self):
        self.enabled = receipt is not None
        self.last = None            # 直近のリザルト（reprint 用）
        self.q = queue.Queue(maxsize=10)
        if self.enabled:
            threading.Thread(target=self._work, name="receipt-print", daemon=True).start()
        else:
            log.warning("レシート印刷は無効（receipt.py が import 不可: %s）。"
                        "有効化するには: pip install pillow", _receipt_err)

    def submit(self, data: dict):
        if not self.enabled:
            return
        try:
            doc = {
                "player": str(data.get("player") or "").strip(),
                "count": int(data.get("count") or 0),
                "message": str(data.get("message") or ""),
                "timestamp": datetime.now().astimezone().strftime("%Y.%m.%d %H:%M"),
            }
        except (TypeError, ValueError):
            log.error("result メッセージが不正: %r", data)
            return
        self.last = doc
        log.info("レシート印刷キューへ: player=%r count=%d",
                 doc["player"] or "ゲスト", doc["count"])
        self._enqueue(doc)

    def reprint(self):
        if not self.enabled:
            return
        if self.last is None:
            log.warning("再印刷: まだ印刷履歴がありません")
            return
        self._enqueue(self.last)

    def _enqueue(self, doc: dict):
        try:
            self.q.put_nowait(doc)
        except queue.Full:
            log.error("印刷キューが満杯のためスキップ: %s", doc)

    def _work(self):
        while True:
            doc = self.q.get()
            try:
                dest = receipt.output_result(**doc)
                log.info("レシート出力OK -> %s (player=%s count=%d)",
                         dest, doc["player"] or "ゲスト", doc["count"])
            except Exception:
                log.exception("レシート出力に失敗 (player=%s count=%s)",
                              doc.get("player"), doc.get("count"))


class Hub:
    """接続レジストリ + ルーティング。ゲームロジックは持たない。"""

    def __init__(self, printer: PrintWorker):
        self.projectors: set[web.WebSocketResponse] = set()
        self.phones: dict[str, web.WebSocketResponse] = {}
        self.printer = printer

    async def _broadcast_projectors(self, payload: dict):
        dead = []
        for ws in self.projectors:
            if ws.closed:
                dead.append(ws)
                continue
            try:
                await ws.send_json(payload)
            except ConnectionResetError:
                dead.append(ws)
        for ws in dead:
            self.projectors.discard(ws)

    async def handle(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(heartbeat=20)
        await ws.prepare(request)
        role = None
        marker_id = None

        try:
            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    continue
                try:
                    data = json.loads(msg.data)
                except (ValueError, TypeError):
                    continue
                mtype = data.get("type")

                if mtype == "join":
                    role = data.get("role")
                    if role == "projector":
                        self.projectors.add(ws)
                        log.info("projector joined (total=%d)", len(self.projectors))
                        # 既に居る phone を新しい projector に知らせる
                        for mid in list(self.phones.keys()):
                            await ws.send_json({"type": "phone-join", "markerId": mid})
                    elif role == "phone":
                        marker_id = str(data.get("markerId"))
                        self.phones[marker_id] = ws
                        log.info("phone %s joined", marker_id)
                        await self._broadcast_projectors({"type": "phone-join", "markerId": marker_id})
                    # tracker は登録不要（positions を流すだけ）

                elif mtype in ("positions", "shake", "control"):
                    # phone / tracker / スタッフ操作 → projector へ
                    await self._broadcast_projectors(data)

                elif mtype == "state":
                    # projector → 該当 phone へルーティング
                    target = self.phones.get(str(data.get("markerId")))
                    if target is not None and not target.closed:
                        await target.send_json(data)

                elif mtype == "result":
                    # projector → リザルト確定。レシート印刷キューへ
                    self.printer.submit(data)

                elif mtype == "reprint":
                    # staff → 直近リザルトの再印刷（紙詰まり・印刷失敗の救済）
                    self.printer.reprint()
        finally:
            self.projectors.discard(ws)
            if marker_id is not None and self.phones.get(marker_id) is ws:
                del self.phones[marker_id]
                log.info("phone %s left", marker_id)
                await self._broadcast_projectors({"type": "phone-leave", "markerId": marker_id})
        return ws


def build_app() -> web.Application:
    hub = Hub(PrintWorker())
    app = web.Application()
    app.router.add_get("/ws", hub.handle)

    async def index(_request):
        raise web.HTTPFound("/projector.html")

    app.router.add_get("/", index)
    # web/ をそのまま配信（show_index はデバッグ用）
    app.router.add_static("/", WEB_DIR, show_index=True, follow_symlinks=True)
    return app


def build_ssl() -> ssl.SSLContext | None:
    if os.environ.get("TLS") != "1":
        return None
    cert = CONFIG_DIR / "cert.pem"
    key = CONFIG_DIR / "key.pem"
    if not cert.exists() or not key.exists():
        raise SystemExit(
            f"TLS=1 但し証明書が無い: {cert} / {key}\n"
            "生成例: mkdir -p server/config && "
            "openssl req -x509 -newkey rsa:2048 -nodes -days 3650 "
            "-keyout server/config/key.pem -out server/config/cert.pem "
            '-subj "/CN=summer-fes" '
            '-addext "subjectAltName=IP:192.168.x.x,DNS:summer-fes.local"'
        )
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(cert, key)
    return ctx


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", "8080"))
    ssl_ctx = build_ssl()
    scheme = "https" if ssl_ctx else "http"
    log.info("serving %s  ->  %s://%s:%d/  (web=%s)",
             "TLS" if ssl_ctx else "plain", scheme, host, port, WEB_DIR)
    web.run_app(build_app(), host=host, port=port, ssl_context=ssl_ctx)


if __name__ == "__main__":
    main()
