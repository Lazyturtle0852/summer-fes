/**
 * projector.js — ゲームの権威（source of truth）。
 * プロジェクターに投影される金魚プールを描画し、
 *   - tracker からの phone 位置（無ければ dev マウス）を「ポイ」として扱い
 *   - phone からの shake を受けて 捕獲 / ポイ破れ を判定し
 *   - 各 phone へ state（真下の金魚・ポイ耐久・スコア・残り時間・phase）を送る
 */
import { PoolEngine, CONFIG, clamp } from "./engine.js";
import { connect } from "./net.js";

const canvas = document.getElementById("game");
const engine = new PoolEngine(canvas);
const W = engine.W, H = engine.H;

const hudTime = document.getElementById("hud-time");
const hudScore = document.getElementById("hud-score");
const hudPoi = document.getElementById("hud-poi");
const connEl = document.getElementById("conn");
const overlay = document.getElementById("overlay");
const card = document.getElementById("card");
const connHint = document.getElementById("conn-hint");

const PHASE = { IDLE: "idle", PLAYING: "playing", TIMEUP: "timeup", TORN: "torn" };

const game = {
  phase: PHASE.IDLE,
  score: 0,
  timeLeft: CONFIG.playTimeSec,
  timerAcc: 0,
};

/** markerId -> ポイ状態 */
const phones = new Map();
let primaryPhoneId = null;      // dev マウスで動かす対象
let usingTracker = false;       // tracker から positions を受けたら true
let stateSendAcc = 0;

function makePhone() {
  return {
    x: W / 2, y: H / 2, visible: false,
    durability: CONFIG.poiMaxDurability,
    cooldown: 0,
    windowClock: 0,
    fishUnderId: null,
    ready: false,
  };
}

function ensurePhone(id) {
  id = String(id);
  if (!phones.has(id)) phones.set(id, makePhone());
  if (primaryPhoneId === null) primaryPhoneId = id;
  return phones.get(id);
}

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
    case "phone-join":
      ensurePhone(data.markerId);
      updateConnHint();
      break;
    case "phone-leave":
      phones.delete(String(data.markerId));
      if (primaryPhoneId === String(data.markerId)) {
        primaryPhoneId = phones.size ? phones.keys().next().value : null;
      }
      updateConnHint();
      break;
    case "positions":
      usingTracker = true;
      applyPositions(data.phones || {});
      break;
    case "shake":
      onShake(String(data.markerId));
      break;
    case "control":
      if (data.action === "start") startGame();
      else if (data.action === "reset") toIdle();
      break;
  }
}

function applyPositions(map) {
  // tracker が見えている phone は可視・座標更新。見えない既知 phone は不可視に。
  for (const [id, ph] of phones) {
    const p = map[id];
    if (p) {
      ph.x = clamp(p.x, 0, W);
      ph.y = clamp(p.y, 0, H);
      ph.visible = true;
    } else {
      ph.visible = false;
    }
  }
  // 未知 id が来たら phone として登録（tracker 先行のケース）
  for (const id of Object.keys(map)) {
    if (!phones.has(id)) {
      const ph = ensurePhone(id);
      ph.x = clamp(map[id].x, 0, W);
      ph.y = clamp(map[id].y, 0, H);
      ph.visible = true;
    }
  }
}

function updateConnHint() {
  if (!connHint) return;
  const n = phones.size;
  connHint.textContent = n
    ? `スマホ ${n} 台 接続中 — スマホの「はじめる」で開始`
    : "スマホ接続を待っています…";
}

/* ---------------- ゲーム進行 ---------------- */

function startGame() {
  engine.reset();
  game.phase = PHASE.PLAYING;
  game.score = 0;
  game.timeLeft = CONFIG.playTimeSec;
  game.timerAcc = 0;
  for (const ph of phones.values()) {
    ph.durability = CONFIG.poiMaxDurability;
    ph.cooldown = 0;
    ph.windowClock = 0;
    ph.fishUnderId = null;
    ph.ready = false;
  }
  overlay.classList.add("hidden");
  broadcastState(true);
}

function toIdle() {
  game.phase = PHASE.IDLE;
  showOverlay(`
    <h1>デジタル金魚すくい</h1>
    <p>スマホを「ポイ」にして遊びます。<br>スマホで<strong>机の上にかざして</strong>ください。</p>
    <p class="qr" id="conn-hint"></p>`);
  updateConnHint();
  broadcastState(true);
}

