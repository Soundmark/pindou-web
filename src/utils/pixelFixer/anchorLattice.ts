/**
 * corner-anchor 锚定精修（移植 pixel-pusher lattice.rs 的思想与门槛机制，1-D 逐线版）
 *
 * 背景：fitLattice + snapCuts 的逐线吸附只有 1-D 剖面证据——图内一条与格线平行的
 * 内容强边（过显著性门后）可以把格线拽走；且 snapCuts 的 median-5 + box-3 平滑会把
 * "局部成组变形"（几条格线整体偏移）摊薄给邻居。pusher 的解法是 2-D 角点证据：
 * 一个格点只有在**竖横两轴边缘同时达标**时才允许移动——孤立的单轴内容边证据恒 0。
 *
 * 本文件把 DOF 从 pusher 的"每交点独立 x,y"降为"每线一个位移"（1-D）：
 * 全部下游（twoStagePack / cutsToData / ImageCropper overlay / clampCropRect）
 * 消费的仍是 1-D cuts，零改动。2-D 弯折（同一竖线逐行不同 x）明确不支持——
 * 触发面与升级路径见 docs/pixel-pipeline-comparison.md §四 P2-7。
 *
 * 证据尺度与 pusher pixel_edge_strength 一致（0..1 归一化 RGB 梯度，
 * 满对比 ≈1、4% 对比 = 0.04）。
 */

export interface EvidenceMaps {
  /** 水平方向归一化梯度（|p(x+1)−p(x−1)| 中心差分），下标 y*w+x */
  gx: Float32Array;
  /** 垂直方向归一化梯度（|p(y+1)−p(y−1)| 中心差分），下标 y*w+x */
  gy: Float32Array;
  w: number;
  h: number;
}

/**
 * 双轴归一化梯度图：gx(x,y) = sqrt(Σ_ch((p(x+1)-p(x-1))/255)²/3)，gy 同构（上下邻居）。
 * 边界（x=0/w-1、y=0/h-1）退化为单侧差分。单遍 O(w·h)。
 */
export function buildEvidenceMaps(rgba: Uint8ClampedArray, w: number, h: number): EvidenceMaps {
  const gx = new Float32Array(w * h);
  const gy = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const yUp = (y > 0 ? y - 1 : 0) * w;
    const yDn = (y < h - 1 ? y + 1 : h - 1) * w;
    for (let x = 0; x < w; x++) {
      // 水平差分（x 边界单侧）
      const xL = (row + (x > 0 ? x - 1 : 0)) * 4;
      const xR = (row + (x < w - 1 ? x + 1 : w - 1)) * 4;
      const dr = rgba[xR] - rgba[xL];
      const dg = rgba[xR + 1] - rgba[xL + 1];
      const db = rgba[xR + 2] - rgba[xL + 2];
      gx[row + x] = Math.sqrt((dr * dr + dg * dg + db * db) / 3) / 255;
      // 垂直差分（y 边界单侧）
      const iU = (yUp + x) * 4;
      const iD = (yDn + x) * 4;
      const vr = rgba[iD] - rgba[iU];
      const vg = rgba[iD + 1] - rgba[iU + 1];
      const vb = rgba[iD + 2] - rgba[iU + 2];
      gy[row + x] = Math.sqrt((vr * vr + vg * vg + vb * vb) / 3) / 255;
    }
  }
  return { gx, gy, w, h };
}

/**
 * 角点证据：sqrt(gx·gy)（pusher corner_evidence 的几何均值）。任一轴 < minCorner
 * 时计 0——单轴内容边（如孤立描边）不构成角点。坐标取整采样、夹到图内。
 */
export function cornerEvidenceAt(ev: EvidenceMaps, x: number, y: number, minCorner: number): number {
  const xi = Math.max(0, Math.min(ev.w - 1, Math.round(x)));
  const yi = Math.max(0, Math.min(ev.h - 1, Math.round(y)));
  const i = yi * ev.w + xi;
  const gx = ev.gx[i];
  const gy = ev.gy[i];
  if (!(gx >= minCorner) || !(gy >= minCorner)) return 0;
  const v = Math.sqrt(gx * gy);
  return Number.isFinite(v) ? v : 0;
}

