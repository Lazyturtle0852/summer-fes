/**
 * スタッフ向け ArUco キャリブレーション UI（モック）
 * OpenCV.js（コア）+ 自前 ArUco 検出 → homography → ゲーム座標プレビュー
 */

import { detectArucoMarkers } from "./aruco-detect.js";

const GAME_W = 960;
const GAME_H = 540;

const MARKER_ASSETS = [
  { id: 0, label: "左上", file: "assets/markers/aruco-id0-左上.png" },
  { id: 1, label: "右上", file: "assets/markers/aruco-id1-右上.png" },
  { id: 2, label: "右下", file: "assets/markers/aruco-id2-右下.png" },
  { id: 3, label: "左下", file: "assets/markers/aruco-id3-左下.png" },
];

const CORNERS = [
  { id: 0, label: "左上", dstX: 0, dstY: 0 },
  { id: 1, label: "右上", dstX: GAME_W, dstY: 0 },
  { id: 2, label: "右下", dstX: GAME_W, dstY: GAME_H },
  { id: 3, label: "左下", dstX: 0, dstY: GAME_H },
];

const CORNER_COLORS = ["#4caf5a", "#ffd166", "#ff6b35", "#7ab8d4"];

/** @type {typeof cv | null} */
let cvReady = null;

let mode = "aruco";
let cameraActive = false;
let stream = null;
let rafId = 0;

/** @type {number[] | null} */
let homography = null;
/** @type {number[] | null} */
let homographyInv = null;
let calibMode = null;
let calibUpdatedAt = null;
/** @type {{ x: number, y: number }[] | null} */
let lastSrcPts = null;

let manualPoints = [];
/** @type {Record<number, { x: number, y: number }>} */
let lastMarkerCenters = {};

const video = document.getElementById("video");
const overlay = document.getElementById("overlay");
const overlayCtx = overlay.getContext("2d");
const gamePreview = document.getElementById("game-preview");
const previewCtx = gamePreview.getContext("2d");
const placeholder = document.getElementById("camera-placeholder");
const opencvStatus = document.getElementById("opencv-status");

const captureCanvas = document.createElement("canvas");
const captureCtx = captureCanvas.getContext("2d", { willReadFrequently: true });

const els = {
  cornerList: document.getElementById("corner-list"),
  calibResult: document.getElementById("calib-result"),
  calibResultText: document.getElementById("calib-result-text"),
  btnStart: document.getElementById("btn-start-camera"),
  btnStop: document.getElementById("btn-stop-camera"),
  btnClearManual: document.getElementById("btn-clear-manual"),
  btnSave: document.getElementById("btn-save-calib"),
  btnDownloadMarkers: document.getElementById("btn-download-markers"),
  markerPreviews: document.getElementById("marker-previews"),
  modeHint: document.getElementById("mode-hint"),
  metaMode: document.getElementById("meta-mode"),
  metaDetected: document.getElementById("meta-detected"),
  metaUpdated: document.getElementById("meta-updated"),
  tabAruco: document.getElementById("tab-aruco"),
  tabManual: document.getElementById("tab-manual"),
  cameraWrap: document.querySelector(".camera-wrap"),
};

function matData(mat) {
  return mat.data64F ? Array.from(mat.data64F) : Array.from(mat.data32F);
}

function applyHomography(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return {
    x: (H[0] * x + H[1] * y + H[2]) / w,
    y: (H[3] * x + H[4] * y + H[5]) / w,
  };
}

function computeHomography(srcPts, dstPts) {
  const flatSrc = srcPts.flatMap((p) => [p.x, p.y]);
  const flatDst = dstPts.flatMap((p) => [p.x, p.y]);
  const src = cvReady.matFromArray(4, 1, cvReady.CV_32FC2, flatSrc);
  const dst = cvReady.matFromArray(4, 1, cvReady.CV_32FC2, flatDst);
  const H = cvReady.getPerspectiveTransform(src, dst);
  const data = matData(H);
  src.delete();
  dst.delete();
  H.delete();
  return data;
}

