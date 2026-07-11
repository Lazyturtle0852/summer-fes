# server — ラケットすくい方式の実行環境

デジタル金魚すくいを **ArUco マーカー付き卓球ラケット（=ポイ） + 天井 Pi カメラ +
プロジェクター** で動かすためのサーバー一式。役割は「視覚（カメラ→ラケットの座標）」と
「中継 + 静的配信」だけで、ゲームの権威（金魚シミュ・すくい判定・リザルト画面）は
**投影ページ `web/projector.html`** 側にある。

```
Pi カメラ ─(ArUco id12 検出)→ paddle_tracker.py ─(positions)→ [main.py ハブ] ─→ projector.html（Chromium/投影）
```

- ラケットには **ArUco マーカー id 12**（DICT_4X4_50）を貼る（`scripts/generate_markers.py` で印刷用 PNG を出力）
- 捕獲は **かざすだけ（dwell）**: 金魚の上にラケットを `catchOnDwellSec`（既定 1 秒）
  かざすとリング状のゲージが満ちて自動キャッチ。カメラ側のジェスチャー検出は無い
- 時間切れで投影いっぱいに「◯匹取れた！」→ **3 秒後に自動で待機画面へ復帰**
  - 同時にリザルトを **58mm レシートに自動印刷**（`receipt.py`。下記「レシート印刷」）
- 開始はスタッフのキー操作（projector 上で `S`）、または **スマホの `staff.html`**
  （名前を入力して開始すると、その名前がレシートの PLAYER に印字される）
- 旧方式のコードは残っているが運用外: 素手検出（`hand_tracker.py`）・スマホ=ポイ
  （`tracker.py` / `poi.html`）。ラケット方式では **TLS 不要**（平文 HTTP でよい）

## 構成ファイル
- `main.py` … HTTP 静的配信 + `/ws` WebSocket ハブ（中継 + レシート印刷キューだけ持つ）
- `paddle_tracker.py` … Pi カメラ → ArUco id12（ラケット）検出 → pool 座標 → ハブへ positions
- `receipt.py` … リザルトレシートのレンダリング（Pillow 384px）と ESC/POS 印刷
- `calibrate.py` … 四隅 ArUco(id0-3) から camera→pool ホモグラフィを作成 → `config/calib.json`
- `camera.py` / `aruco_util.py` … picamera2/cv2 と aruco 新旧 API の吸収
- `hand_tracker.py` … （旧）素手検出（パー/グー）。起動経路からは除外済み
- `tracker.py` … （旧々）スマホ背面 ArUco 追跡。運用外

## セットアップ
```bash
# Mac（開発）
pip install aiohttp                            # ハブだけなら aiohttp のみ
pip install opencv-python numpy                # hand_tracker も試すなら

# Raspberry Pi 4（本番・32bit OS）
sudo apt install -y python3-picamera2          # libcamera 経由のカメラ
pip install aiohttp opencv-python numpy        # 32bit OS でも piwheels から入る
```

## 1) 開発（Mac、カメラ無し）
```bash
python3 server/main.py            # http://localhost:8080/
```
- ブラウザで `http://localhost:8080/projector.html` を開く（投影役）
- **マウスを動かすとラケットの位置**を代用（金魚の上で止めれば dwell 捕獲）、`G`（または Space）=即捕獲
- キー: `S`=開始 `R`=リセット

## 1b) 開発（Mac、ウェブカメラを天井カメラに見立て）
一発起動（ハブ + トラッカー + ブラウザまで全部）:
```bash
scripts/dev_webcam.sh
```
個別に起動する場合:
```bash
CALIB=identity CAMERA=cv:0 DEBUG=1 FLIP=1 python3 server/paddle_tracker.py
```
- ラケットの代わりに **id12 マーカーを印刷（またはスマホに表示）してかざす**
  （`web/assets/markers/aruco-paddle-id12.png`。無ければ `python3 scripts/generate_markers.py`）
- `CALIB=identity` … calib.json 不要でカメラ全面=プールとみなす
- `FLIP=1` … 鏡像モード。自分に向いたカメラで動きと画面を一致させる（俯瞰なら 0）。
  画像は反転せずプール x 座標だけ反転する（反転画像では ArUco が検出できないため）
- `DEBUG=1` … `http://localhost:8090/` で検出枠（緑）とプール座標を確認できる
- `PADDLE_IDS=12,13` … 追跡する id を変更/複数化（ラケット 2 本など）
- ターミナルに macOS のカメラ許可が必要（初回はダイアログが出る）

