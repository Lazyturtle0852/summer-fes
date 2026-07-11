# server — 手すくい方式の実行環境

デジタル金魚すくいを **素手 + 天井 Pi カメラ + プロジェクター** で動かすための
サーバー一式。役割は「視覚（カメラ→手の座標とパー/グー）」と「中継 + 静的配信」だけで、
ゲームの権威（金魚シミュ・すくい判定・リザルト画面）は **投影ページ `web/projector.html`** 側にある。

```
Pi カメラ ─(OpenCV 手検出)→ hand_tracker.py ─(positions/shake)→ [main.py ハブ] ─→ projector.html（Chromium/投影）
```

- 手を金魚の上で **パー→グーににぎる** と捕獲（`shake` メッセージ）
- 時間切れで投影いっぱいに「◯匹取れた！」→ **3 秒後に自動で待機画面へ復帰**
  - 同時にリザルトを **58mm レシートに自動印刷**（`receipt.py`。下記「レシート印刷」）
- 開始はスタッフのキー操作（projector 上で `S`）、または **スマホの `staff.html`**
  （名前を入力して開始すると、その名前がレシートの PLAYER に印字される）
- MediaPipe は 32bit Pi 4 で使えないため、背景差分 + 距離変換 + 凸包欠陥の古典 CV で検出する
- スマホ=ポイ方式（`tracker.py` / `poi.html`）のコードは残っているが運用外。手すくいでは **TLS 不要**（平文 HTTP でよい）

## 構成ファイル
- `main.py` … HTTP 静的配信 + `/ws` WebSocket ハブ（中継 + レシート印刷キューだけ持つ）
- `receipt.py` … リザルトレシートのレンダリング（Pillow 384px）と ESC/POS 印刷
- `hand_tracker.py` … Pi カメラ → 手検出（パー/グー）→ pool 座標 → ハブへ positions / shake
- `calibrate.py` … 四隅 ArUco(id0-3) から camera→pool ホモグラフィを作成 → `config/calib.json`
- `camera.py` / `aruco_util.py` … picamera2/cv2 と aruco 新旧 API の吸収
- `tracker.py` … （旧）スマホ背面 ArUco 追跡。手すくいでは使わない
- `config/hand.json` … 手検出のチューニング（初回起動で自動生成・**2 秒ごとホットリロード**）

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
- **マウスを動かすと手の位置**を代用、`G`（または Space）=にぎる
- キー: `S`=開始 `R`=リセット

## 1b) 開発（Mac、ウェブカメラを天井カメラに見立て）
一発起動（ハブ + トラッカー + ブラウザまで全部）:
```bash
scripts/dev_webcam.sh
```
個別に起動する場合:
```bash
CALIB=identity CAMERA=cv:0 DEBUG=1 FLIP=1 python3 server/hand_tracker.py
```
- `CALIB=identity` … calib.json 不要でカメラ全面=プールとみなす
- `FLIP=1` … 左右反転。自分に向いたカメラで手の動きと画面の動きを一致させる（俯瞰なら 0）
- `DEBUG=1` … `http://localhost:8090/` で検出マスク・手のひら円・指カウントを確認できる
- 画面の**端から**手を入れること（端に触れないブロブは誤検出として棄却される）
- ターミナルに macOS のカメラ許可が必要（初回はダイアログが出る）

## 2) 本番（Raspberry Pi 4 + Pi カメラ Rev1.3）
```bash
# 初回のみ: 依存を入れる（picamera2 は apt、opencv/numpy/aiohttp は pip/piwheels）
bash scripts/setup_pi.sh

# 設置キャリブ（四隅 id0-3 の印刷マーカーを投影四隅に置いてから、1 回だけ）
#   ※プールが円形表示だと四隅が暗くて分かりにくい → projector 画面で C キーを押すと
#     四隅ガイドが出る。マーカーの中心をガイドの角に合わせて置く
python3 server/calibrate.py                     # -> server/config/calib.json

# 起動（ハブ + 手トラッカー。--debug で :8090 に検出デバッグ、--kiosk で投影も開く）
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

### マーカー印刷（四隅キャリブ用）
```bash
python3 scripts/generate_markers.py
```
- `web/assets/markers/aruco-id0..3-*.png` を投影されたプールの四隅に置いて calibrate.py を実行

## 調整ポイント

### 手検出（`server/config/hand.json`、保存すると 2 秒以内に反映）

パー/グーの主判定は**リング判定**: 掌中心の半径 `ring_k`×R の円周上でマスクの
被覆角（deg）と弧の本数を測る。グーは腕の弧だけ（〜70°）、パーは掌・指の弧が
加わる（100°〜）。シルエット外形しか見ないので**天井カメラ＝手の甲側でも動く**。
デバッグ画面 :8090 に `ring=108 arcs=2` と閾値が常時表示されるので、実測を見ながら
下の 2 つを合わせるのが現地チューニングの基本。

- `open_ring_deg`（既定 100）… これ以上の被覆角でパー。**パーが認識されない → 下げる**
- `closed_ring_deg`（既定 75）… これ以下の被覆角でグー。**グーにならない（腕が太く写る）→ 上げる**
  （2 つの間はヒステリシス帯＝前の状態を維持。20° 以上あけること）
- `ring_k`（既定 1.7）… 判定円の大きさ。デバッグ画面で灰色円が指先より内側に来るよう調整
- `ring_min_arcs_open`（既定 3）… 円周上の弧がこの本数以上でもパー（指を開いた場合に効く）
- `fuse_mode` … `"bg"`(背景差分のみ・既定) / `"and"`(背景差分∧肌色。明るい部屋で試す)
- `bg_var_threshold` … 背景差分の感度（誤検出が多ければ上げる）
- `min_area` / `palm_r_min` / `palm_r_max` … 手として認める大きさ
- `open_min_fingers` / `defect_depth_k` … 凸包欠陥の指カウント（補助信号。俯瞰では効かない）
- `grab_cooldown_sec` … 連続にぎりの抑制

**注意**: リング判定導入前の古い `hand.json` が残っていると、旧 `morph_close: 9` /
`morph_dilate: 5` が指の隙間を潰す。**一度削除して再生成する**こと（起動時に自動生成）。
判定ロジック自体の検証は `python3 server/test_hand_classify.py`（カメラ不要）。

### ゲーム（`web/js/engine.js` の CONFIG、やさしめに調整済み）
- `poolShape` … `"circle"`=円形の池（円卓向け・既定）/ `"rect"`=長方形いっぱい
- `scoopRadius` … 手の真下と判定する半径（大きいほど易しい）
- `fleeRadius` / `fleeForce` … 金魚の逃げやすさ（小さいほど易しい）
- `playTimeSec` … 制限時間（行列が伸びたら 30 に）
- `catchOnDwellSec` … **保険モード**。>0 にすると金魚の上に手をかざし続けるだけで自動捕獲
  （現地でグー検出が不調なときに切り替える。0 で無効）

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
