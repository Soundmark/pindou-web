/**
 * runlengths 检测器（移植自 pixel-art-fixer python/pixelfixer/runlengths.py）
 *
 * 核心思想：像素画由"色变边界之间的游程"构成，游程距离是格子尺寸 s 的
 * 整数倍。跨扫描线收集多滞后边界距离，用梳状函数 S(s)=mean_r cos(2π r/s)
 * 给候选步长打分（完全无相位依赖，容忍漂移/抖动）。最后做局部步长积分，
 * 恢复 AI 伪网格的"有效格子数"。
 */

import { percentile, boxFilterRows, medianBlur3x3 } from "./num";

const S_MIN = 2.05;
const S_MAX = 26.0;
const RUN_MIN = 2.0;
const RUN_MAX = 64.0;
const BIN = 0.25;
const COHERENCE = 7;
const THR_FRAC = 0.1;
const MAX_LAG = 4;
const TILINGS: [number, number][] = [
  [3, 3],
  [5, 5],
  [1, 8],
];

/** 4 通道浮点图像（RGB + alpha），平坦 (h*w*4) */
type Img4 = Float64Array;

function prep(rgba: Uint8ClampedArray, h: number, w: number): Img4 {
  // 4 通道各自独立 3×3 中值滤波（= Python 分别滤波 RGB 与 alpha）
  return medianBlur3x3(rgba, h, w, 4);
}

/** 边界位置。axis=1 → 沿 x 每行内；axis=0 → 沿 y 每列内。返回 (scanline, pos)。 */
function boundaries(img4: Img4, h: number, w: number, axis: 0 | 1): { ys: number[]; pos: number[] } {
  // 统一分析轴为 x：axis=0 时转置 (w, h, 4)
  let H = h;
  let W = w;
  let at: (r: number, c: number, ch: number) => number;
  if (axis === 1) {
    at = (r, c, ch) => img4[(r * w + c) * 4 + ch];
  } else {
    H = w;
    W = h;
    at = (r, c, ch) => img4[(c * h + r) * 4 + ch]; // 转置：原 (c=h_idx, r=w_idx)
  }
  if (W < 2) return { ys: [], pos: [] };

  // L1 通道差沿分析轴 → (H, W-1)
  const d = new Float64Array(H * (W - 1));
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W - 1; c++) {
      let acc = 0;
      for (let ch = 0; ch < 4; ch++) {
        const dv = at(r, c + 1, ch) - at(r, c, ch);
        acc += Math.abs(dv);
      }
      d[r * (W - 1) + c] = acc;
    }
  }
  // 跨线相干：沿垂直轴（rows）盒式平滑，真边界跨 ≥ 一个格子的行，噪点不会
  const dS = boxFilterRows(d, H, W - 1, COHERENCE);

  // 阈值 = max(20, 0.10 * p95(正梯度))
  const positive: number[] = [];
  for (let i = 0; i < H * (W - 1); i++) if (dS[i] > 0) positive.push(dS[i]);
  const p95 = positive.length ? percentile(positive, 95) : 0;
  const thr = Math.max(20.0, THR_FRAC * p95);

  const ys: number[] = [];
  const xs: number[] = [];
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W - 1; c++) {
      const v = dS[r * (W - 1) + c];
      const left = c > 0 ? dS[r * (W - 1) + c - 1] : 0;
      const right = c < W - 2 ? dS[r * (W - 1) + c + 1] : 0;
      if (v > thr && v > left && v >= right) {
        ys.push(r);
        xs.push(c);
      }
    }
  }
  // 抛物线亚像素细化
  const pos: number[] = [];
  for (let i = 0; i < xs.length; i++) {
    const r = ys[i];
    const c = xs[i];
    const dl = c > 0 ? dS[r * (W - 1) + c - 1] : 0;
    const dr = c < W - 2 ? dS[r * (W - 1) + c + 1] : 0;
    const dc = dS[r * (W - 1) + c];
    const denom = dl - 2 * dc + dr;
    let off = 0;
    if (Math.abs(denom) > 1e-6) off = 0.5 * (dl - dr) / denom;
    pos.push(c + Math.max(-0.5, Math.min(0.5, off)));
  }
  return { ys, pos };
}

/** 同扫描线内 lag=1..maxLag 的边界间距，过滤到 [RUN_MIN, RUN_MAX] */
function lagDiffs(ys: number[], pos: number[], maxLag = MAX_LAG): number[] {
  const out: number[] = [];
  for (let lag = 1; lag <= maxLag; lag++) {
    if (pos.length <= lag) break;
    for (let i = 0; i < pos.length - lag; i++) {
      if (ys[i + lag] !== ys[i]) continue;
      const d = pos[i + lag] - pos[i];
      if (d >= RUN_MIN && d <= RUN_MAX) out.push(d);
    }
  }
  return out;
}

