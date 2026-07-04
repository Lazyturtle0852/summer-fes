/**
 * デジタル金魚すくい — Web プロトタイプ
 * マウス or カメラ（MediaPipe Hands）
 */

import { CameraHandTracker, loadSavedHomography } from "./hand-camera.js";

const CONFIG = {
  playTimeSec: 30,
  fleeRadius: 95,
  fleeForce: 0.4,
  scoopRadius: 58,
  fishSpeed: 1.6,
  fishMaxSpeed: 3.0,
  wanderStrength: 0.07,
  // 金魚生成
  initialFish: 4,
  maxFish: 14,
  spawnIntervalMin: 1.6,
  spawnIntervalMax: 3.2,
  // 手の状態
  scoopDuration: 3.0,
  openBeforeScoop: 0.8,
  scoopCooldown: 1.2,
};

const HAND_PHASE = {
  OPEN: "open",
  READY: "ready",
  SCOOPING: "scooping",
  WAIT: "wait",
};

const canvas = document.getElementById("game");
const ctx = canvas.getContext("2d");
const W = canvas.width;
const H = canvas.height;

const hudTime = document.getElementById("hud-time");
const hudScore = document.getElementById("hud-score");
const hudHand = document.getElementById("hud-hand");
const hudScoopBar = document.getElementById("hud-scoop-bar");
const hudScoopFill = document.getElementById("hud-scoop-fill");
const overlayStart = document.getElementById("overlay-start");
const overlayResult = document.getElementById("overlay-result");
const resultCount = document.getElementById("result-count");
const resultMessage = document.getElementById("result-message");
const btnStart = document.getElementById("btn-start");
const btnRetry = document.getElementById("btn-retry");
const subtitleEl = document.querySelector(".subtitle");
const modeTabs = document.querySelectorAll(".mode-tab");
const cameraPreview = document.getElementById("camera-preview");
const cameraVideo = document.getElementById("camera-video");
const cameraStatus = document.getElementById("camera-status");
const overlayHowto = document.getElementById("overlay-howto");

const params = new URLSearchParams(location.search);
let inputMode = params.get("mode") === "mouse" ? "mouse" : "camera";
let cameraTracker = null;
let cameraReady = false;
let wasFist = false;
let cameraInitPromise = null;

const FISH_TYPES = [
  { name: "akademe", body: "#ef5a1a", body2: "#ff8a3d", fin: "#ff9d52", sarasa: false },
  { name: "wakin", body: "#e23c14", body2: "#ff6a3a", fin: "#ff8a52", sarasa: false },
  { name: "sarasa", body: "#ee3b2f", body2: "#ff6a4d", fin: "#ffb38f", sarasa: true },
  { name: "sarasa2", body: "#f2541b", body2: "#ff8347", fin: "#ffc7a0", sarasa: true },
  { name: "demekin", body: "#2a2a2e", body2: "#454552", fin: "#3a3a44", sarasa: false, demekin: true },
  { name: "shiro", body: "#f3efe6", body2: "#ffffff", fin: "#ffe9da", sarasa: false, white: true },
];

let fishes = [];
let ripples = [];
let plants = [];
let bubbles = [];
let score = 0;
let timeLeft = CONFIG.playTimeSec;
let playing = false;
let lastTimestamp = 0;
let timerAccumulator = 0;
let spawnTimer = 0;
let nextSpawnIn = CONFIG.spawnIntervalMin;

const hand = {
  x: W / 2,
  y: H / 2,
  visible: false,
  phase: HAND_PHASE.OPEN,
  openTime: 0,
  scoopTimeLeft: 0,
  waitTimeLeft: 0,
};

function rand(min, max) {
  return min + Math.random() * (max - min);
}

