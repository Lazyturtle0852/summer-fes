/**
 * DICT_4X4_50 ArUco 検出（OpenCV.js コア API のみ使用）
 * 公式 opencv.js には aruco モジュールが含まれないため、輪郭 + 辞書照合で実装。
 */

import { ARUCO_DICT_4X4_50 } from "./aruco-dict.js";

const MARKER_BITS = 4;
const BORDER_BITS = 1;
const CELL_COUNT = MARKER_BITS + BORDER_BITS * 2;
const WARP_SIZE = 140;
const MAX_HAMMING = 4;

function hammingGrid(a, b) {
  let d = 0;
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      if (a[r][c] !== b[r][c]) d++;
    }
  }
  return d;
}

function rotateGrid90(grid) {
  const n = grid.length;
  const out = Array.from({ length: n }, () => Array(n).fill(0));
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      out[c][n - 1 - r] = grid[r][c];
    }
  }
  return out;
}

function identifyGrid(grid) {
  let bestId = -1;
  let bestDist = Infinity;
  for (let id = 0; id < ARUCO_DICT_4X4_50.length; id++) {
    let g = ARUCO_DICT_4X4_50[id];
    for (let rot = 0; rot < 4; rot++) {
      const d = hammingGrid(grid, g);
      if (d < bestDist) {
        bestDist = d;
        bestId = id;
      }
      g = rotateGrid90(g);
    }
  }
  return bestDist <= MAX_HAMMING ? bestId : -1;
}

function orderCorners(pts) {
  const sorted = [...pts].sort((a, b) => a.y - b.y);
  const top = sorted.slice(0, 2).sort((a, b) => a.x - b.x);
  const bottom = sorted.slice(2, 4).sort((a, b) => a.x - b.x);
  return [top[0], top[1], bottom[1], bottom[0]];
}

function contourArea4(pts) {
  let s = 0;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    s += pts[i].x * pts[j].y - pts[j].x * pts[i].y;
  }
  return Math.abs(s) / 2;
}

function isConvex(pts) {
  if (pts.length !== 4) return false;
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const dx1 = pts[(i + 1) % 4].x - pts[i].x;
    const dy1 = pts[(i + 1) % 4].y - pts[i].y;
    const dx2 = pts[(i + 2) % 4].x - pts[(i + 1) % 4].x;
    const dy2 = pts[(i + 2) % 4].y - pts[(i + 1) % 4].y;
    const cross = dx1 * dy2 - dy1 * dx2;
    if (Math.abs(cross) < 1e-3) continue;
    if (sign === 0) sign = cross > 0 ? 1 : -1;
    else if ((cross > 0 ? 1 : -1) !== sign) return false;
  }
  return true;
}

function extractGrid(cv, gray, corners) {
  const ordered = orderCorners(corners);
  const srcArr = ordered.flatMap((p) => [p.x, p.y]);
  const src = cv.matFromArray(4, 1, cv.CV_32FC2, srcArr);
  const dst = cv.matFromArray(
    4,
    1,
    cv.CV_32FC2,
    [0, 0, WARP_SIZE, 0, WARP_SIZE, WARP_SIZE, 0, WARP_SIZE]
  );
  const M = cv.getPerspectiveTransform(src, dst);
  const warped = new cv.Mat();
  cv.warpPerspective(gray, warped, M, new cv.Size(WARP_SIZE, WARP_SIZE));

  const cell = WARP_SIZE / CELL_COUNT;
  const grid = [];
  for (let r = 0; r < MARKER_BITS; r++) {
    const row = [];
    for (let c = 0; c < MARKER_BITS; c++) {
      const px = Math.floor((c + BORDER_BITS + 0.5) * cell);
      const py = Math.floor((r + BORDER_BITS + 0.5) * cell);
      row.push(warped.ucharAt(py, px) < 128 ? 0 : 1);
    }
    grid.push(row);
  }

  src.delete();
  dst.delete();
  M.delete();
  warped.delete();
  return grid;
}

/**
 * @param {typeof cv} cv
 * @param {cv.Mat} gray
 * @returns {Record<number, { x: number, y: number, corners: {x:number,y:number}[] }>}
 */
export function detectArucoMarkers(cv, gray) {
  const found = {};
  const thresh = new cv.Mat();
  cv.adaptiveThreshold(
    gray,
    thresh,
    255,
    cv.ADAPTIVE_THRESH_GAUSSIAN_C,
    cv.THRESH_BINARY,
    7,
    2
  );

  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();
  cv.findContours(
    thresh,
    contours,
    hierarchy,
    cv.RETR_LIST,
    cv.CHAIN_APPROX_SIMPLE
  );

  const imgArea = gray.rows * gray.cols;
  const candidates = [];

  for (let i = 0; i < contours.size(); i++) {
    const cnt = contours.get(i);
    const peri = cv.arcLength(cnt, true);
    const approx = new cv.Mat();
    cv.approxPolyDP(cnt, approx, 0.04 * peri, true);

    if (approx.rows !== 4) {
      approx.delete();
      continue;
    }

    const pts = [];
    for (let j = 0; j < 4; j++) {
      pts.push({ x: approx.data32S[j * 2], y: approx.data32S[j * 2 + 1] });
    }
    approx.delete();

    const area = contourArea4(pts);
    if (area < imgArea * 0.0004 || area > imgArea * 0.35) continue;
    if (!isConvex(pts)) continue;

    const w1 = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    const w2 = Math.hypot(pts[2].x - pts[3].x, pts[2].y - pts[3].y);
    const h1 = Math.hypot(pts[0].x - pts[3].x, pts[0].y - pts[3].y);
    const h2 = Math.hypot(pts[1].x - pts[2].x, pts[1].y - pts[2].y);
    const ratio = Math.max(w1, w2, h1, h2) / Math.max(1, Math.min(w1, w2, h1, h2));
    if (ratio > 1.6) continue;

    candidates.push({ pts, area });
  }

  candidates.sort((a, b) => b.area - a.area);

  for (const cand of candidates) {
    const grid = extractGrid(cv, gray, cand.pts);
    const id = identifyGrid(grid);
    if (id < 0 || found[id]) continue;

    const ordered = orderCorners(cand.pts);
    let cx = 0;
    let cy = 0;
    for (const p of ordered) {
      cx += p.x;
      cy += p.y;
    }
    found[id] = {
      x: cx / 4,
      y: cy / 4,
      corners: ordered,
    };
  }

  thresh.delete();
  contours.delete();
  hierarchy.delete();
  return found;
}