/** 直方图（bins 数 = RUN_MAX/bin_w+1，range [0, RUN_MAX]），返回非空 bin */
function hist(runs: number[], binW: number): { counts: number[]; centers: number[] } {
  const nb = Math.floor(RUN_MAX / binW) + 1;
  const binWreal = RUN_MAX / nb;
  const counts = new Array(nb).fill(0);
  for (const r of runs) {
    let b = Math.floor(r / binWreal);
    if (b >= nb) b = nb - 1;
    if (b < 0) b = 0;
    counts[b]++;
  }
  const outC: number[] = [];
  const outX: number[] = [];
  for (let b = 0; b < nb; b++) {
    if (counts[b] > 0) {
      outC.push(counts[b]);
      outX.push((b + 0.5) * binWreal);
    }
  }
  return { counts: outC, centers: outX };
}

/** S(s) = 加权平均 cos(2π·center/s)，weights 可选（按 center） */
function combScore(runs: number[], sGrid: number[], weights?: (c: number) => number): { S: number[]; total: number } {
  const { counts, centers } = hist(runs, BIN);
  const total = counts.reduce((a, b) => a + b, 0);
  const S = sGrid.map((s) => {
    let num = 0;
    let den = 0;
    for (let i = 0; i < centers.length; i++) {
      const w = weights ? weights(centers[i]) : 1;
      num += counts[i] * w * Math.cos((2 * Math.PI * centers[i]) / s);
      den += counts[i] * w;
    }
    return den > 0 ? num / den : 0;
  });
  return { S, total };
}

/** 选步长：局部极大 + 近并列取"有基频支持的最大 s" */
function pickStep(runs: number[], sGrid: number[]): { s: number | null; v: number; cands: [number, number][] } {
  const { S, total } = combScore(runs, sGrid);
  if (total < 50) return { s: null, v: 0, cands: [] };
  const loc: number[] = [];
  for (let i = 1; i < S.length - 1; i++) {
    if (S[i] > S[i - 1] && S[i] >= S[i + 1]) loc.push(i);
  }
  if (loc.length === 0) return { s: null, v: 0, cands: [] };
  loc.sort((a, b) => S[b] - S[a]);
  const smax = S[loc[0]];
  if (smax <= 0) return { s: null, v: 0, cands: [] };
  const cands: [number, number][] = loc.slice(0, 12).map((i) => [sGrid[i], S[i]]);

  const fund = (s: number): number => {
    const tol = Math.max(0.6, 0.18 * s);
    let m = 0;
    for (const r of runs) if (Math.abs(r - s) < tol) m++;
    return m / total;
  };
  const tied = loc.filter((i) => S[i] >= 0.7 * smax).sort((a, b) => sGrid[b] - sGrid[a]);
  let bestS = sGrid[loc[0]];
  let bestV = smax;
  for (const i of tied) {
    if (fund(sGrid[i]) >= 0.04) {
      bestS = sGrid[i];
      bestV = S[i];
      break;
    }
  }
  return { s: bestS, v: bestV, cands };
}

/** 亚像素细化：细梳 + k 加权最小二乘 */
function refineStep(runs: number[], s0: number): number {
  if (runs.length === 0) return s0;
  const { counts, centers } = hist(runs, 0.05);
  const fine: number[] = [];
  for (let s = 0.94 * s0; s < 1.06 * s0; s += 0.002) fine.push(s);
  let best = 0;
  let bestV = -Infinity;
  for (let f = 0; f < fine.length; f++) {
    let acc = 0;
    for (let i = 0; i < centers.length; i++) {
      const wk = centers[i] / s0;
      acc += counts[i] * wk * Math.cos((2 * Math.PI * centers[i]) / fine[f]);
    }
    if (acc > bestV) {
      bestV = acc;
      best = f;
    }
  }
  let s = fine[best];
  for (let it = 0; it < 2; it++) {
    let num = 0;
    let den = 0;
    for (const r of runs) {
      const k = Math.round(r / s);
      if (k < 1) continue;
      const res = Math.abs(r - k * s);
      const w = Math.max(0, Math.min(1, 1 - res / (0.3 * s))) * k;
      num += w * k * r;
      den += w * k * k;
    }
    if (den <= 0) break;
    s = num / den;
  }
  return s;
}

/** 单 tile 的细梳峰；不可靠返回 null */
function tilePeak(diffs: number[], s0: number): number | null {
  if (diffs.length < 350) return null;
  const { counts, centers } = hist(diffs, 0.05);
  const fine: number[] = [];
  for (let s = 0.87 * s0; s < 1.13 * s0; s += 0.005) fine.push(s);
  let pk = 0;
  let pkV = -Infinity;
  const tot = counts.reduce((a, b) => a + b, 0) || 1;
  for (let f = 0; f < fine.length; f++) {
    let acc = 0;
    for (let i = 0; i < centers.length; i++) acc += counts[i] * Math.cos((2 * Math.PI * centers[i]) / fine[f]);
    acc /= tot;
    if (acc > pkV) {
      pkV = acc;
      pk = f;
    }
  }
  if (pk === 0 || pk === fine.length - 1 || pkV < 0.12) return null;
  return fine[pk];
}