function dist(x1, y1, x2, y2) {
  return Math.hypot(x2 - x1, y2 - y1);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function activeFishCount() {
  return fishes.filter((f) => !f.caught).length;
}

function createFish(x, y) {
  const type = FISH_TYPES[Math.floor(Math.random() * FISH_TYPES.length)];
  const size = rand(0.85, 1.25);
  const angle = rand(0, Math.PI * 2);
  const speed = rand(0.8, 1.4);
  return {
    x: x ?? rand(70, W - 70),
    y: y ?? rand(70, H - 70),
    vx: Math.cos(angle) * speed,
    vy: Math.sin(angle) * speed,
    angle,
    tailPhase: rand(0, Math.PI * 2),
    size,
    type,
    caught: false,
    catchAnim: 0,
    sarasaSeed: rand(0, 100),
    spawnAnim: 0,
  };
}

function spawnFishFromEdge() {
  if (activeFishCount() >= CONFIG.maxFish) return;

  const edge = Math.floor(Math.random() * 4);
  const pad = 30;
  let x, y, vx, vy;

  switch (edge) {
    case 0:
      x = rand(pad, W - pad); y = -25;
      vx = rand(-0.5, 0.5); vy = rand(0.8, 1.6);
      break;
    case 1:
      x = W + 25; y = rand(pad, H - pad);
      vx = rand(-1.6, -0.8); vy = rand(-0.5, 0.5);
      break;
    case 2:
      x = rand(pad, W - pad); y = H + 25;
      vx = rand(-0.5, 0.5); vy = rand(-1.6, -0.8);
      break;
    default:
      x = -25; y = rand(pad, H - pad);
      vx = rand(0.8, 1.6); vy = rand(-0.5, 0.5);
  }

  const fish = createFish(x, y);
  fish.vx = vx;
  fish.vy = vy;
  fish.angle = Math.atan2(vy, vx);
  fish.spawnAnim = 1;
  fishes.push(fish);
  spawnRipple(x, y);
}

function buildScenery() {
  plants = [
    { x: 95, y: 90, r: 1.15 },
    { x: W - 120, y: 130, r: 1.0 },
    { x: 140, y: H - 110, r: 0.95 },
    { x: W - 95, y: H - 95, r: 1.1 },
  ];
  ripples = [];
  for (let i = 0; i < 7; i++) {
    ripples.push({
      x: rand(80, W - 80),
      y: rand(70, H - 70),
      baseR: rand(34, 70),
      phase: rand(0, Math.PI * 2),
      speed: rand(0.3, 0.7),
      rings: Math.random() > 0.5 ? 2 : 1,
    });
  }
  bubbles = [];
  for (let i = 0; i < 26; i++) {
    bubbles.push({
      x: rand(20, W - 20),
      y: rand(20, H - 20),
      r: rand(1.5, 4.5),
      a: rand(0.15, 0.5),
    });
  }
}

function resetHand() {
  hand.phase = HAND_PHASE.OPEN;
  hand.openTime = 0;
  hand.scoopTimeLeft = 0;
  hand.waitTimeLeft = 0;
  hand.visible = false;
}

function resetGame() {
  fishes = Array.from({ length: CONFIG.initialFish }, () => createFish());
  buildScenery();
  score = 0;
  timeLeft = CONFIG.playTimeSec;
  timerAccumulator = 0;
  spawnTimer = 0;
  nextSpawnIn = rand(CONFIG.spawnIntervalMin, CONFIG.spawnIntervalMax);
  resetHand();
  updateHud();
}

function canActivateScoop() {
  return (
    hand.phase === HAND_PHASE.READY &&
    hand.openTime >= CONFIG.openBeforeScoop
  );
}

function isScooping() {
  return hand.phase === HAND_PHASE.SCOOPING;
}

function activateScoop() {
  if (!canActivateScoop()) return false;
  hand.phase = HAND_PHASE.SCOOPING;
  hand.scoopTimeLeft = CONFIG.scoopDuration;
  hand.openTime = 0;
  updateHud();
  return true;
}

function updateHandState(dt, cameraInput = null) {
  if (hand.phase === HAND_PHASE.SCOOPING) {
    hand.scoopTimeLeft -= dt;
    if (hand.scoopTimeLeft <= 0) {
      hand.phase = HAND_PHASE.WAIT;
      hand.waitTimeLeft = CONFIG.scoopCooldown;
      hand.scoopTimeLeft = 0;
    }
    return;
  }

  if (hand.phase === HAND_PHASE.WAIT) {
    hand.waitTimeLeft -= dt;
    if (hand.waitTimeLeft <= 0) {
      hand.phase = HAND_PHASE.OPEN;
      hand.openTime = 0;
    }
    return;
  }

  if (cameraInput) {
    if (cameraInput.palmOpen) {
      hand.openTime += dt;
      hand.phase =
        hand.openTime >= CONFIG.openBeforeScoop
          ? HAND_PHASE.READY
          : HAND_PHASE.OPEN;
    } else if (hand.phase === HAND_PHASE.OPEN) {
      hand.openTime = 0;
    }

    if (cameraInput.fist && !wasFist && canActivateScoop()) {
      activateScoop();
    }
    wasFist = cameraInput.fist;
    return;
  }

  hand.openTime += dt;
  if (hand.openTime >= CONFIG.openBeforeScoop) {
    hand.phase = HAND_PHASE.READY;
  } else {
    hand.phase = HAND_PHASE.OPEN;
  }
}

function updateHud() {
  hudTime.textContent = Math.ceil(timeLeft).toString();
  hudScore.textContent = score.toString();

  const labels = {
    [HAND_PHASE.OPEN]: "パー",
    [HAND_PHASE.READY]: "グー可",
    [HAND_PHASE.SCOOPING]: "すくい中",
    [HAND_PHASE.WAIT]: "待機中",
  };

  hudHand.textContent = labels[hand.phase] ?? "パー";
  hudHand.className = "hand-badge " + hand.phase;

  if (hand.phase === HAND_PHASE.SCOOPING) {
    hudScoopBar.classList.remove("hidden");
    const ratio = hand.scoopTimeLeft / CONFIG.scoopDuration;
    hudScoopFill.style.width = `${clamp(ratio, 0, 1) * 100}%`;
  } else {
    hudScoopBar.classList.add("hidden");
  }
}

function getResultMessage(n) {
  if (n >= 10) return "金魚すくいの達人！ 🏆";
  if (n >= 7) return "なかなかの腕前！ ✨";
  if (n >= 4) return "いい調子！ 🎐";
  if (n >= 1) return "もうちょっと！ 💪";
  return "金魚が逃げちゃった… 🐟";
}

function endGame() {
  playing = false;
  if (cameraTracker) cameraTracker.stop();
  resultCount.textContent = score.toString();
  resultMessage.textContent = getResultMessage(score);
  overlayResult.classList.remove("hidden");
}

async function startGame() {
  resetGame();
  wasFist = false;
  overlayStart.classList.add("hidden");
  overlayResult.classList.add("hidden");
  playing = true;
  lastTimestamp = performance.now();

  if (inputMode === "camera") {
    try {
      if (!cameraTracker) {
        await ensureCameraInit();
      }
      await cameraTracker.start();
      cameraPreview?.classList.remove("hidden");
    } catch (err) {
      console.error(err);
      playing = false;
      overlayStart.classList.remove("hidden");
      alert(
        "カメラを起動できませんでした。ブラウザの権限を確認するか、?mode=mouse でマウス操作を試してください。"
      );
      return;
    }
  }

  requestAnimationFrame(loop);
}

function updateFish(fish, dt) {
  if (fish.spawnAnim > 0) {
    fish.spawnAnim = Math.max(0, fish.spawnAnim - dt * 2);
  }

  if (fish.caught) {
    fish.catchAnim += dt * 3;
    fish.y -= dt * 110;
    fish.x += Math.sin(fish.catchAnim * 8) * dt * 40;
    fish.tailPhase += dt * 22;
    return;
  }

  const d = dist(fish.x, fish.y, hand.x, hand.y);
  let ax = 0;
  let ay = 0;

  if (hand.visible && d < CONFIG.fleeRadius && d > 0) {
    const strength = (1 - d / CONFIG.fleeRadius) * CONFIG.fleeForce;
    ax += ((fish.x - hand.x) / d) * strength * 60;
    ay += ((fish.y - hand.y) / d) * strength * 60;
  }

  ax += (Math.random() - 0.5) * CONFIG.wanderStrength * 60;
  ay += (Math.random() - 0.5) * CONFIG.wanderStrength * 60;

  fish.vx += ax * dt;
  fish.vy += ay * dt;

  const speed = Math.hypot(fish.vx, fish.vy);
  const maxSp = CONFIG.fishMaxSpeed;
  if (speed > maxSp) {
    fish.vx = (fish.vx / speed) * maxSp;
    fish.vy = (fish.vy / speed) * maxSp;
  } else if (speed < CONFIG.fishSpeed * 0.3) {
    fish.vx += Math.cos(fish.angle) * 0.5;
    fish.vy += Math.sin(fish.angle) * 0.5;
  }

  fish.x += fish.vx;
  fish.y += fish.vy;
  fish.angle = Math.atan2(fish.vy, fish.vx);
  fish.tailPhase += dt * (8 + speed * 2.5);

  const pad = 26;
  if (fish.x < pad) { fish.x = pad; fish.vx = Math.abs(fish.vx); }
  if (fish.x > W - pad) { fish.x = W - pad; fish.vx = -Math.abs(fish.vx); }
  if (fish.y < pad) { fish.y = pad; fish.vy = Math.abs(fish.vy); }
  if (fish.y > H - pad) { fish.y = H - pad; fish.vy = -Math.abs(fish.vy); }
}

function tryScoop() {
  if (!isScooping()) return;
  for (const fish of fishes) {
    if (fish.caught) continue;
    if (dist(fish.x, fish.y, hand.x, hand.y) < CONFIG.scoopRadius) {
      fish.caught = true;
      score++;
      spawnRipple(fish.x, fish.y);
      updateHud();
    }
  }
}

function spawnRipple(x, y) {
  ripples.push({ x, y, baseR: 12, phase: 0, speed: 2.2, rings: 1, transient: true, life: 1 });
}

function updateSpawning(dt) {
  spawnTimer += dt;
  if (spawnTimer >= nextSpawnIn) {
    spawnTimer = 0;
    nextSpawnIn = rand(CONFIG.spawnIntervalMin, CONFIG.spawnIntervalMax);
    spawnFishFromEdge();
  }
}

/* ---------- 描画 ---------- */

function drawWater() {
  const grd = ctx.createLinearGradient(0, 0, 0, H);
  grd.addColorStop(0, "#cfeefb");
  grd.addColorStop(0.45, "#a9e0f4");
  grd.addColorStop(1, "#7fc9e8");
  ctx.fillStyle = grd;
  ctx.fillRect(0, 0, W, H);

  const glow = ctx.createRadialGradient(W * 0.32, H * 0.28, 20, W * 0.32, H * 0.28, W * 0.5);
  glow.addColorStop(0, "rgba(255,255,255,0.35)");
  glow.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);
}