function setCalibResult(state, text) {
  els.calibResult.className = "calib-result " + state;
  els.calibResultText.textContent = text;
}

function updateMeta(detectedCount) {
  els.metaMode.textContent = mode === "aruco" ? "ArUco 自動" : "手動 4 点";
  els.metaDetected.textContent = `${detectedCount} / 4`;
  els.metaUpdated.textContent = calibUpdatedAt
    ? new Date(calibUpdatedAt).toLocaleString("ja-JP")
    : "—";
}

function renderCornerList(detectedIds) {
  els.cornerList.innerHTML = "";
  CORNERS.forEach((c, idx) => {
    const item = document.createElement("div");
    const found =
      mode === "aruco"
        ? detectedIds.has(c.id)
        : manualPoints.length > idx;
    const pending =
      mode === "manual" &&
      manualPoints.length === idx &&
      manualPoints.length < 4;

    item.className =
      "corner-item " + (found ? "ok" : pending ? "pending" : "missing");
    item.innerHTML = `
      <span class="corner-badge">${c.id}</span>
      <span class="corner-label">${c.label}</span>
      <span class="corner-state">${found ? "OK" : pending ? "クリック待ち" : "未検出"}</span>
    `;
    els.cornerList.appendChild(item);
  });
}

function clearCalibration() {
  homography = null;
  homographyInv = null;
  calibMode = null;
  calibUpdatedAt = null;
  lastSrcPts = null;
  els.btnSave.disabled = true;
  setCalibResult("idle", "未キャリブ");
  updateMeta(0);
  drawGamePreview(null);
}

function srcPointsMoved(a, b, threshold = 2) {
  if (!a || a.length !== b.length) return true;
  return a.some((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y) > threshold);
}

function finalizeCalibration(srcPts, kind) {
  const dstPts = CORNERS.map((c) => ({ x: c.dstX, y: c.dstY }));
  const isNew = srcPointsMoved(lastSrcPts, srcPts);
  try {
    if (isNew || !homography) {
      homography = computeHomography(srcPts, dstPts);
      homographyInv = computeHomography(dstPts, srcPts);
      calibUpdatedAt = new Date().toISOString();
      lastSrcPts = srcPts.map((p) => ({ ...p }));
    }
    calibMode = kind;
    els.btnSave.disabled = false;
    setCalibResult("ok", "キャリブレーション完了");
    updateMeta(4);
  } catch (err) {
    console.error(err);
    clearCalibration();
    setCalibResult("partial", "変換行列の計算に失敗しました");
  }
}

function tryCalibrationFromManual() {
  if (manualPoints.length < 4) {
    clearCalibration();
    setCalibResult(
      manualPoints.length === 0 ? "idle" : "partial",
      manualPoints.length === 0
        ? "未キャリブ"
        : `${manualPoints.length} / 4 点 — 残りをクリック`
    );
    updateMeta(manualPoints.length);
    return;
  }
  finalizeCalibration(manualPoints.slice(0, 4), "manual");
}

function syncOverlaySize() {
  const rect = video.getBoundingClientRect();
  overlay.width = Math.round(rect.width * devicePixelRatio);
  overlay.height = Math.round(rect.height * devicePixelRatio);
  overlay.style.width = rect.width + "px";
  overlay.style.height = rect.height + "px";
  overlayCtx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
}

function videoToOverlay(x, y) {
  const vw = video.videoWidth || 1;
  const vh = video.videoHeight || 1;
  const w = overlay.clientWidth;
  const h = overlay.clientHeight;
  return { x: (x / vw) * w, y: (y / vh) * h };
}

function overlayToVideo(x, y) {
  const vw = video.videoWidth || 1;
  const vh = video.videoHeight || 1;
  const w = overlay.clientWidth;
  const h = overlay.clientHeight;
  return { x: (x / w) * vw, y: (y / h) * vh };
}

