/**
 * PoolEngine — 金魚プールのシミュレーション + 描画（再利用可能エンジン）
 *
 * 由来: web/js/game.js（MediaPipe デモ）の金魚シミュ/描画を、
 *       単一の「手」から複数の「ポインタ（＝スマホのポイ）」対応へ一般化して
 *       クラス化したもの。projector.js から利用する。
 *
 * ポインタ = { x, y, visible, durability }（durability は 0..100、ポイの破れ具合）
 */

export const CONFIG = {
  // プール寸法（キャンバス論理サイズ）
  W: 960,
  H: 540,
  // 金魚の遊泳
  fleeRadius: 140,
  fleeForce: 0.14,
  fishSpeed: 1.2,
  fishMaxSpeed: 2.0,
  wanderStrength: 0.07,
  // 生成
  initialFish: 4,
  maxFish: 14,
  spawnIntervalMin: 1.6,
  spawnIntervalMax: 3.2,
  // すくい判定・タイミング（本番調整ポイント）
  playTimeSec: 45,
  scoopRadius: 90,          // この距離内の金魚が「ポイの真下」
  lingerDamping: 0.82,      // 真下の金魚を減速させ「重なり時間」を長くする（1で無効・小さいほど強く止まる）
  catchCyclePeriod: 1.3,    // 金魚が真下に居る間に繰り返す「取り頃」の周期
  catchWindowDuration: 0.95, // そのうち取り頃（振ってよい窓）の長さ
  shakeCooldown: 0.5,       // 連続シェイク抑制
  // ポイの耐久
  poiMaxDurability: 100,
  poiDamagePerMiss: 12,
};

export const FISH_TYPES = [
  { name: "akademe", body: "#ef5a1a", body2: "#ff8a3d", fin: "#ff9d52", sarasa: false },
  { name: "wakin", body: "#e23c14", body2: "#ff6a3a", fin: "#ff8a52", sarasa: false },
  { name: "sarasa", body: "#ee3b2f", body2: "#ff6a4d", fin: "#ffb38f", sarasa: true },
  { name: "sarasa2", body: "#f2541b", body2: "#ff8347", fin: "#ffc7a0", sarasa: true },
  { name: "demekin", body: "#2a2a2e", body2: "#454552", fin: "#3a3a44", sarasa: false, demekin: true },
  { name: "shiro", body: "#f3efe6", body2: "#ffffff", fin: "#ffe9da", sarasa: false, white: true },
];

const rand = (min, max) => min + Math.random() * (max - min);
const dist = (x1, y1, x2, y2) => Math.hypot(x2 - x1, y2 - y1);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

let FISH_SEQ = 1;