function drawRipples(t) {
  for (let i = ripples.length - 1; i >= 0; i--) {
    const rp = ripples[i];
    if (rp.transient) {
      rp.life -= 0.018;
      if (rp.life <= 0) { ripples.splice(i, 1); continue; }
      const r = rp.baseR + (1 - rp.life) * 60;
      ctx.strokeStyle = `rgba(255,255,255,${0.5 * rp.life})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(rp.x, rp.y, r, 0, Math.PI * 2);
      ctx.stroke();
      continue;
    }
    const pulse = Math.sin(t * rp.speed + rp.phase) * 5;
    for (let k = 0; k < rp.rings; k++) {
      const r = rp.baseR + k * 13 + pulse;
      ctx.strokeStyle = `rgba(255,255,255,${0.22 - k * 0.06})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(rp.x, rp.y, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = `rgba(90,170,205,${0.18 - k * 0.05})`;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(rp.x, rp.y, r - 3, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
}

function drawBubbles() {
  for (const b of bubbles) {
    ctx.fillStyle = `rgba(255,255,255,${b.a})`;
    ctx.beginPath();
    ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawPlant(p) {
  ctx.save();
  ctx.translate(p.x, p.y);
  ctx.scale(p.r, p.r);
  const leaves = [
    { x: 0, y: 0, w: 22, h: 28, rot: 0, c: "#3f9d4f" },
    { x: -20, y: 6, w: 18, h: 24, rot: -0.5, c: "#4caf5a" },
    { x: 18, y: 8, w: 18, h: 23, rot: 0.5, c: "#368a44" },
    { x: -8, y: 18, w: 17, h: 22, rot: -0.2, c: "#56b863" },
    { x: 10, y: 18, w: 16, h: 21, rot: 0.25, c: "#449b52" },
  ];
  for (const lf of leaves) {
    ctx.save();
    ctx.translate(lf.x, lf.y);
    ctx.rotate(lf.rot);
    const g = ctx.createLinearGradient(0, -lf.h, 0, lf.h);
    g.addColorStop(0, "#6fc77b");
    g.addColorStop(1, lf.c);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.ellipse(0, 0, lf.w / 2, lf.h / 2, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "rgba(20,80,30,0.25)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, -lf.h / 2 + 2);
    ctx.lineTo(0, lf.h / 2 - 2);
    ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
}

function fishBodyPath(L, Bw) {
  ctx.beginPath();
  ctx.moveTo(L * 0.52, 0);
  ctx.bezierCurveTo(L * 0.5, -Bw * 0.72, L * 0.18, -Bw, -L * 0.05, -Bw * 0.9);
  ctx.bezierCurveTo(-L * 0.3, -Bw * 0.78, -L * 0.4, -Bw * 0.3, -L * 0.45, 0);
  ctx.bezierCurveTo(-L * 0.4, Bw * 0.3, -L * 0.3, Bw * 0.78, -L * 0.05, Bw * 0.9);
  ctx.bezierCurveTo(L * 0.18, Bw, L * 0.5, Bw * 0.72, L * 0.52, 0);
  ctx.closePath();
}

function drawTail(L, Bw, fin, wag) {
  ctx.fillStyle = fin;
  const base = -L * 0.38;
  const lobes = [
    { ang: -0.62, len: L * 0.92, w: Bw * 1.05 },
    { ang: -0.22, len: L * 1.12, w: Bw * 1.15 },
    { ang: 0.22, len: L * 1.12, w: Bw * 1.15 },
    { ang: 0.62, len: L * 0.92, w: Bw * 1.05 },
  ];
  for (const lb of lobes) {
    ctx.save();
    ctx.translate(base, 0);
    ctx.rotate(lb.ang + wag * 0.03);
    const tipWag = wag * 1.6 * (lb.ang < 0 ? -1 : 1);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.bezierCurveTo(-lb.len * 0.45, -lb.w, -lb.len * 0.9, -lb.w * 0.55 + tipWag, -lb.len, tipWag);
    ctx.bezierCurveTo(-lb.len * 0.9, lb.w * 0.55 + tipWag, -lb.len * 0.45, lb.w, 0, 0);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
}

function drawPectorals(L, Bw, fin, wag) {
  ctx.fillStyle = fin;
  for (const side of [1, -1]) {
    ctx.save();
    ctx.translate(L * 0.12, side * Bw * 0.55);
    ctx.rotate(side * (0.5 + wag * 0.04));
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.bezierCurveTo(L * 0.05, side * Bw * 0.9, -L * 0.2, side * Bw * 1.1, -L * 0.32, side * Bw * 0.4);
    ctx.bezierCurveTo(-L * 0.2, side * Bw * 0.2, -L * 0.05, side * Bw * 0.1, 0, 0);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
}

function drawFishShadow(fish) {
  const L = 34 * fish.size;
  const Bw = 11 * fish.size;
  const alpha = fish.caught ? Math.max(0, 0.18 - fish.catchAnim * 0.1) : 0.16;
  if (alpha <= 0) return;
  ctx.save();
  ctx.translate(fish.x + 9, fish.y + 13);
  ctx.rotate(fish.angle);
  ctx.globalAlpha = alpha;
  ctx.fillStyle = "#0c3a52";
  fishBodyPath(L, Bw);
  ctx.fill();
  ctx.restore();
}

function drawFish(fish) {
  if (fish.caught && fish.y < -50) return;

  const L = 34 * fish.size;
  const Bw = 11 * fish.size;
  const wag = Math.sin(fish.tailPhase) * 5 * fish.size;
  let alpha = fish.caught ? Math.max(0, 1 - fish.catchAnim * 0.45) : 1;
  if (fish.spawnAnim > 0) alpha *= 1 - fish.spawnAnim * 0.5;
  const ty = fish.type;

  ctx.save();
  ctx.translate(fish.x, fish.y);
  ctx.rotate(fish.angle);
  ctx.globalAlpha = alpha;

  ctx.globalAlpha = alpha * 0.55;
  drawTail(L, Bw, ty.fin, wag);
  drawPectorals(L, Bw, ty.fin, wag * 0.6);
  ctx.globalAlpha = alpha;

  const bg = ctx.createLinearGradient(0, -Bw, 0, Bw);
  bg.addColorStop(0, ty.body2);
  bg.addColorStop(0.5, ty.body);
  bg.addColorStop(1, ty.body);
  ctx.fillStyle = bg;
  fishBodyPath(L, Bw);
  ctx.fill();
  ctx.strokeStyle = ty.white ? "rgba(150,170,180,0.5)" : "rgba(120,40,10,0.28)";
  ctx.lineWidth = 1.2 * fish.size;
  fishBodyPath(L, Bw);
  ctx.stroke();

  if (ty.sarasa) {
    ctx.save();
    fishBodyPath(L, Bw);
    ctx.clip();
    ctx.fillStyle = "rgba(255,255,255,0.92)";
    ctx.beginPath();
    ctx.ellipse(-L * 0.12, -Bw * 0.1, L * 0.26, Bw * 0.9, 0.3 + fish.sarasaSeed * 0.01, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(L * 0.28, Bw * 0.2, L * 0.14, Bw * 0.5, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  ctx.strokeStyle = "rgba(255,255,255,0.35)";
  ctx.lineWidth = 1.5 * fish.size;
  ctx.beginPath();
  ctx.moveTo(L * 0.4, 0);
  ctx.lineTo(-L * 0.3, 0);
  ctx.stroke();

  const hg = ctx.createRadialGradient(L * 0.35, 0, 1, L * 0.35, 0, L * 0.4);
  hg.addColorStop(0, "rgba(255,255,255,0.18)");
  hg.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = hg;
  fishBodyPath(L, Bw);
  ctx.fill();

  const eyeX = L * 0.34;
  const eyeY = Bw * 0.55;
  const eyeR = (ty.demekin ? 3.2 : 2.2) * fish.size;
  ctx.fillStyle = "#15151a";
  ctx.beginPath();
  ctx.arc(eyeX, eyeY, eyeR, 0, Math.PI * 2);
  ctx.arc(eyeX, -eyeY, eyeR, 0, Math.PI * 2);
  ctx.fill();
  if (ty.demekin) {
    ctx.strokeStyle = "rgba(0,0,0,0.35)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(eyeX, eyeY, eyeR + 1.2, 0, Math.PI * 2);
    ctx.arc(eyeX, -eyeY, eyeR + 1.2, 0, Math.PI * 2);
    ctx.stroke();
  }

  ctx.restore();
}

function drawPoi() {
  ctx.save();
  ctx.translate(hand.x, hand.y);
  const r = CONFIG.scoopRadius;

  ctx.fillStyle = "rgba(255,255,255,0.32)";
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = "#c98a3c";
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = "#a96a22";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(0, 0, r + 2.5, 0, Math.PI * 2);
  ctx.stroke();

  const hx = r * 0.7;
  const hy = r * 0.7;
  ctx.strokeStyle = "#caa15e";
  ctx.lineWidth = 7;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(hx, hy);
  ctx.lineTo(hx + 34, hy + 34);
  ctx.stroke();

  ctx.restore();
}

function drawOpenHand() {
  ctx.save();
  ctx.translate(hand.x, hand.y);

  if (hand.phase === HAND_PHASE.READY) {
    ctx.strokeStyle = "rgba(255,180,80,0.35)";
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.arc(0, 0, 28, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  ctx.strokeStyle = "rgba(60,150,190,0.15)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(0, 0, CONFIG.fleeRadius, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = "rgba(255,222,196,0.9)";
  ctx.strokeStyle = "rgba(214,150,110,0.7)";
  ctx.lineWidth = 1.5;
  for (let i = -2; i <= 2; i++) {
    ctx.beginPath();
    ctx.ellipse(i * 8, -10, 4.5, 13, i * 0.18, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.ellipse(0, 5, 15, 11, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function drawHand() {
  if (!hand.visible) return;
  if (isScooping()) drawPoi();
  else drawOpenHand();
}

function drawTimerBar() {
  if (!playing) return;
  const ratio = timeLeft / CONFIG.playTimeSec;
  const barW = W - 40;
  ctx.fillStyle = "rgba(255,255,255,0.35)";
  ctx.fillRect(20, H - 16, barW, 5);
  ctx.fillStyle = ratio > 0.3 ? "#ff7a2e" : "#e23c14";
  ctx.fillRect(20, H - 16, barW * ratio, 5);
}

function renderScene(t) {
  drawWater();
  for (const p of plants) drawPlant(p);
  drawRipples(t);
  drawBubbles();
  for (const f of fishes) drawFishShadow(f);
  for (const f of fishes) drawFish(f);
  drawHand();
  drawTimerBar();
}

function loop(timestamp) {
  if (!playing) return;

  const dt = Math.min((timestamp - lastTimestamp) / 1000, 0.05);
  lastTimestamp = timestamp;
  const t = timestamp / 1000;

  timerAccumulator += dt;
  if (timerAccumulator >= 1) {
    timeLeft -= 1;
    timerAccumulator -= 1;
    updateHud();
    if (timeLeft <= 0) {
      endGame();
      renderScene(t);
      return;
    }
  }

  let cameraInput = null;
  if (inputMode === "camera" && cameraTracker) {
    const s = cameraTracker.update(timestamp, W, H);
    if (s.visible) {
      hand.x = clamp(s.x, 0, W);
      hand.y = clamp(s.y, 0, H);
      hand.visible = true;
      cameraInput = { palmOpen: s.palmOpen, fist: s.fist };
    } else {
      hand.visible = false;
      cameraInput = { palmOpen: false, fist: false };
    }
  }

  updateHandState(dt, cameraInput);
  updateSpawning(dt);
  if (isScooping()) tryScoop();

  fishes.forEach((f) => updateFish(f, dt));
  fishes = fishes.filter((f) => !f.caught || f.y > -50);

  updateHud();
  renderScene(t);
  requestAnimationFrame(loop);
}

function setHandPos(clientX, clientY) {
  if (inputMode !== "mouse") return;
  const rect = canvas.getBoundingClientRect();
  hand.x = clamp(((clientX - rect.left) / rect.width) * W, 0, W);
  hand.y = clamp(((clientY - rect.top) / rect.height) * H, 0, H);
  hand.visible = true;
}

function bindMouseInput() {
  canvas.addEventListener("mousemove", (e) => {
    if (!playing || inputMode !== "mouse") return;
    setHandPos(e.clientX, e.clientY);
  });

  canvas.addEventListener("mousedown", (e) => {
    if (!playing || inputMode !== "mouse") return;
    setHandPos(e.clientX, e.clientY);
    activateScoop();
  });

  canvas.addEventListener("mouseleave", () => {
    if (inputMode === "mouse") hand.visible = false;
  });

  canvas.addEventListener("touchstart", (e) => {
    if (!playing || inputMode !== "mouse") return;
    e.preventDefault();
    const tch = e.touches[0];
    setHandPos(tch.clientX, tch.clientY);
    activateScoop();
  }, { passive: false });

  canvas.addEventListener("touchmove", (e) => {
    if (!playing || inputMode !== "mouse") return;
    e.preventDefault();
    const tch = e.touches[0];
    setHandPos(tch.clientX, tch.clientY);
    if (isScooping()) tryScoop();
  }, { passive: false });
}

async function ensureCameraInit() {
  if (cameraInitPromise) return cameraInitPromise;
  cameraInitPromise = (async () => {
    cameraTracker = new CameraHandTracker({
      videoEl: cameraVideo,
      onStatus: (msg) => {
        if (cameraStatus) cameraStatus.textContent = msg;
      },
    });
    await cameraTracker.init();
    cameraReady = true;
  })();
  return cameraInitPromise;
}

function updateModeUi() {
  const isCamera = inputMode === "camera";
  modeTabs.forEach((tab) => {
    const active = tab.dataset.mode === inputMode;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", active ? "true" : "false");
  });

  if (subtitleEl) {
    subtitleEl.textContent = isCamera
      ? "カメラ + MediaPipe — 手のひらで操作"
      : "マウス = 手";
  }

  if (overlayHowto) {
    overlayHowto.innerHTML = isCamera
      ? `<li><span class="howto-icon open">✋</span> 手を開く（パー）→ 金魚が逃げる</li>
         <li><span class="howto-icon scoop">✊</span> グーに握る → <strong>3秒間</strong>だけすくえる</li>
         <li><span class="howto-icon wait">⏳</span> すくったあとは、また開いてから次のグーへ</li>
         <li><span class="howto-icon time">⏱</span> 30秒で何匹取れるか競おう</li>`
      : `<li><span class="howto-icon open">✋</span> 手を開く（通常）→ 金魚が逃げる</li>
         <li><span class="howto-icon scoop">✊</span> クリックでグー → <strong>3秒間</strong>だけすくえる</li>
         <li><span class="howto-icon wait">⏳</span> すくったあとは、また開いてから次のグーへ</li>
         <li><span class="howto-icon time">⏱</span> 30秒で何匹取れるか競おう</li>`;
  }

  cameraPreview?.classList.toggle("hidden", !isCamera);
  if (cameraStatus && isCamera) {
    cameraStatus.textContent = cameraReady
      ? "MediaPipe 準備完了"
      : "MediaPipe を読み込み中…";
  }

  const cardLead = document.querySelector(".card-lead");
  if (cardLead) {
    cardLead.innerHTML = isCamera
      ? "カメラに<strong>手</strong>を映して操作してください。"
      : "マウスを<strong>手</strong>として動かしてください。";
  }
}

function setInputMode(mode) {
  if (mode === inputMode) return;
  inputMode = mode;
  wasFist = false;
  if (cameraTracker) cameraTracker.stop();
  if (playing && inputMode === "mouse") {
    hand.visible = false;
  }
  const url = new URL(location.href);
  url.searchParams.set("mode", mode);
  history.replaceState(null, "", url);
  updateModeUi();
  if (inputMode === "camera") {
    ensureCameraInit().catch((err) => {
      console.error(err);
      if (cameraStatus) cameraStatus.textContent = "MediaPipe の読み込みに失敗";
    });
  }
}

btnStart.addEventListener("click", () => startGame());
btnRetry.addEventListener("click", () => startGame());

modeTabs.forEach((tab) => {
  tab.addEventListener("click", () => setInputMode(tab.dataset.mode));
});

bindMouseInput();
updateModeUi();

if (inputMode === "camera") {
  ensureCameraInit().catch((err) => {
    console.error(err);
    if (cameraStatus) cameraStatus.textContent = "MediaPipe の読み込みに失敗";
  });
  if (loadSavedHomography() && cameraStatus) {
    cameraStatus.textContent += " · キャリブ設定あり";
  }
}

function previewFrame() {
  resetGame();
  overlayStart.classList.add("hidden");
  hand.x = W * 0.62;
  hand.y = H * 0.45;
  hand.visible = true;
  hand.phase = HAND_PHASE.SCOOPING;
  hand.scoopTimeLeft = 2.1;
  fishes.forEach((f, i) => {
    f.angle = (i / fishes.length) * Math.PI * 2;
    f.tailPhase = i;
  });
  updateHud();
  renderScene(1.2);
}

const paramsPreview = new URLSearchParams(location.search);
if (paramsPreview.get("preview") === "1") {
  previewFrame();
} else {
  drawWater();
  buildScenery();
  renderScene(0);
  updateHud();
}
