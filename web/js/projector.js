/**
 * projector.js — ゲームの権威（source of truth）。ラケットすくいモード。
 * プロジェクターで机に投影される金魚プールを描画し、
 *   - paddle_tracker からの positions（markerId="12" 等、無ければ dev マウス）を「ラケット＝ポイ」として扱い
 *   - 金魚の上に CONFIG.catchOnDwellSec 秒かざす（dwell）と捕獲する（ゲージ表示つき）
 *   - shake メッセージ / G キーでも捕獲できる（開発・非常用に残置）
 *   - 時間切れで全画面リザルト「◯匹取れた！」→ 3 秒後に待機画面へ自動復帰する
 * 開始はスタッフのキー操作（S）または staff.html。
 */
import { PoolEngine, CONFIG, clamp } from "./engine.js";
import { connect } from "./net.js";

const canvas = document.getElementById("game");
const engine = new PoolEngine(canvas);
const W = engine.W, H = engine.H;

const hudTime = document.getElementById("hud-time");
const hudScore = document.getElementById("hud-score");
const connEl = document.getElementById("conn");
const overlay = document.getElementById("overlay");
const card = document.getElementById("card");

const PHASE = { IDLE: "idle", PLAYING: "playing", TIMEUP: "timeup" };
const RESULT_HOLD_MS = 3000;   // リザルト全画面の表示時間 → 自動で待機画面へ

const game = {
  phase: PHASE.IDLE,
  score: 0,
  timeLeft: CONFIG.playTimeSec,
  timerAcc: 0,
  player: "",   // staff.html から渡される名前（レシートの PLAYER。空 = ゲスト）
};

/** markerId -> ポインタ（手）状態 */
const pointers = new Map();
let primaryId = null;           // dev マウスで動かす対象
let usingTracker = false;       // tracker から positions を受けたら true
let resultTimer = null;         // リザルト → 待機画面の自動遷移タイマー

function makePointer() {
  return {
    x: W / 2, y: H / 2, visible: false,
    open: true,
    cooldown: 0,
    dwellClock: 0,        // catchOnDwellSec 用（かざし続けた時間）
    fishUnderId: null,
    ready: false,
  };
}

function ensurePointer(id) {
  id = String(id);
  if (!pointers.has(id)) pointers.set(id, makePointer());
  if (primaryId === null) primaryId = id;
  return pointers.get(id);
}

// 手トラッカーが未接続でもマウスで最初から遊べるように、"hand" を常設する
ensurePointer("hand");

/* ---------------- ネットワーク ---------------- */

const net = connect({
  role: "projector",
  onOpen: () => setConn(true),
  onClose: () => setConn(false),
  onMessage: onMessage,
});

function setConn(ok) {
  connEl.textContent = ok ? "接続OK" : "未接続";
  connEl.className = ok ? "ok" : "ng";
}

function onMessage(data) {
  switch (data.type) {
    case "positions":
      usingTracker = true;
      applyPositions(data.phones || {});
      updateConnHint();
      break;
    case "shake":
      onGrab(String(data.markerId));
      break;
    case "control":
      if (data.action === "start") {
        game.player = typeof data.player === "string" ? data.player.trim() : "";
        startGame();
      } else if (data.action === "reset") toIdle();
      break;
  }
}

function applyPositions(map) {
  // tracker が見えている手は可視・座標更新。見えない既知ポインタは不可視に。
  for (const [id, ph] of pointers) {
    const p = map[id];
    if (p) {
      ph.x = clamp(p.x, 0, W);
      ph.y = clamp(p.y, 0, H);
      ph.visible = true;
      ph.open = !!p.open;
    } else {
      ph.visible = false;
    }
  }
  // 未知 id が来たら登録（tracker 先行のケース）
  for (const id of Object.keys(map)) {
    if (!pointers.has(id)) {
      const ph = ensurePointer(id);
      ph.x = clamp(map[id].x, 0, W);
      ph.y = clamp(map[id].y, 0, H);
      ph.visible = true;
      ph.open = !!map[id].open;
    }
  }
}