function detectMarkers() {
  if (!cvReady || !video.videoWidth) return {};

  captureCanvas.width = video.videoWidth;
  captureCanvas.height = video.videoHeight;
  captureCtx.drawImage(video, 0, 0);

  const frame = cvReady.imread(captureCanvas);
  const gray = new cvReady.Mat();
  cvReady.cvtColor(frame, gray, cvReady.COLOR_RGBA2GRAY);

  const found = detectArucoMarkers(cvReady, gray);

  frame.delete();
  gray.delete();
  return found;
}

function drawOverlay(detected, probeGamePoint) {
  syncOverlaySize();
  const w = overlay.clientWidth;
  const h = overlay.clientHeight;
  overlayCtx.clearRect(0, 0, w, h);

  if (mode === "aruco") {
    CORNERS.forEach((c, i) => {
      const m = detected[c.id];
      if (!m) return;
      const color = CORNER_COLORS[i];
      overlayCtx.strokeStyle = color;
      overlayCtx.lineWidth = 2;
      overlayCtx.beginPath();
      m.corners.forEach((p, j) => {
        const o = videoToOverlay(p.x, p.y);
        if (j === 0) overlayCtx.moveTo(o.x, o.y);
        else overlayCtx.lineTo(o.x, o.y);
      });
      overlayCtx.closePath();
      overlayCtx.stroke();

      const center = videoToOverlay(m.x, m.y);
      overlayCtx.fillStyle = color;
      overlayCtx.beginPath();
      overlayCtx.arc(center.x, center.y, 5, 0, Math.PI * 2);
      overlayCtx.fill();
      overlayCtx.font = "bold 13px sans-serif";
      overlayCtx.fillText(String(c.id), center.x + 7, center.y - 7);
    });
  }

  if (mode === "manual") {
    manualPoints.forEach((p, i) => {
      const o = videoToOverlay(p.x, p.y);
      overlayCtx.fillStyle = CORNER_COLORS[i];
      overlayCtx.beginPath();
      overlayCtx.arc(o.x, o.y, 7, 0, Math.PI * 2);
      overlayCtx.fill();
      overlayCtx.strokeStyle = "#fff";
      overlayCtx.lineWidth = 2;
      overlayCtx.stroke();
      overlayCtx.fillStyle = "#fff";
      overlayCtx.font = "bold 12px sans-serif";
      overlayCtx.fillText(String(i), o.x + 9, o.y - 9);
    });
    if (manualPoints.length >= 2) {
      overlayCtx.strokeStyle = "rgba(255, 209, 102, 0.7)";
      overlayCtx.lineWidth = 2;
      overlayCtx.setLineDash([6, 4]);
      overlayCtx.beginPath();
      const pts =
        manualPoints.length >= 4
          ? manualPoints
          : [...manualPoints, manualPoints[0]];
      pts.forEach((p, j) => {
        const o = videoToOverlay(p.x, p.y);
        if (j === 0) overlayCtx.moveTo(o.x, o.y);
        else overlayCtx.lineTo(o.x, o.y);
      });
      if (manualPoints.length >= 4) overlayCtx.closePath();
      overlayCtx.stroke();
      overlayCtx.setLineDash([]);
    }
  }

  if (homographyInv) {
    overlayCtx.strokeStyle = "rgba(255, 209, 102, 0.95)";
    overlayCtx.lineWidth = 2.5;
    overlayCtx.beginPath();
    CORNERS.forEach((c, j) => {
      const cam = applyHomography(homographyInv, c.dstX, c.dstY);
      const o = videoToOverlay(cam.x, cam.y);
      if (j === 0) overlayCtx.moveTo(o.x, o.y);
      else overlayCtx.lineTo(o.x, o.y);
    });
    overlayCtx.closePath();
    overlayCtx.stroke();

    overlayCtx.strokeStyle = "rgba(255, 255, 255, 0.25)";
    overlayCtx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const t = i / 4;
      const pairs = [
        [
          { x: GAME_W * t, y: 0 },
          { x: GAME_W * t, y: GAME_H },
        ],
        [
          { x: 0, y: GAME_H * t },
          { x: GAME_W, y: GAME_H * t },
        ],
      ];
      pairs.forEach(([a, b]) => {
        const ca = applyHomography(homographyInv, a.x, a.y);
        const cb = applyHomography(homographyInv, b.x, b.y);
        const oa = videoToOverlay(ca.x, ca.y);
        const ob = videoToOverlay(cb.x, cb.y);
        overlayCtx.beginPath();
        overlayCtx.moveTo(oa.x, oa.y);
        overlayCtx.lineTo(ob.x, ob.y);
        overlayCtx.stroke();
      });
    }
  }

  if (probeGamePoint && homography) {
    const o = videoToOverlay(probeGamePoint.camX, probeGamePoint.camY);
    overlayCtx.strokeStyle = "#ff6b35";
    overlayCtx.lineWidth = 2;
    overlayCtx.beginPath();
    overlayCtx.moveTo(o.x - 10, o.y);
    overlayCtx.lineTo(o.x + 10, o.y);
    overlayCtx.moveTo(o.x, o.y - 10);
    overlayCtx.lineTo(o.x, o.y + 10);
    overlayCtx.stroke();
  }
}