function endGame(reason) {
  game.phase = reason; // TIMEUP | TORN
  const title = reason === PHASE.TORN ? "ポイが破れちゃった…" : "終了！";
  showOverlay(`
    <h1>${title}</h1>
    <p>すくえた金魚</p>
    <p class="big">${game.score} <span style="font-size:28px">匹</span></p>
    <p class="hint">${resultMessage(game.score)}</p>
    <p class="hint">スマホの「もう一度」で再挑戦できます。</p>`);
  broadcastState(true);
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

function onShake(markerId) {
  if (game.phase !== PHASE.PLAYING) return;
  const ph = phones.get(markerId);
  if (!ph || ph.cooldown > 0) return;
  ph.cooldown = CONFIG.shakeCooldown;

  const fish = ph.fishUnderId != null
    ? engine.fishes.find((f) => f.id === ph.fishUnderId && !f.caught)
    : null;

  if (fish && ph.ready) {
    engine.catchFish(fish);
    game.score++;
    ph.fishUnderId = null;
    ph.windowClock = 0;
    ph.ready = false;
  } else {
    // 取り頃でない / 真下に金魚が居ないのに振った → ポイが破れる
    ph.durability = Math.max(0, ph.durability - CONFIG.poiDamagePerMiss);
    if (ph.durability <= 0) {
      endGame(PHASE.TORN);
      return;
    }
  }
  broadcastState(true);
}

/* ---------------- state 送信 ---------------- */

function phoneStatePayload(id, ph) {
  const fish = ph.fishUnderId != null
    ? engine.fishes.find((f) => f.id === ph.fishUnderId && !f.caught)
    : null;
  return {
    type: "state",
    markerId: id,
    phase: game.phase,
    score: game.score,
    timeLeft: Math.max(0, Math.ceil(game.timeLeft)),
    poi: { durability: ph.durability, max: CONFIG.poiMaxDurability },
    fishHere: fish ? { type: fish.type.name, catchable: ph.ready } : null,
  };
}

function broadcastState() {
  for (const [id, ph] of phones) {
    net.send(phoneStatePayload(id, ph));
  }
}

/* ---------------- 毎フレーム ---------------- */

// dev マウス（tracker が無いとき primary phone を動かす）
canvas.addEventListener("mousemove", (e) => {
  if (usingTracker || primaryPhoneId === null) return;
  const rect = canvas.getBoundingClientRect();
  const ph = phones.get(primaryPhoneId);
  if (!ph) return;
  ph.x = clamp(((e.clientX - rect.left) / rect.width) * W, 0, W);
  ph.y = clamp(((e.clientY - rect.top) / rect.height) * H, 0, H);
  ph.visible = true;
});

window.addEventListener("keydown", (e) => {
  if (e.key === "s" || e.key === "S") startGame();
  if (e.key === "r" || e.key === "R") toIdle();
});

function updatePhoneTiming(dt) {
  for (const ph of phones.values()) {
    if (ph.cooldown > 0) ph.cooldown = Math.max(0, ph.cooldown - dt);

    const fish = ph.visible ? engine.nearestFish(ph.x, ph.y) : null;
    if (fish) {
      ph.fishUnderId = fish.id;
      ph.windowClock += dt;
      const cyc = ph.windowClock % CONFIG.catchCyclePeriod;
      ph.ready = cyc > (CONFIG.catchCyclePeriod - CONFIG.catchWindowDuration);
    } else {
      ph.fishUnderId = null;
      ph.windowClock = 0;
      ph.ready = false;
    }
  }
}

function pointersForRender() {
  const arr = [];
  for (const ph of phones.values()) {
    arr.push({
      x: ph.x, y: ph.y, visible: ph.visible,
      durability: ph.durability, ready: ph.ready, fishId: ph.fishUnderId,
    });
  }
  return arr;
}

let lastTs = performance.now();
function loop(ts) {
  const dt = Math.min((ts - lastTs) / 1000, 0.05);
  lastTs = ts;
  const t = ts / 1000;

  const pointers = pointersForRender();

  if (game.phase === PHASE.PLAYING) {
    game.timerAcc += dt;
    if (game.timerAcc >= 1) {
      game.timeLeft -= 1;
      game.timerAcc -= 1;
      if (game.timeLeft <= 0) {
        game.timeLeft = 0;
        endGame(PHASE.TIMEUP);
      }
    }
    engine.step(dt, pointers);
    updatePhoneTiming(dt);

    stateSendAcc += dt;
    if (stateSendAcc >= 0.08) { stateSendAcc = 0; broadcastState(); }
  } else {
    // アイドル/結果中も金魚は泳がせておく（見栄え）。ポインタは逃げ用に渡す。
    engine.step(dt, pointers);
  }

  // HUD
  hudTime.textContent = Math.max(0, Math.ceil(game.timeLeft)).toString();
  hudScore.textContent = game.score.toString();
  const primary = primaryPhoneId ? phones.get(primaryPhoneId) : null;
  hudPoi.textContent = primary ? `${Math.round(primary.durability)}%` : "–";

  engine.renderScene(t, pointers);
  requestAnimationFrame(loop);
}

updateConnHint();
requestAnimationFrame(loop);