## 2) 本番（Raspberry Pi 4 + Pi カメラ Rev1.3）
```bash
# 初回のみ: 依存を入れる（picamera2 は apt、opencv/numpy/aiohttp は pip/piwheels）
bash scripts/setup_pi.sh

# 設置キャリブ（四隅 id0-3 の印刷マーカーを投影四隅に置いてから、1 回だけ）
#   ※プールが円形表示だと四隅が暗くて分かりにくい → projector 画面で C キーを押すと
#     四隅ガイドが出る。マーカーの中心をガイドの角に合わせて置く
python3 server/calibrate.py                     # -> server/config/calib.json

# 起動（ハブ + ラケット追跡。--debug で :8090 に検出デバッグ、--kiosk で投影も開く）
scripts/run_pi.sh --debug --kiosk
```
- `S`/`R`/`G` キーが効くよう **Chromium ウィンドウにフォーカス**しておくこと
- 起動から約 2 秒後に AE/AWB を自動ロックする（投影アニメで露出が揺れるのを防ぐ）
- カメラは既定で picamera2（`CAMERA=cv:0` で V4L2/USB カメラに切替可）
- **色の確認**: デバッグ画面（`http://<PiのIP>:8090/`）で赤い金魚が青く見えたら
  `SWAP_RB=1 scripts/run_pi.sh ...` で赤青を入れ替える（picamera2 の RGB888 は
  実際には BGR 並びのためそのまま渡しているが、個体差があれば切替）
- picamera2 が import できない場合は `raspi-config` の legacy camera を **OFF** に
  （libcamera スタック必須。ダメでも V4L2 に自動フォールバックはする）

### マーカー印刷（四隅キャリブ用 + ラケット用）
```bash
python3 scripts/generate_markers.py
```
- `web/assets/markers/aruco-id0..3-*.png` を投影されたプールの四隅に置いて calibrate.py を実行
- `web/assets/markers/aruco-paddle-id12.png` を **10cm 程度で印刷してラケットのラバー面に貼る**
  （白余白ごと貼ること。しわ・反射で検出が切れるならマット紙 + 大きめに）

## 調整ポイント

### ラケット追跡（`paddle_tracker.py`、環境変数）
ArUco は二値パターンの検出なので閾値チューニングは基本不要。効くのは物理側:
マーカーを**大きく・平らに・マットに**貼る、カメラのピント、照明の映り込み。
- `PADDLE_IDS`（既定 `12`）… 追跡する id。カンマ区切りで複数ラケットにも対応
- `FPS`（既定 20）… 検出レート
- 検出が一瞬切れても 6 フレームは直前位置を維持する（dwell ゲージが途切れにくい）。
  動作検証は `python3 server/test_paddle_tracker.py`（カメラ不要）

### ゲーム（`web/js/engine.js` の CONFIG、やさしめに調整済み）
- `catchOnDwellSec` … **捕獲のかざし時間**（既定 1.0 秒）。ゲージが満ちると捕獲。
  簡単にするなら 0.6、難しくするなら 1.5
- `scoopRadius` … ラケットの真下と判定する半径（大きいほど易しい）
- `poolShape` … `"circle"`=円形の池（円卓向け・既定）/ `"rect"`=長方形いっぱい
- `fleeRadius` / `fleeForce` … 金魚の逃げやすさ（小さいほど易しい）
- `playTimeSec` … 制限時間（行列が伸びたら 30 に）

### 旧方式（運用外）
- 素手検出のチューニング（`config/hand.json` のリング判定ほか）は `hand_tracker.py`
  にのみ関係する。ラケット方式では使わない。検証: `python3 server/test_hand_classify.py`

## レシート印刷（58mm USB サーマルプリンタ）

ゲーム終了時に projector が `result`（名前・匹数・メッセージ）をハブへ送り、
`main.py` 内の印刷ワーカーが `receipt.py` でレシート画像（384px 1-bit）を作って
**ESC/POS ラスタを `/dev/usb/lp0` に直接 write** する（python-escpos や CUPS は不要。
カーネルの usblp ドライバに任せる）。カットコマンドは送らないので手で切る。

- **セットアップ**: `setup_pi.sh` が Pillow / IPA フォントを入れ、ユーザーを `lp`
  グループに追加する（**要・再ログイン**）。プリンタを USB で挿して
  `ls -l /dev/usb/lp0` が見えれば OK
- **プリンタ未接続でも安全**: デバイスが無ければ `server/out/receipt-*.png` に保存
  されるだけ（Mac 開発はこれで確認）。印刷失敗もログを残してサーバーは続行
- **名前入力**: スマホで `http://<PiのIP>:8080/staff.html` を開く
  （名前入力 → スタート / リセット / 再印刷。スマホの IME で日本語が打てる）。
  projector 上の `S` キー開始だと名前なし（＝ゲスト）で印刷される
- **再印刷**: 紙詰まりなどは staff.html の「レシート再印刷」で直近 1 枚を刷り直せる
- **単体テスト**: `python3 server/receipt.py --player えーえす --count 5`（PNG 保存）、
  `--print` を付けると実機印刷
- 環境変数: `PRINTER_DEVICE`（既定 `/dev/usb/lp0`）、`RECEIPT_FONT`（フォント上書き）

## systemd 自動起動（本番、任意）
`main.py` と `hand_tracker.py` をそれぞれ service 化し、Chromium キオスクは
`~/.config/lxsession/.../autostart` 等で起動する。詳細は当日リハで詰める。