function drawGamePreview(gamePoint) {
  const pw = gamePreview.width;
  const ph = gamePreview.height;

  previewCtx.fillStyle = "#7fc9e8";
  previewCtx.fillRect(0, 0, pw, ph);

  previewCtx.strokeStyle = "rgba(255, 209, 102, 0.8)";
  previewCtx.lineWidth = 2;
  previewCtx.strokeRect(1, 1, pw - 2, ph - 2);

  previewCtx.strokeStyle = "rgba(255, 255, 255, 0.3)";
  previewCtx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    previewCtx.beginPath();
    previewCtx.moveTo(pw * (i / 4), 0);
    previewCtx.lineTo(pw * (i / 4), ph);
    previewCtx.stroke();
    previewCtx.beginPath();
    previewCtx.moveTo(0, ph * (i / 4));
    previewCtx.lineTo(pw, ph * (i / 4));
    previewCtx.stroke();
  }

  CORNERS.forEach((c, i) => {
    previewCtx.fillStyle = CORNER_COLORS[i];
    previewCtx.beginPath();
    previewCtx.arc(c.dstX * (pw / GAME_W), c.dstY * (ph / GAME_H), 5, 0, Math.PI * 2);
    previewCtx.fill();
    previewCtx.font = "11px sans-serif";
    previewCtx.fillStyle = "#2a1808";
    previewCtx.fillText(
      String(c.id),
      c.dstX * (pw / GAME_W) + 6,
      c.dstY * (ph / GAME_H) - 4
    );
  });

  if (gamePoint) {
    previewCtx.fillStyle = "#ff6b35";
    previewCtx.beginPath();
    previewCtx.arc(
      gamePoint.x * (pw / GAME_W),
      gamePoint.y * (ph / GAME_H),
      7,
      0,
      Math.PI * 2
    );
    previewCtx.fill();
    previewCtx.strokeStyle = "#fff";
    previewCtx.lineWidth = 2;
    previewCtx.stroke();
  }

  if (!homography) {
    previewCtx.fillStyle = "rgba(26, 15, 46, 0.55)";
    previewCtx.fillRect(0, 0, pw, ph);
    previewCtx.fillStyle = "#fff8ee";
    previewCtx.font = "14px sans-serif";
    previewCtx.textAlign = "center";
    previewCtx.fillText("キャリブ後にプレビュー", pw / 2, ph / 2);
    previewCtx.textAlign = "start";
  }
}

let probeCam = null;