function updateConnHint() {
  const el = document.getElementById("conn-hint");
  if (!el) return;
  el.textContent = usingTracker
    ? "カメラOK — ラケットをかざしてね"
    : "カメラ待機中…（マウスで代用できます）";
}

/* ---------------- ゲーム進行 ---------------- */

function startGame() {
  clearTimeout(resultTimer);
  engine.reset();
  game.phase = PHASE.PLAYING;
  game.score = 0;
  game.timeLeft = CONFIG.playTimeSec;
  game.timerAcc = 0;
  for (const ph of pointers.values()) {
    ph.cooldown = 0;
    ph.dwellClock = 0;
    ph.fishUnderId = null;
    ph.ready = false;
  }
  overlay.classList.add("hidden");
  overlay.classList.remove("result-full");
}

function toIdle() {
  clearTimeout(resultTimer);
  overlay.classList.remove("result-full");
  game.phase = PHASE.IDLE;
  game.player = "";   // 前の人の名前を持ち越さない
  showOverlay(`
    <h1>デジタル金魚すくい</h1>
    <p>ラケット（ポイ）を金魚の上に<strong>かざしてキープ</strong>！<br>ゲージが満ちたらゲット！</p>
    <p>制限時間内に何匹取れるかな？</p>
    <p class="qr" id="conn-hint"></p>
    <p class="hint">（スタッフ: <kbd>S</kbd>=開始 / <kbd>R</kbd>=リセット / <kbd>C</kbd>=キャリブ用四隅ガイド。名前入力つき開始はスマホで /staff.html。開発用: マウス移動 + <kbd>G</kbd>=にぎる）</p>`);
  updateConnHint();
}

function endGame() {
  game.phase = PHASE.TIMEUP;
  // ハブへリザルトを送るとレシートが自動印刷される（server/receipt.py）
  const sent = net.send({
    type: "result",
    player: game.player,
    count: game.score,
    message: resultMessage(game.score),
  });
  if (!sent) {
    console.error("レシート印刷指令を送れませんでした（ハブ未接続）");
  }
  overlay.classList.add("result-full");
  showOverlay(`
    <p class="huge">${game.score}匹<br>取れた！</p>
    <p class="hint">${resultMessage(game.score)}</p>`);
  clearTimeout(resultTimer);
  resultTimer = setTimeout(toIdle, RESULT_HOLD_MS);
}

function resultMessage(n) {
  if (n >= 10) return "金魚すくいの達人！ 🏆";
  if (n >= 7) return "なかなかの腕前！ ✨";
  if (n >= 4) return "いい調子！ 🎐";
  if (n >= 1) return "もうちょっと！ 💪";
  return "金魚に逃げられた… 🐟";
}

function showOverlay(html) {
  card.innerHTML = html;
  overlay.classList.remove("hidden");
}

/** 「にぎった」（hand_tracker の shake / dev の G キー） */
function onGrab(markerId) {
  if (game.phase !== PHASE.PLAYING) return;
  const ph = pointers.get(markerId);
  if (!ph || ph.cooldown > 0) return;
  ph.cooldown = CONFIG.shakeCooldown;

  const fish = engine.nearestFish(ph.x, ph.y);
  if (fish) {
    engine.catchFish(fish);
    game.score++;
    ph.fishUnderId = null;
    ph.dwellClock = 0;
    ph.ready = false;
  } else {
    // 空振りはペナルティなし（やさしめ）。波紋だけ出す。
    engine.spawnRipple(ph.x, ph.y);
  }
}

/* ---------------- 毎フレーム ---------------- */

// dev マウス（tracker が無いとき primary ポインタを動かす）
canvas.addEventListener("mousemove", (e) => {
  if (usingTracker || primaryId === null) return;
  const rect = canvas.getBoundingClientRect();
  const ph = pointers.get(primaryId);
  if (!ph) return;
  ph.x = clamp(((e.clientX - rect.left) / rect.width) * W, 0, W);
  ph.y = clamp(((e.clientY - rect.top) / rect.height) * H, 0, H);
  ph.visible = true;
});