// ============================================================================
// 逐线锚定精修（1-D corner anchor）
// ============================================================================

import { buildFlatnessTables } from "./lattice";

export interface AnchorRefineOptions {
  /** 候选窗口占格距比例，默认 0.25（同 snapCuts 的 SNAP_WINDOW） */
  windowRatio?: number;
  /** 双轴角点门槛（0..1 归一化梯度），默认 0.04（pusher min_edge_strength） */
  minCorner?: number;
  /** 角点证据奖励系数，默认 0.08（pusher edge_weight） */
  edgeWeight?: number;
  /** 位移 + 邻居不一致惩罚，默认 0.01（pusher regularization） */
  regularization?: number;
  /** 竖线族/横线族交替轮数，默认 2 */
  iterations?: number;
  /** 未动线证据增益门槛 = minCorner × 该值，默认 0.1（pusher 951-955 的 1-D 对应） */
  minGainRatio?: number;
}

export interface AnchorRefineResult {
  /** 精修后 cuts（契约同输入：长度 count+1、端点原值、递增、相邻间距 ≥ 0.5·step） */
  cutsX: number[];
  cutsY: number[];
  /** 诊断：位移 > 0.01px 的线数 */
  movedLines: number;
  /** 诊断：最终双轴证据达标的线数 */
  anchoredLines: number;
}

