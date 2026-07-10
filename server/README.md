# server — スマホ=ポイ 方式の実行環境

デジタル金魚すくいを **スマホ=ポイ + 天井 Pi カメラ + プロジェクター** で動かすための
サーバー一式。役割は「視覚（カメラ→座標）」と「中継 + 静的配信」だけで、
ゲームの権威（金魚シミュ・すくい判定）は **投影ページ `web/projector.html`** 側にある。

```
Pi カメラ ─(aruco)→ tracker.py ─(positions)→ [main.py ハブ] ─→ projector.html（Chromium/投影）
                                                   │  └─(state)→ 各スマホ poi.html
スマホ poi.html ─(shake/join)───────────────────→ ┘
```

## 構成ファイル
- `main.py` … HTTP(S) 静的配信 + `/ws` WebSocket ハブ（土管）
- `tracker.py` … Pi カメラ → ArUco(id>=4) → pool 座標 → ハブへ positions
- `calibrate.py` … 四隅 ArUco(id0-3) から camera→pool ホモグラフィを作成 → `config/calib.json`
- `camera.py` / `aruco_util.py` … picamera2/cv2 と aruco 新旧 API の吸収
- `requirements.txt`

## セットアップ
```bash
# Mac（開発） … ハブ+配信だけ動けばよい
pip install aiohttp

# Raspberry Pi 4（本番）
sudo apt install -y python3-picamera2         # libcamera 経由のカメラ
pip install aiohttp opencv-python numpy       # 32bit OS でも piwheels から入る
```

## 1) 開発（Mac、カメラ無し）
`localhost` はセキュアコンテキストなので DeviceMotion 以外は平文で試せる。
```bash
python3 server/main.py            # http://localhost:8080/
```
- ブラウザで `http://localhost:8080/projector.html` を開く（投影役）
- 別タブ/別ウィンドウで `http://localhost:8080/poi.html?id=4` を開く（スマホ役）
- poi 側「はじめる」→ projector 上で **マウスを動かすとポイ位置**（tracker 代用）
- 金魚が真下で光ったら poi の「すくう（振る）」ボタン、または実機なら端末を振る
- projector 上のキー: `S`=開始 `R`=リセット

## 2) 本番（Raspberry Pi 4）
DeviceMotion / センサーは **HTTPS/WSS 必須**。自己署名証明書を作る。
```bash
mkdir -p server/config
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout server/config/key.pem -out server/config/cert.pem \
  -subj "/CN=summer-fes" \
  -addext "subjectAltName=IP:<PiのLAN IP>,DNS:summer-fes.local"

# ハブ+配信（TLS）
TLS=1 PORT=8443 python3 server/main.py         # https://<PiのIP>:8443/

# 設置キャリブ（四隅 id0-3 を貼ってから、1 回だけ）
python3 server/calibrate.py                     # -> server/config/calib.json

# tracker（別ターミナル。TLS のハブへは wss で）
HUB_URL=wss://localhost:8443/ws python3 server/tracker.py
```
- 屋台スマホで `https://<PiのIP>:8443/poi.html?id=4` を開き、証明書警告を一度許可
  → ホーム画面に追加（PWA 風に全画面運用）
- Chromium キオスクで投影: `chromium-browser --kiosk --noerrdialogs https://localhost:8443/projector.html`

### マーカー印刷
```bash
python3 scripts/generate_markers.py
```
- `web/assets/markers/aruco-id0..3-*.png` … 四隅キャリブ用
- `web/assets/markers/aruco-phone-id4..11.png` … スマホ背面用（**5–7cm 程度**で印刷、
  天井カメラから見えるよう大きめに。`poi.html?id=N` と ID を一致させる）

## 調整ポイント（`web/js/engine.js` の CONFIG）
- `scoopRadius` … ポイ真下と判定する半径
- `catchCyclePeriod` / `catchWindowDuration` … 「取り頃」の周期と長さ（難易度）
- `poiDamagePerMiss` / `poiMaxDurability` … ポイの破れやすさ
- `playTimeSec` … 制限時間
- tracker 側: `FPS`, `EMA_ALPHA`（位置の平滑化）、カメラ解像度（`open_camera(w,h)`）

## systemd 自動起動（本番、任意）
`main.py` と `tracker.py` をそれぞれ service 化し、Chromium キオストは
`~/.config/lxsession/.../autostart` 等で起動する。詳細は当日リハで詰める。