function tick() {
  if (!cameraActive) return;

  let detected = {};
  let detectedCount = 0;

  if (mode === "aruco") {
    if (cvReady) {
      detected = detectMarkers();
    }
    lastMarkerCenters = {};
    const ids = new Set();
    CORNERS.forEach((c) => {
      if (detected[c.id]) {
        ids.add(c.id);
        lastMarkerCenters[c.id] = {
          x: detected[c.id].x,
          y: detected[c.id].y,
        };
      }
    });
    detectedCount = ids.size;
    renderCornerList(ids);

    if (detectedCount === 4) {
      const srcPts = CORNERS.map((c) => ({
        x: detected[c.id].x,
        y: detected[c.id].y,
      }));
      finalizeCalibration(srcPts, "aruco");
    } else {
      if (calibMode === "aruco") clearCalibration();
      setCalibResult(
        detectedCount === 0 ? "idle" : "partial",
        `${detectedCount} / 4 マーカー検出`
      );
      updateMeta(detectedCount);
    }
  } else {
    detectedCount = manualPoints.length;
    renderCornerList(new Set());
    tryCalibrationFromManual();
  }

  let gamePoint = null;
  if (probeCam && homography) {
    gamePoint = applyHomography(homography, probeCam.x, probeCam.y);
    const inside =
      gamePoint.x >= 0 &&
      gamePoint.x <= GAME_W &&
      gamePoint.y >= 0 &&
      gamePoint.y <= GAME_H;
    if (!inside) gamePoint = null;
  }

  drawOverlay(
    detected,
    probeCam ? { camX: probeCam.x, camY: probeCam.y } : null
  );
  drawGamePreview(gamePoint);

  rafId = requestAnimationFrame(tick);
}

async function startCamera() {
  if (!cvReady) {
    alert("OpenCV.js の読み込みが完了するまでお待ちください。");
    return;
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: "environment",
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();
    placeholder.classList.add("hidden");
    cameraActive = true;
    els.btnStart.disabled = true;
    els.btnStop.disabled = false;
    syncOverlaySize();
    cancelAnimationFrame(rafId);
    tick();
  } catch (err) {
    console.error(err);
    setCalibResult("partial", "カメラへのアクセスが拒否されました");
    alert(
      "カメラを使用できません。ブラウザの権限を確認するか、HTTPS / localhost で開いてください。"
    );
  }
}

function stopCamera() {
  cameraActive = false;
  cancelAnimationFrame(rafId);
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  video.srcObject = null;
  placeholder.classList.remove("hidden");
  els.btnStart.disabled = !cvReady;
  els.btnStop.disabled = true;
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  probeCam = null;
}

function setMode(next) {
  mode = next;
  manualPoints = [];
  clearCalibration();

  els.tabAruco.classList.toggle("active", mode === "aruco");
  els.tabManual.classList.toggle("active", mode === "manual");
  els.tabAruco.setAttribute("aria-selected", mode === "aruco" ? "true" : "false");
  els.tabManual.setAttribute("aria-selected", mode === "manual" ? "true" : "false");
  els.btnClearManual.classList.toggle("hidden", mode !== "manual");
  els.cameraWrap.classList.toggle("manual-mode", mode === "manual");

  els.modeHint.textContent =
    mode === "aruco"
      ? "カメラ映像に 4 つのマーカーが映るように調整してください。すべて検出されると自動でキャリブが完了します。"
      : "投影面の四隅を順にクリックしてください（左上 → 右上 → 右下 → 左下）。マーカーが読めないときの予備手段です。";

  renderCornerList(new Set());
  updateMeta(0);
}