interface Resolved {
  windowRatio: number;
  minCorner: number;
  edgeWeight: number;
  regularization: number;
  iterations: number;
  minGainRatio: number;
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

/**
 * 单条线的角点证据：该线与正交族各内部线交点的 corner 证据中位数。
 * 正交内部线数 < 3 时证据记 0（图太小，精修不可靠）。
 * axis=0 竖线（pos 为列 x，交点 = (pos, ortho[j])）；
 * axis=1 横线（pos 为行 y，交点 = (ortho[j], pos)）——轴序不可换（审查 F-1）。
 */
function lineEvidence(
  ev: EvidenceMaps,
  orthoCuts: number[],
  pos: number,
  minCorner: number,
  axis: 0 | 1,
): number {
  if (orthoCuts.length - 2 < 3) return 0;
  const samples: number[] = [];
  for (let j = 1; j < orthoCuts.length - 1; j++) {
    samples.push(
      axis === 0
        ? cornerEvidenceAt(ev, pos, orthoCuts[j], minCorner)
        : cornerEvidenceAt(ev, orthoCuts[j], pos, minCorner),
    );
  }
  return medianOf(samples);
}

/** 单格内缩（70% 区域）子矩形的 RMS 偏差；退化（不可量）返回 null */
function cellRms(
  tables: { S1: Float64Array; S2: Float64Array; stride: number },
  w: number,
  h: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): number | null {
  const mx = (x1 - x0) * 0.15;
  const my = (y1 - y0) * 0.15;
  const xa = Math.max(0, Math.ceil(x0 + mx));
  const xb = Math.min(w - 1, Math.floor(x1 - mx));
  const ya = Math.max(0, Math.ceil(y0 + my));
  const yb = Math.min(h - 1, Math.floor(y1 - my));
  if (xb <= xa || yb <= ya) return null;
  const area = (xb - xa + 1) * (yb - ya + 1);
  const bb = (yb + 1) * tables.stride + (xb + 1);
  const bl = (yb + 1) * tables.stride + xa;
  const tr = ya * tables.stride + (xb + 1);
  const tl = ya * tables.stride + xa;
  const s1 = tables.S1[bb] - tables.S1[bl] - tables.S1[tr] + tables.S1[tl];
  const s2 = tables.S2[bb] - tables.S2[bl] - tables.S2[tr] + tables.S2[tl];
  const mean = s1 / area;
  const variance = Math.max(0, s2 / area - mean * mean);
  return Math.sqrt(variance);
}

/**
 * 单线两侧格子的 RMS 方差均值（竖线 = 左右两列 cell，横线 = 上下两行 cell）。
 * S1/S2 积分表每格 O(1)。一格都量不了（退化）时返回 Infinity（该候选落选）。
 */
function lineCellVariance(
  tables: { S1: Float64Array; S2: Float64Array; stride: number },
  w: number,
  h: number,
  axis: 0 | 1,
  lineIdx: number,
  cand: number,
  cur: number[],
  orthoCuts: number[],
): number {
  let acc = 0;
  let counted = 0;
  for (let j = 0; j < orthoCuts.length - 1; j++) {
    // 竖线：正交区间是 y；横线：正交区间是 x
    const o0 = orthoCuts[j];
    const o1 = orthoCuts[j + 1];
    const rects =
      axis === 0
        ? [
            [cur[lineIdx - 1], cand, o0, o1],
            [cand, cur[lineIdx + 1], o0, o1],
          ]
        : [
            [o0, o1, cur[lineIdx - 1], cand],
            [o0, o1, cand, cur[lineIdx + 1]],
          ];
    for (const rect of rects) {
      const rms = cellRms(tables, w, h, rect[0], rect[1], rect[2], rect[3]);
      if (rms === null) continue;
      acc += rms;
      counted++;
    }
  }
  return counted > 0 ? acc / counted : Infinity;
}

/**
 * 对一条线做候选搜索与接受判定（竖线/横线同构）。返回新位置（可能 = 原位置）。
 */
function refineLine(
  ev: EvidenceMaps,
  tables: { S1: Float64Array; S2: Float64Array; stride: number },
  w: number,
  h: number,
  axis: 0 | 1,
  lineIdx: number,
  seed: number[],
  cur: number[],
  orthoCuts: number[],
  prevDisp: number,
  o: Resolved,
): number {
  const count = seed.length - 1;
  const step = (seed[count] - seed[0]) / count;
  const window = Math.max(1, Math.round(o.windowRatio * step));
  const axisLimit = axis === 0 ? w : h;
  const lower = Math.max(seed[lineIdx] - window, cur[lineIdx - 1] + 0.5 * step, 1);
  const upper = Math.min(seed[lineIdx] + window, cur[lineIdx + 1] - 0.5 * step, axisLimit - 1);
  const current = cur[lineIdx];
  const currentDisp = current - seed[lineIdx];
  const currentEvidence = lineEvidence(ev, orthoCuts, current, o.minCorner, axis);
  const currentVar = lineCellVariance(tables, w, h, axis, lineIdx, current, cur, orthoCuts);
  const currentScore =
    currentVar +
    o.regularization * ((currentDisp / step) ** 2 + ((currentDisp - prevDisp) / step) ** 2) -
    o.edgeWeight * currentEvidence;

  let best = current;
  let bestScore = currentScore;
  let bestEvidence = currentEvidence;
  for (let cand = Math.ceil(lower); cand <= Math.floor(upper); cand++) {
    if (cand === current) continue;
    const evidence = lineEvidence(ev, orthoCuts, cand, o.minCorner, axis);
    if (evidence < o.minCorner) continue; // 硬门槛：无角点证据的候选不参评
    const cellVar = lineCellVariance(tables, w, h, axis, lineIdx, cand, cur, orthoCuts);
    if (!Number.isFinite(cellVar)) continue;
    const disp = cand - seed[lineIdx];
    const score =
      cellVar +
      o.regularization * ((disp / step) ** 2 + ((disp - prevDisp) / step) ** 2) -
      o.edgeWeight * evidence;
    if (
      score < bestScore - 1e-12 ||
      (Math.abs(score - bestScore) <= 1e-12 && Math.abs(disp) < Math.abs(best - seed[lineIdx]))
    ) {
      best = cand;
      bestScore = score;
      bestEvidence = evidence;
    }
  }

  // 增益门：未动过的线必须"证据增量 ≥ minCorner×minGainRatio"才许离开种子（防漂移）
  if (Math.abs(currentDisp) <= 1e-9 && best !== current) {
    if (bestEvidence < currentEvidence + o.minCorner * o.minGainRatio) return current;
  }
  return best;
}

/**
 * corner-anchor 逐线锚定精修：以 fitLattice+snapCuts 的 cuts 为种子，用双轴角点
 * 证据门控 + 格内方差目标 + 邻居位移正则，允许每条格线在 ±window 内独立移动。
 * - 双轴证据：孤立的单轴内容边（描边、色块边界）角点证据恒 0，拽不动格线；
 * - 增益门：本来就在种子上的线，证据没有实质增量不许动（防漂移）；
 * - 邻居正则：相邻线位移不一致受罚——局部成组变形可跟随，孤线乱动被抑制；
 * - 硬约束：端点不动、候选夹 ±window 与 min-gap 区间、输出重建后递增校验兜底。
 * 确定性：整数候选、平票取离种子近者、无随机。不 mutate 入参。
 */
export function anchorRefineCuts(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number,
  cutsX: number[],
  cutsY: number[],
  opts?: AnchorRefineOptions,
): AnchorRefineResult {
  const o = {
    windowRatio: opts?.windowRatio ?? 0.25,
    minCorner: opts?.minCorner ?? 0.04,
    edgeWeight: opts?.edgeWeight ?? 0.08,
    regularization: opts?.regularization ?? 0.01,
    iterations: opts?.iterations ?? 2,
    minGainRatio: opts?.minGainRatio ?? 0.1,
  };
  const unchanged = () => ({
    cutsX: cutsX.slice(),
    cutsY: cutsY.slice(),
    movedLines: 0,
    anchoredLines: 0,
  });
  if (cols < 2 || rows < 2 || cutsX.length !== cols + 1 || cutsY.length !== rows + 1) {
    return unchanged();
  }

  const ev = buildEvidenceMaps(rgba, w, h);
  const tables = buildFlatnessTables(rgba, w, h);
  const seedX = cutsX.slice();
  const seedY = cutsY.slice();
  const X = cutsX.slice();
  const Y = cutsY.slice();

  for (let round = 0; round < o.iterations; round++) {
    // 邻居位移用**轮首快照**（Jacobi 式）：Gauss-Seidel 的"后线看到前线新位移"
    // 会把单线 ±1 的落点误差沿邻接链级联放大（实测 10px 格单线偏移扩散到 9 条线）。
    const dispX = X.map((v, k) => v - seedX[k]);
    const dispY = Y.map((v, k) => v - seedY[k]);
    // 竖线族（k=1..cols-1，端点不动）
    for (let k = 1; k < cols; k++) {
      const prevDisp = k === 1 ? 0 : dispX[k - 1];
      X[k] = refineLine(ev, tables, w, h, 0, k, seedX, X, Y, prevDisp, o);
    }
    // 横线族
    for (let k = 1; k < rows; k++) {
      const prevDisp = k === 1 ? 0 : dispY[k - 1];
      Y[k] = refineLine(ev, tables, w, h, 1, k, seedY, Y, X, prevDisp, o);
    }
  }

  // 输出重建：0.01px 精度 + 递增校验兜底（违反 min-gap 的线回退种子）
  const rebuild = (seed: number[], cur: number[]) => {
    const count = seed.length - 1;
    const step = (seed[count] - seed[0]) / count;
    const out = seed.slice();
    for (let k = 1; k < count; k++) {
      let v = Math.round(cur[k] * 100) / 100;
      const upperBound = seed[k + 1] - 0.5 * step;
      if (v <= out[k - 1] + 0.5 * step || v >= upperBound) {
        v = seed[k];
      }
      out[k] = v;
    }
    out[0] = seed[0];
    out[count] = seed[count];
    return out;
  };
  const outX = rebuild(seedX, X);
  const outY = rebuild(seedY, Y);

  let movedLines = 0;
  let anchoredLines = 0;
  for (let k = 1; k < cols; k++) {
    if (Math.abs(outX[k] - seedX[k]) > 0.01) movedLines++;
    if (lineEvidence(ev, outY, outX[k], o.minCorner, 0) >= o.minCorner) anchoredLines++;
  }
  for (let k = 1; k < rows; k++) {
    if (Math.abs(outY[k] - seedY[k]) > 0.01) movedLines++;
    if (lineEvidence(ev, outX, outY[k], o.minCorner, 1) >= o.minCorner) anchoredLines++;
  }

  return { cutsX: outX, cutsY: outY, movedLines, anchoredLines };
}