window.addEventListener("keydown", (e) => {
  if (e.key === "s" || e.key === "S") startGame();
  if (e.key === "r" || e.key === "R") toIdle();
  if (e.key === "c" || e.key === "C") showCorners = !showCorners;
  if (e.key === "g" || e.key === "G" || e.key === " ") {
    e.preventDefault();
    if (primaryId !== null) onGrab(primaryId);
  }
});

// キャリブ補助: キャンバス四隅のガイド表示（円形プールだと角が真っ暗で分かりにくいため）
let showCorners = false;
function drawCornerGuides() {
  const ctx = engine.ctx;
  const L = 46, inset = 3;
  ctx.save();
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 5;
  for (const [x, y, sx, sy] of [
    [inset, inset, 1, 1], [W - inset, inset, -1, 1],
    [W - inset, H - inset, -1, -1], [inset, H - inset, 1, -1],
  ]) {
    ctx.beginPath();
    ctx.moveTo(x, y + sy * L);
    ctx.lineTo(x, y);
    ctx.lineTo(x + sx * L, y);
    ctx.stroke();
  }
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 18px sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("キャリブ用ガイド: マーカーの中心をこの角に合わせる（C で消す）", W / 2, 28);
  ctx.restore();
}

function updatePointerTiming(dt) {
  for (const [id, ph] of pointers) {
    if (ph.cooldown > 0) ph.cooldown = Math.max(0, ph.cooldown - dt);

    const fish = ph.visible ? engine.nearestFish(ph.x, ph.y) : null;
    if (fish) {
      ph.fishUnderId = fish.id;
      ph.ready = true;   // 金魚が真下なら常に「にぎって！」の合図
      // 保険モード: かざし続けるだけで捕獲（CONFIG.catchOnDwellSec > 0 のとき）
      if (CONFIG.catchOnDwellSec > 0) {
        ph.dwellClock += dt;
        if (ph.dwellClock >= CONFIG.catchOnDwellSec) {
          ph.dwellClock = 0;
          onGrab(id);
        }
      }
    } else {
      ph.fishUnderId = null;
      ph.dwellClock = 0;
      ph.ready = false;
    }
  }
}

function pointersForRender() {
  const arr = [];
  for (const ph of pointers.values()) {
    arr.push({
      x: ph.x, y: ph.y, visible: ph.visible,
      ready: ph.ready, fishId: ph.fishUnderId,
      // かざしゲージ(0..1)。捕獲は updatePointerTiming の dwell 判定で発火する
      dwell: CONFIG.catchOnDwellSec > 0 ? ph.dwellClock / CONFIG.catchOnDwellSec : 0,
    });
  }
  return arr;
}

let lastTs = performance.now();
function loop(ts) {
  const dt = Math.min((ts - lastTs) / 1000, 0.05);
  lastTs = ts;
  const t = ts / 1000;

  const arr = pointersForRender();

  if (game.phase === PHASE.PLAYING) {
    game.timerAcc += dt;
    if (game.timerAcc >= 1) {
      game.timeLeft -= 1;
      game.timerAcc -= 1;
      if (game.timeLeft <= 0) {
        game.timeLeft = 0;
        endGame();
      }
    }
    engine.step(dt, arr);
    updatePointerTiming(dt);
  } else {
    // アイドル/結果中も金魚は泳がせておく（見栄え）。ポインタは逃げ用に渡す。
    engine.step(dt, arr);
  }

  // HUD
  hudTime.textContent = Math.max(0, Math.ceil(game.timeLeft)).toString();
  hudScore.textContent = game.score.toString();

  engine.renderScene(t, arr);
  if (showCorners) drawCornerGuides();
  requestAnimationFrame(loop);
}

toIdle();
requestAnimationFrame(loop);