function saveCalibration() {
  if (!homography) return;

  const srcPts =
    calibMode === "manual"
      ? manualPoints.slice(0, 4)
      : CORNERS.map((c) => lastMarkerCenters[c.id]);

  const payload = {
    version: 1,
    dictionary: "DICT_4X4_50",
    markerIds: {
      topLeft: 0,
      topRight: 1,
      bottomRight: 2,
      bottomLeft: 3,
    },
    gameSize: { width: GAME_W, height: GAME_H },
    mode: calibMode,
    srcPoints: srcPts,
    dstPoints: CORNERS.map((c) => ({ x: c.dstX, y: c.dstY })),
    homography,
    savedAt: calibUpdatedAt,
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json",
  });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `calib-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);

  try {
    localStorage.setItem("summer-fes-calib", JSON.stringify(payload));
  } catch {
    /* ignore */
  }
}

function buildMarkerPreviews() {
  els.markerPreviews.innerHTML = "";
  MARKER_ASSETS.forEach((m) => {
    const card = document.createElement("div");
    card.className = "marker-card";
    const img = document.createElement("img");
    img.src = m.file;
    img.width = 120;
    img.height = 120;
    img.alt = `ArUco ID ${m.id} ${m.label}`;

    const label = document.createElement("p");
    label.textContent = `ID ${m.id} — ${m.label}`;

    const link = document.createElement("a");
    link.href = m.file;
    link.download = `aruco-id${m.id}-${m.label}.png`;
    link.className = "marker-dl";
    link.textContent = "PNG 保存";

    card.appendChild(img);
    card.appendChild(label);
    card.appendChild(link);
    els.markerPreviews.appendChild(card);
  });
}

function downloadAllMarkers() {
  MARKER_ASSETS.forEach((m) => {
    const a = document.createElement("a");
    a.href = m.file;
    a.download = `aruco-id${m.id}-${m.label}.png`;
    a.click();
  });
}

function initOpenCv() {
  opencvStatus.textContent =
    "OpenCV.js 準備完了（ArUco 検出: 自前実装 / DICT_4X4_50）";
  opencvStatus.className = "status-banner ready";
  els.btnStart.disabled = false;
  renderCornerList(new Set());
  drawGamePreview(null);
}

function waitForOpenCv() {
  const script = document.getElementById("opencv-script");
  const start = () => {
    if (typeof cv === "undefined") {
      opencvStatus.textContent = "OpenCV.js の読み込みに失敗しました";
      opencvStatus.className = "status-banner error";
      return;
    }
    cvReady = cv;
    if (cvReady.Mat) {
      initOpenCv();
    } else {
      cvReady.onRuntimeInitialized = initOpenCv;
    }
  };

  if (typeof cv !== "undefined") {
    start();
  } else {
    script.addEventListener("load", start);
    script.addEventListener("error", () => {
      opencvStatus.textContent = "OpenCV.js の読み込みに失敗しました";
      opencvStatus.className = "status-banner error";
    });
  }
}

overlay.addEventListener("click", (e) => {
  if (mode !== "manual" || !cameraActive || manualPoints.length >= 4) return;
  const rect = overlay.getBoundingClientRect();
  manualPoints.push(
    overlayToVideo(e.clientX - rect.left, e.clientY - rect.top)
  );
  tryCalibrationFromManual();
});

overlay.addEventListener("mousemove", (e) => {
  if (!cameraActive || !homography) return;
  const rect = overlay.getBoundingClientRect();
  probeCam = overlayToVideo(e.clientX - rect.left, e.clientY - rect.top);
});

overlay.addEventListener("mouseleave", () => {
  probeCam = null;
});

els.btnStart.addEventListener("click", startCamera);
els.btnStop.addEventListener("click", stopCamera);
els.btnClearManual.addEventListener("click", () => {
  manualPoints = [];
  clearCalibration();
  renderCornerList(new Set());
});
els.btnSave.addEventListener("click", saveCalibration);
els.btnDownloadMarkers.addEventListener("click", downloadAllMarkers);
els.tabAruco.addEventListener("click", () => setMode("aruco"));
els.tabManual.addEventListener("click", () => setMode("manual"));

window.addEventListener("resize", () => {
  if (cameraActive) syncOverlaySize();
});

buildMarkerPreviews();
els.btnDownloadMarkers.disabled = false;
waitForOpenCv();
setMode("aruco");
renderCornerList(new Set());
drawGamePreview(null);
