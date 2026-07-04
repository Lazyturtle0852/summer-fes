/**
 * MediaPipe Hands — カメラ入力
 */

import {
  FilesetResolver,
  HandLandmarker,
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/+esm";

const WASM_BASE =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/wasm";
const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

function lmDist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0));
}

function countExtendedFingers(landmarks) {
  const palm = landmarks[9];
  const checks = [
    [8, 6],
    [12, 10],
    [16, 14],
    [20, 18],
  ];
  let n = 0;
  for (const [tip, mcp] of checks) {
    if (lmDist(landmarks[tip], palm) > lmDist(landmarks[mcp], palm) * 1.28) {
      n++;
    }
  }
  return n;
}

function palmCenter(landmarks) {
  const ids = [0, 5, 9, 13, 17];
  let x = 0;
  let y = 0;
  for (const i of ids) {
    x += landmarks[i].x;
    y += landmarks[i].y;
  }
  return { x: x / ids.length, y: y / ids.length };
}

export function loadSavedHomography() {
  try {
    const raw = localStorage.getItem("summer-fes-calib");
    if (!raw) return null;
    const data = JSON.parse(raw);
    return Array.isArray(data.homography) ? data.homography : null;
  } catch {
    return null;
  }
}

export class CameraHandTracker {
  constructor({ videoEl, onStatus }) {
    this.videoEl = videoEl;
    this.onStatus = onStatus ?? (() => {});
    this.landmarker = null;
    this.stream = null;
    this.running = false;
    this.homography = loadSavedHomography();
    this.state = {
      visible: false,
      x: 0.5,
      y: 0.5,
      palmOpen: false,
      fist: false,
    };
  }

  async init() {
    this.onStatus("MediaPipe モデルを読み込み中…");
    const vision = await FilesetResolver.forVisionTasks(WASM_BASE);
    try {
      this.landmarker = await HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: MODEL_URL,
          delegate: "GPU",
        },
        runningMode: "VIDEO",
        numHands: 1,
      });
    } catch {
      this.landmarker = await HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: MODEL_URL,
          delegate: "CPU",
        },
        runningMode: "VIDEO",
        numHands: 1,
      });
    }
    this.onStatus("MediaPipe 準備完了");
  }

  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: "user",
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });
    this.videoEl.srcObject = this.stream;
    await this.videoEl.play();
    this.running = true;
    this.onStatus("カメラ起動");
  }

  stop() {
    this.running = false;
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.videoEl.srcObject = null;
    this.state.visible = false;
  }

  applyHomography(H, x, y) {
    const w = H[6] * x + H[7] * y + H[8];
    return {
      x: (H[0] * x + H[1] * y + H[2]) / w,
      y: (H[3] * x + H[4] * y + H[5]) / w,
    };
  }

  update(timestamp, gameW, gameH) {
    if (!this.running || !this.landmarker || this.videoEl.readyState < 2) {
      this.state.visible = false;
      return this.state;
    }

    const result = this.landmarker.detectForVideo(this.videoEl, timestamp);
    if (!result.landmarks?.length) {
      this.state.visible = false;
      return this.state;
    }

    const lm = result.landmarks[0];
    const center = palmCenter(lm);
    const extended = countExtendedFingers(lm);

    const camX = center.x * this.videoEl.videoWidth;
    const camY = center.y * this.videoEl.videoHeight;

    let gx;
    let gy;
    if (this.homography) {
      const mapped = this.applyHomography(this.homography, camX, camY);
      gx = mapped.x;
      gy = mapped.y;
    } else {
      gx = (1 - center.x) * gameW;
      gy = center.y * gameH;
    }

    this.state = {
      visible: true,
      x: gx,
      y: gy,
      palmOpen: extended >= 3,
      fist: extended <= 1,
    };
    return this.state;
  }

  getState() {
    return this.state;
  }
}