export class PoolEngine {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.W = canvas.width;
    this.H = canvas.height;
    this.fishes = [];
    this.ripples = [];
    this.plants = [];
    this.bubbles = [];
    this.spawnTimer = 0;
    this.nextSpawnIn = CONFIG.spawnIntervalMin;
    this.buildScenery();
  }

  reset() {
    this.fishes = Array.from({ length: CONFIG.initialFish }, () => this.createFish());
    this.buildScenery();
    this.spawnTimer = 0;
    this.nextSpawnIn = rand(CONFIG.spawnIntervalMin, CONFIG.spawnIntervalMax);
  }

  activeFishCount() {
    return this.fishes.filter((f) => !f.caught).length;
  }

  createFish(x, y) {
    const type = FISH_TYPES[Math.floor(Math.random() * FISH_TYPES.length)];
    const angle = rand(0, Math.PI * 2);
    const speed = rand(0.8, 1.4);
    return {
      id: FISH_SEQ++,
      x: x ?? rand(70, this.W - 70),
      y: y ?? rand(70, this.H - 70),
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      angle,
      tailPhase: rand(0, Math.PI * 2),
      size: rand(0.85, 1.25),
      type,
      caught: false,
      catchAnim: 0,
      sarasaSeed: rand(0, 100),
      spawnAnim: 0,
    };
  }

  spawnFishFromEdge() {
    if (this.activeFishCount() >= CONFIG.maxFish) return;
    const W = this.W, H = this.H;
    const edge = Math.floor(Math.random() * 4);
    const pad = 30;
    let x, y, vx, vy;
    switch (edge) {
      case 0: x = rand(pad, W - pad); y = -25; vx = rand(-0.5, 0.5); vy = rand(0.8, 1.6); break;
      case 1: x = W + 25; y = rand(pad, H - pad); vx = rand(-1.6, -0.8); vy = rand(-0.5, 0.5); break;
      case 2: x = rand(pad, W - pad); y = H + 25; vx = rand(-0.5, 0.5); vy = rand(-1.6, -0.8); break;
      default: x = -25; y = rand(pad, H - pad); vx = rand(0.8, 1.6); vy = rand(-0.5, 0.5);
    }
    const fish = this.createFish(x, y);
    fish.vx = vx; fish.vy = vy;
    fish.angle = Math.atan2(vy, vx);
    fish.spawnAnim = 1;
    this.fishes.push(fish);
    this.spawnRipple(x, y);
  }

  buildScenery() {
    const W = this.W, H = this.H;
    this.plants = [
      { x: 95, y: 90, r: 1.15 },
      { x: W - 120, y: 130, r: 1.0 },
      { x: 140, y: H - 110, r: 0.95 },
      { x: W - 95, y: H - 95, r: 1.1 },
    ];
    this.ripples = [];
    for (let i = 0; i < 7; i++) {
      this.ripples.push({
        x: rand(80, W - 80), y: rand(70, H - 70),
        baseR: rand(34, 70), phase: rand(0, Math.PI * 2),
        speed: rand(0.3, 0.7), rings: Math.random() > 0.5 ? 2 : 1,
      });
    }
    this.bubbles = [];
    for (let i = 0; i < 26; i++) {
      this.bubbles.push({ x: rand(20, W - 20), y: rand(20, H - 20), r: rand(1.5, 4.5), a: rand(0.15, 0.5) });
    }
  }

  spawnRipple(x, y) {
    this.ripples.push({ x, y, baseR: 12, phase: 0, speed: 2.2, rings: 1, transient: true, life: 1 });
  }

  updateSpawning(dt) {
    this.spawnTimer += dt;
    if (this.spawnTimer >= this.nextSpawnIn) {
      this.spawnTimer = 0;
      this.nextSpawnIn = rand(CONFIG.spawnIntervalMin, CONFIG.spawnIntervalMax);
      this.spawnFishFromEdge();
    }
  }

  /** pointers: [{x,y,visible}] — 可視ポインタから金魚が逃げる */
  updateFish(fish, dt, pointers) {
    const W = this.W, H = this.H;
    if (fish.spawnAnim > 0) fish.spawnAnim = Math.max(0, fish.spawnAnim - dt * 2);

    if (fish.caught) {
      fish.catchAnim += dt * 3;
      fish.y -= dt * 110;
      fish.x += Math.sin(fish.catchAnim * 8) * dt * 40;
      fish.tailPhase += dt * 22;
      return;
    }

    let ax = 0, ay = 0;
    let nearest = Infinity;
    for (const p of pointers) {
      if (!p.visible) continue;
      const d = dist(fish.x, fish.y, p.x, p.y);
      if (d < nearest) nearest = d;
      // 「ポイの真下」より外側でだけ、やんわり逃げる（真下では逃げない）
      if (d > CONFIG.scoopRadius && d < CONFIG.fleeRadius && d > 0) {
        const strength = (1 - d / CONFIG.fleeRadius) * CONFIG.fleeForce;
        ax += ((fish.x - p.x) / d) * strength * 60;
        ay += ((fish.y - p.y) / d) * strength * 60;
      }
    }

    // 真下に重なっている間は、うろつきを抑えてその場にとどまらせる
    const lingering = nearest < CONFIG.scoopRadius;
    const wander = lingering ? CONFIG.wanderStrength * 0.15 : CONFIG.wanderStrength;
    ax += (Math.random() - 0.5) * wander * 60;
    ay += (Math.random() - 0.5) * wander * 60;

    fish.vx += ax * dt;
    fish.vy += ay * dt;

    // 真下では減速 → 重なり時間が長くなり、タイミングを合わせやすい
    if (lingering) {
      fish.vx *= CONFIG.lingerDamping;
      fish.vy *= CONFIG.lingerDamping;
    }

    const speed = Math.hypot(fish.vx, fish.vy);
    const maxSp = CONFIG.fishMaxSpeed;
    if (speed > maxSp) {
      fish.vx = (fish.vx / speed) * maxSp;
      fish.vy = (fish.vy / speed) * maxSp;
    } else if (!lingering && speed < CONFIG.fishSpeed * 0.3) {
      // とどまり中は再加速しない（止まっていてほしい）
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

  /** dt 進める。pointers は逃げ計算に使う。caught で画面外へ出た魚は除去。 */
  step(dt, pointers) {
    this.updateSpawning(dt);
    for (const f of this.fishes) this.updateFish(f, dt, pointers);
    this.fishes = this.fishes.filter((f) => !f.caught || f.y > -50);
  }

  /** (x,y) から scoopRadius 内で最も近い未捕獲の金魚。無ければ null。 */
  nearestFish(x, y, radius = CONFIG.scoopRadius) {
    let best = null, bestD = radius;
    for (const f of this.fishes) {
      if (f.caught) continue;
      const d = dist(f.x, f.y, x, y);
      if (d < bestD) { bestD = d; best = f; }
    }
    return best;
  }

  catchFish(fish) {
    if (!fish || fish.caught) return false;
    fish.caught = true;
    this.spawnRipple(fish.x, fish.y);
    return true;
  }

  /* ---------------- 描画 ---------------- */

  drawWater() {
    const { ctx, W, H } = this;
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

  drawRipples(t) {
    const { ctx } = this;
    for (let i = this.ripples.length - 1; i >= 0; i--) {
      const rp = this.ripples[i];
      if (rp.transient) {
        rp.life -= 0.018;
        if (rp.life <= 0) { this.ripples.splice(i, 1); continue; }
        const r = rp.baseR + (1 - rp.life) * 60;
        ctx.strokeStyle = `rgba(255,255,255,${0.5 * rp.life})`;
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(rp.x, rp.y, r, 0, Math.PI * 2); ctx.stroke();
        continue;
      }
      const pulse = Math.sin(t * rp.speed + rp.phase) * 5;
      for (let k = 0; k < rp.rings; k++) {
        const r = rp.baseR + k * 13 + pulse;
        ctx.strokeStyle = `rgba(255,255,255,${0.22 - k * 0.06})`;
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(rp.x, rp.y, r, 0, Math.PI * 2); ctx.stroke();
        ctx.strokeStyle = `rgba(90,170,205,${0.18 - k * 0.05})`;
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(rp.x, rp.y, r - 3, 0, Math.PI * 2); ctx.stroke();
      }
    }
  }

  drawBubbles() {
    const { ctx } = this;
    for (const b of this.bubbles) {
      ctx.fillStyle = `rgba(255,255,255,${b.a})`;
      ctx.beginPath(); ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2); ctx.fill();
    }
  }

  drawPlant(p) {
    const { ctx } = this;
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

  _fishBodyPath(L, Bw) {
    const { ctx } = this;
    ctx.beginPath();
    ctx.moveTo(L * 0.52, 0);
    ctx.bezierCurveTo(L * 0.5, -Bw * 0.72, L * 0.18, -Bw, -L * 0.05, -Bw * 0.9);
    ctx.bezierCurveTo(-L * 0.3, -Bw * 0.78, -L * 0.4, -Bw * 0.3, -L * 0.45, 0);
    ctx.bezierCurveTo(-L * 0.4, Bw * 0.3, -L * 0.3, Bw * 0.78, -L * 0.05, Bw * 0.9);
    ctx.bezierCurveTo(L * 0.18, Bw, L * 0.5, Bw * 0.72, L * 0.52, 0);
    ctx.closePath();
  }

  _drawTail(L, Bw, fin, wag) {
    const { ctx } = this;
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

  _drawPectorals(L, Bw, fin, wag) {
    const { ctx } = this;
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

  drawFishShadow(fish) {
    const { ctx } = this;
    const L = 34 * fish.size, Bw = 11 * fish.size;
    const alpha = fish.caught ? Math.max(0, 0.18 - fish.catchAnim * 0.1) : 0.16;
    if (alpha <= 0) return;
    ctx.save();
    ctx.translate(fish.x + 9, fish.y + 13);
    ctx.rotate(fish.angle);
    ctx.globalAlpha = alpha;
    ctx.fillStyle = "#0c3a52";
    this._fishBodyPath(L, Bw);
    ctx.fill();
    ctx.restore();
  }

  /** highlight: この魚が「取り頃」ならリング演出（projector 用） */
  drawFish(fish, highlight = false) {
    const { ctx } = this;
    if (fish.caught && fish.y < -50) return;
    const L = 34 * fish.size, Bw = 11 * fish.size;
    const wag = Math.sin(fish.tailPhase) * 5 * fish.size;
    let alpha = fish.caught ? Math.max(0, 1 - fish.catchAnim * 0.45) : 1;
    if (fish.spawnAnim > 0) alpha *= 1 - fish.spawnAnim * 0.5;
    const ty = fish.type;

    if (highlight && !fish.caught) {
      ctx.save();
      ctx.globalAlpha = 0.9;
      ctx.strokeStyle = "rgba(255,214,90,0.95)";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(fish.x, fish.y, CONFIG.scoopRadius * 0.62, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    ctx.save();
    ctx.translate(fish.x, fish.y);
    ctx.rotate(fish.angle);
    ctx.globalAlpha = alpha;

    ctx.globalAlpha = alpha * 0.55;
    this._drawTail(L, Bw, ty.fin, wag);
    this._drawPectorals(L, Bw, ty.fin, wag * 0.6);
    ctx.globalAlpha = alpha;

    const bg = ctx.createLinearGradient(0, -Bw, 0, Bw);
    bg.addColorStop(0, ty.body2);
    bg.addColorStop(0.5, ty.body);
    bg.addColorStop(1, ty.body);
    ctx.fillStyle = bg;
    this._fishBodyPath(L, Bw);
    ctx.fill();
    ctx.strokeStyle = ty.white ? "rgba(150,170,180,0.5)" : "rgba(120,40,10,0.28)";
    ctx.lineWidth = 1.2 * fish.size;
    this._fishBodyPath(L, Bw);
    ctx.stroke();

    if (ty.sarasa) {
      ctx.save();
      this._fishBodyPath(L, Bw);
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
    this._fishBodyPath(L, Bw);
    ctx.fill();

    const eyeX = L * 0.34, eyeY = Bw * 0.55;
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

  /**
   * ポイ（スマホ位置）を描く。
   * durability 0..100 で破れ穴が増える。ready=取り頃なら枠を光らせる。
   */
  drawPoi(x, y, durability = 100, ready = false) {
    const { ctx } = this;
    const r = CONFIG.scoopRadius;
    ctx.save();
    ctx.translate(x, y);

    // 紙面（破れるほど薄く）
    const paperAlpha = 0.18 + 0.16 * (durability / CONFIG.poiMaxDurability);
    ctx.fillStyle = `rgba(255,255,255,${paperAlpha})`;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fill();

    // 破れ穴（durability が下がるほど数と大きさが増える）
    const holes = Math.round((1 - durability / CONFIG.poiMaxDurability) * 6);
    for (let i = 0; i < holes; i++) {
      const a = (i / 6) * Math.PI * 2 + 0.6;
      const rr = r * (0.25 + 0.5 * ((i * 7) % 5) / 5);
      const hx = Math.cos(a) * r * 0.4;
      const hy = Math.sin(a) * r * 0.4;
      ctx.fillStyle = "rgba(30,90,120,0.35)";
      ctx.beginPath();
      ctx.ellipse(hx, hy, rr * 0.5, rr * 0.36, a, 0, Math.PI * 2);
      ctx.fill();
    }

    // 枠（取り頃は光る）
    ctx.strokeStyle = ready ? "#ffd24a" : "#c98a3c";
    ctx.lineWidth = ready ? 6 : 5;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = "#a96a22";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(0, 0, r + 2.5, 0, Math.PI * 2);
    ctx.stroke();

    // 柄
    const hx = r * 0.7, hy = r * 0.7;
    ctx.strokeStyle = "#caa15e";
    ctx.lineWidth = 7;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(hx, hy);
    ctx.lineTo(hx + 34, hy + 34);
    ctx.stroke();
    ctx.restore();
  }

  /**
   * シーン全体を描画。
   * pointers: [{x,y,visible,durability,ready,fishId}] — ポイとして描画。
   *   fishId が一致する魚は「取り頃」ハイライト。
   */
  renderScene(t, pointers = []) {
    this.drawWater();
    for (const p of this.plants) this.drawPlant(p);
    this.drawRipples(t);
    this.drawBubbles();
    const readyFishIds = new Set(pointers.filter((p) => p.ready && p.fishId != null).map((p) => p.fishId));
    for (const f of this.fishes) this.drawFishShadow(f);
    for (const f of this.fishes) this.drawFish(f, readyFishIds.has(f.id));
    for (const p of pointers) {
      if (p.visible) this.drawPoi(p.x, p.y, p.durability ?? 100, !!p.ready);
    }
  }
}

export { clamp, dist, rand };