/** 局部步长积分：cols = W * mean(1/s_local)，容忍 AI 伪网格的尺度漂移 */
function integrateStep(ys: number[], pos: number[], nPerp: number, nScan: number, s0: number): number {
  const inv: number[] = [];
  for (const [tp, tsc] of TILINGS) {
    const ye = linspace(0, nPerp, tp + 1);
    const xe = linspace(0, nScan, tsc + 1);
    for (let i = 0; i < tp; i++) {
      for (let j = 0; j < tsc; j++) {
        const mYs: number[] = [];
        const mPos: number[] = [];
        for (let k = 0; k < ys.length; k++) {
          if (ys[k] >= ye[i] && ys[k] < ye[i + 1] && pos[k] >= xe[j] && pos[k] < xe[j + 1]) {
            mYs.push(ys[k]);
            mPos.push(pos[k]);
          }
        }
        const sI = tilePeak(lagDiffs(mYs, mPos), s0);
        if (sI !== null) inv.push(1 / sI);
      }
    }
  }
  if (inv.length === 0) return s0;
  const mean = inv.reduce((a, b) => a + b, 0) / inv.length;
  return 1 / mean;
}

function linspace(a: number, b: number, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(a + ((b - a) * i) / (n - 1));
  return out;
}

export interface RunlengthsResult {
  step_x: number;
  step_y: number;
  cols: number;
  rows: number;
  phase_x: number;
  phase_y: number;
  score_x: number;
  score_y: number;
  candidates: [number, number][];
}

/** runlengths 检测入口 */
export function detectRunlengths(rgba: Uint8ClampedArray, h: number, w: number): RunlengthsResult {
  const img4 = prep(rgba, h, w);
  const sGrid: number[] = [];
  for (let s = S_MIN; s < S_MAX; s += 0.01) sGrid.push(s);

  const axes: Record<string, { s: number | null; v: number; runs: number[]; ys: number[]; pos: number[]; cands: [number, number][] }> = {};
  for (const [axis, name] of [
    [1, "x"],
    [0, "y"],
  ] as const) {
    const { ys, pos } = boundaries(img4, h, w, axis);
    const runs = lagDiffs(ys, pos);
    let s: number | null = null;
    let v = 0;
    let cands: [number, number][] = [];
    const picked = pickStep(runs, sGrid);
    if (picked.s !== null) {
      s = refineStep(runs, picked.s);
      v = picked.v;
      cands = picked.cands;
    }
    axes[name] = { s, v, runs, ys, pos, cands };
  }

  let sx = axes.x.s;
  let sy = axes.y.s;
  const vx = axes.x.v;
  const vy = axes.y.v;

  if (sx === null && sy === null) {
    return {
      step_x: 8,
      step_y: 8,
      cols: Math.round(w / 8),
      rows: Math.round(h / 8),
      phase_x: 0,
      phase_y: 0,
      score_x: 0,
      score_y: 0,
      candidates: [],
    };
  }

  // 跨轴调和：弱轴借用强轴步长
  if (sx === null || (sy !== null && vx < 0.5 * vy && Math.abs(sx! - sy) > 0.15 * sy)) {
    const sx2 = axes.x.runs.length ? refineStep(axes.x.runs, sy!) : sy!;
    if (Math.abs(sx2 - sy!) < 0.15 * sy!) sx = sx2;
  }
  if (sy === null || (sx !== null && vy < 0.5 * vx && Math.abs(sy! - sx) > 0.15 * sx)) {
    const sy2 = axes.y.runs.length ? refineStep(axes.y.runs, sx!) : sx!;
    if (Math.abs(sy2 - sx!) < 0.15 * sx!) sy = sy2;
  }
  if (sx === null) sx = sy;
  if (sy === null) sy = sx;

  sx = integrateStep(axes.x.ys, axes.x.pos, h, w, sx!);
  sy = integrateStep(axes.y.ys, axes.y.pos, w, h, sy!);

  // 方形调和：两轴差 <8.5% 视为噪声，取调和平均
  const rel = Math.abs(sx! - sy!) / (0.5 * (sx! + sy!));
  if (rel < 0.085 || (rel < 0.15 && Math.max(vx, vy) < 0.15)) {
    const pooled = 2 / (1 / sx! + 1 / sy!);
    sx = sy = pooled;
  }

  const cands = (axes.x.cands || [])
    .concat(axes.y.cands || [])
    .sort((a, b) => b[1] - a[1]);

  return {
    step_x: sx!,
    step_y: sy!,
    cols: Math.round(w / sx!),
    rows: Math.round(h / sy!),
    phase_x: 0,
    phase_y: 0,
    score_x: vx,
    score_y: vy,
    candidates: cands,
  };
}
