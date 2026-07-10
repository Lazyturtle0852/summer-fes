/**
 * poi.js — スマホ=ポイ の軽量クライアント。
 *  - projector から state を受け取り「真下の金魚」を表示（取り頃は光らせる）
 *  - DeviceMotion で振りを検知して shake を送信（デスクトップ用にボタンも）
 *  - ポイ耐久 / スコア / 残り時間 / 結果を表示
 *
 * URL: poi.html?id=4   （id = 背面 ArUco マーカー ID。屋台で台ごとに固定）
 */
import { PoolEngine, FISH_TYPES } from "./engine.js";
import { connect } from "./net.js";

const params = new URLSearchParams(location.search);
const markerId = params.get("id") || "4";

const canvas = document.getElementById("fishview");
const engine = new PoolEngine(canvas); // プール描画資産（drawWater/drawFish）を流用
const W = engine.W, H = engine.H;

const elTime = document.getElementById("p-time");
const elScore = document.getElementById("p-score");
const elConn = document.getElementById("p-conn");
const elPoiFill = document.getElementById("poi-fill");
const elPrompt = document.getElementById("prompt");
const shakeBtn = document.getElementById("shake-btn");
const overlay = document.getElementById("overlay");
const oCard = document.getElementById("o-card");

const START_CARD = oCard.innerHTML;

let state = { phase: "idle", score: 0, timeLeft: 0, poi: { durability: 100, max: 100 }, fishHere: null };
let motionGranted = false;

/* ---------------- ネットワーク ---------------- */
const net = connect({
  role: "phone",
  markerId,
  onOpen: () => setConn(true),
  onClose: () => setConn(false),
  onMessage: (data) => { if (data.type === "state") applyState(data); },
});

function setConn(ok) {
  elConn.textContent = ok ? `#${markerId}` : "切断";
  elConn.className = ok ? "ok" : "ng";
}

function applyState(s) {
  const prevPhase = state.phase;
  state = s;
  elTime.textContent = s.timeLeft ?? "–";
  elScore.textContent = s.score ?? 0;
  const d = s.poi ? s.poi.durability / (s.poi.max || 100) : 1;
  elPoiFill.style.width = `${Math.max(0, Math.min(1, d)) * 100}%`;

  // 金魚の出現/消失
  if (s.fishHere) ensureLocalFish(s.fishHere.type);
  else localFish = null;

  // プロンプト
  if (s.phase === "playing") {
    if (s.fishHere && s.fishHere.catchable) {
      elPrompt.textContent = "いまだ！ ふって！";
      elPrompt.className = "catch";
    } else if (s.fishHere) {
      elPrompt.textContent = "金魚が来た！ タイミングを待って…";
      elPrompt.className = "";
    } else {
      elPrompt.textContent = "金魚をさがしています…";
      elPrompt.className = "search";
    }
  }

  // オーバーレイ（phase 遷移）
  if (s.phase !== prevPhase) updateOverlay(s.phase);
}

function updateOverlay(phase) {
  if (phase === "playing") {
    overlay.classList.add("hidden");
  } else if (phase === "timeup" || phase === "torn") {
    const title = phase === "torn" ? "ポイが破れた…" : "終了！";
    oCard.innerHTML = `
      <h1>${title}</h1>
      <p>すくえた金魚</p>
      <p class="big">${state.score} <span style="font-size:24px">匹</span></p>
      <button id="o-btn" class="o-btn">もう一度</button>`;
    bindStartButton();
    overlay.classList.remove("hidden");
  } else { // idle
    oCard.innerHTML = START_CARD;
    bindStartButton();
    overlay.classList.remove("hidden");
  }
}

/* ---------------- 開始ボタン / センサー許可 ---------------- */
async function requestMotion() {
  if (typeof DeviceMotionEvent !== "undefined" &&
      typeof DeviceMotionEvent.requestPermission === "function") {
    try {
      const res = await DeviceMotionEvent.requestPermission();
      motionGranted = res === "granted";
    } catch { motionGranted = false; }
  } else {
    motionGranted = true; // Android など：許可プロンプト不要
  }
  if (motionGranted) window.addEventListener("devicemotion", onMotion);
}

function bindStartButton() {
  const btn = document.getElementById("o-btn");
  if (!btn) return;
  btn.addEventListener("click", async () => {
    if (!motionGranted) await requestMotion();
    net.send({ type: "control", action: "start" });
    overlay.classList.add("hidden"); // 応答が来る前に閉じておく
  }, { once: true });
}
bindStartButton();

/* ---------------- 振り検知 ---------------- */
const SHAKE_DELTA = 13;      // 加速度差のしきい値（要調整）
const SHAKE_DEBOUNCE = 450;  // ms
let lastMag = 0, lastShakeAt = 0;

function onMotion(e) {
  const a = e.accelerationIncludingGravity || e.acceleration;
  if (!a) return;
  const mag = Math.hypot(a.x || 0, a.y || 0, a.z || 0);
  const delta = Math.abs(mag - lastMag);
  lastMag = mag;
  const now = performance.now();
  if (delta > SHAKE_DELTA && now - lastShakeAt > SHAKE_DEBOUNCE) {
    lastShakeAt = now;
    doShake(delta);
  }
}

function doShake(intensity) {
  net.send({ type: "shake", markerId, t: Date.now(), intensity });
  // 触覚フィードバック
  if (navigator.vibrate) navigator.vibrate(state.fishHere && state.fishHere.catchable ? 40 : 15);
}

shakeBtn.addEventListener("click", () => doShake(20));

/* ---------------- 金魚描画 ---------------- */
let localFish = null;
let lastX = W / 2;

function ensureLocalFish(typeName) {
  const type = FISH_TYPES.find((t) => t.name === typeName) || FISH_TYPES[0];
  if (localFish && localFish.type.name === typeName) return;
  localFish = engine.createFish(W / 2, H / 2);
  localFish.type = type;
  localFish.size = 2.0; // スマホでは大きく見せる
}

function drawFishView(t) {
  engine.drawWater();
  engine.drawBubbles();
  if (localFish) {
    const cx = W / 2, cy = H / 2;
    localFish.x = cx + Math.sin(t * 1.1) * W * 0.16;
    localFish.y = cy + Math.sin(t * 0.8) * H * 0.10;
    localFish.angle = localFish.x >= lastX ? -0.12 : Math.PI + 0.12;
    lastX = localFish.x;
    localFish.tailPhase += 0.28;
    engine.drawFish(localFish, !!(state.fishHere && state.fishHere.catchable));
  }
}

let lastTs = performance.now();
function loop(ts) {
  const t = ts / 1000;
  drawFishView(t);
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
