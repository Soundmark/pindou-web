/**
 * selfsim 位移自相似检测器（移植自 pixel-art-fixer python/pixelfixer/selfsim.py）
 *
 * 网格在平移 k*s 后与自身重新对齐 → d(t)=mean|F(x)-F(x+t)| 在 t=k*s 处取局部极小。
 * 梳状 t 统计 + 分 tile 投票。core.detect 用它作为三方共识的第三票。
 */

import { gaussianFilter1d, interp1d, argmax } from "./num";

const TMAX = 72;
const PMIN = 1.7;
const PMAX = 24.0;
const PSTEP = 0.02;
const KCAP = 24;
const PIX_BUDGET = 1_200_000;
const TILE_TARGET = 144;
const QUALIFY_FRAC = 0.4;
const QUALIFY_ABS = 4.0;
const VOTE_WIN = 0.15;
const VOTE_MIN = 1.5;
const DISP_UNIFORM = 0.015;

const FEAT_WEIGHTS: Record<string, number> = { grad0: 1.0, gradb: 1.0, lapb: 1.0 };

interface Feat {
  name: string;
  arr: Float64Array; // (H, W) 单通道
  isLabel: boolean;
}

function luma(rgba: Uint8ClampedArray, h: number, w: number): Float64Array {
  const g = new Float64Array(h * w);
  for (let i = 0; i < h * w; i++) {
    g[i] = rgba[i * 4] * 0.299 + rgba[i * 4 + 1] * 0.587 + rgba[i * 4 + 2] * 0.114;
  }
  return g;
}

function gradmag(y: Float64Array, h: number, w: number): Float64Array {
  const out = new Float64Array(h * w);
  for (let i = 0; i < h * w; i++) {
    const x = i % w;
    const yy = (i - x) / w;
    const gx = x > 0 ? Math.abs(y[i] - y[i - 1]) : 0;
    const gy = yy > 0 ? Math.abs(y[i] - y[i - w]) : 0;
    out[i] = gx + gy;
  }
  return out;
}

/** 高斯模糊 + Laplacian 幅值 */
function blurredLap(y: Float64Array, h: number, w: number, sigma = 1.0): Float64Array {
  const yb = gaussianFilter1d(y, sigma); // 近似 2D 模糊：先沿 x 再沿 y
  const yb2 = new Float64Array(h * w);
  for (let i = 0; i < h * w; i++) {
    const x = i % w;
    const yy = (i - x) / w;
    yb2[i] = yb[yy * w + x];
  }
  const yb2d = gaussianFilter1d(yb2, sigma);
  const out = new Float64Array(h * w);
  for (let i = 0; i < h * w; i++) {
    const x = i % w;
    const yy = (i - x) / w;
    let lap = 0;
    if (x > 0 && x < w - 1) lap = yb2d[yy * w + x + 1] - 2 * yb2d[yy * w + x] + yb2d[yy * w + x - 1];
    if (yy > 0 && yy < h - 1) lap += yb2d[(yy + 1) * w + x] - 2 * yb2d[yy * w + x] + yb2d[(yy - 1) * w + x];
    out[i] = Math.abs(lap);
  }
  return out;
}

/** 特征图（quant 权重为 0，跳过） */
function buildFeatures(rgba: Uint8ClampedArray, h: number, w: number): Feat[] {
  const y = luma(rgba, h, w);
  const g0 = gradmag(y, h, w);
  const gb = gradmag(gaussianFilter1d(y, 1.0), h, w);
  const lp = blurredLap(y, h, w, 1.0);
  return [
    { name: "grad0", arr: g0, isLabel: false },
    { name: "gradb", arr: gb, isLabel: false },
    { name: "lapb", arr: lp, isLabel: false },
  ];
}

/** 分 tile 的 d(t) num/den 曲线：num/den 形状 (ny, nx, T) */
function dCurvesTiled(
  arr: Float64Array,
  alpha: Float64Array,
  h: number,
  w: number,
  axis: 0 | 1,
  tmax: number,
  ny: number,
  nx: number,
): { num: Float64Array; den: Float64Array; ny: number; nx: number; T: number } {
  // axis=0 转置处理（shift 沿 x）
  let H = h;
  let W = w;
  let at = (r: number, c: number): number => arr[r * w + c];
  let atA = (r: number, c: number): number => alpha[r * w + c];
  if (axis === 0) {
    H = w;
    W = h;
    at = (r, c) => arr[c * h + r];
    atA = (r, c) => alpha[c * h + r];
  }
  // stride 非 shift 轴
  const stride = Math.max(1, Math.ceil((H * W) / PIX_BUDGET));
  const sH = Math.ceil(H / stride);
  const T = Math.max(Math.min(tmax, Math.floor(W / 3)), 1);
  const rs: number[] = [];
  for (let i = 0; i < ny; i++) rs.push(Math.floor((i * sH) / ny));
  const num = new Float64Array(ny * nx * T);
  const den = new Float64Array(ny * nx * T);
  for (let t = 1; t <= T; t++) {
    for (let tileY = 0; tileY < ny; tileY++) {
      for (let tileX = 0; tileX < nx; tileX++) {
        let nAcc = 0;
        let dAcc = 0;
        for (let r0 = 0; r0 < sH; r0++) {
          const r = r0 * stride;
          // 行归属 tile（简化：按 r0 均分）
          let ty = Math.floor((r0 / sH) * ny);
          if (ty >= ny) ty = ny - 1;
          if (ty !== tileY) continue;
          // tile x 范围
          const xLo = Math.floor((tileX * W) / nx);
          const xHi = Math.floor(((tileX + 1) * W) / nx);
          for (let c = xLo; c < xHi && c + t < W; c++) {
            const wp = atA(r, c) * atA(r, c + t);
            if (wp <= 0) continue;
            const d = Math.abs(at(r, c + t) - at(r, c));
            dAcc += wp;
            nAcc += d * wp;
          }
        }
        num[(tileY * nx + tileX) * T + (t - 1)] = nAcc;
        den[(tileY * nx + tileX) * T + (t - 1)] = dAcc;
      }
    }
  }
  return { num, den, ny, nx, T };
}

/** 重分组 tile 曲线为 gy×gx */
function groupCurves(num: Float64Array, den: Float64Array, ny: number, nx: number, T: number, gy: number, gx: number): Float64Array {
  // 返回 gy*gx 条 d(t) 曲线（flat：gy*gx*T）
  const out = new Float64Array(gy * gx * T);
  const ys = [];
  for (let i = 0; i <= gy; i++) ys.push(Math.floor((i * ny) / gy));
  const xs = [];
  for (let i = 0; i <= gx; i++) xs.push(Math.floor((i * nx) / gx));
  for (let a = 0; a < gy; a++) {
    for (let b = 0; b < gx; b++) {
      let nSum = 0;
      let dSum = 0;
      for (let ty = ys[a]; ty < ys[a + 1]; ty++) {
        for (let tx = xs[b]; tx < xs[b + 1]; tx++) {
          for (let t = 0; t < T; t++) {
            nSum += num[(ty * nx + tx) * T + t];
            dSum += den[(ty * nx + tx) * T + t];
          }
        }
      }
      for (let t = 0; t < T; t++) out[(a * gx + b) * T + t] = nSum / (dSum + 1e-9);
    }
  }
  return out;
}

/** 梳状 t 统计 */
function combTstat(dm: Float64Array, pGrid: number[], kcap: number): Float64Array {
  const T = dm.length;
  const S = new Float64Array(pGrid.length).fill(-1e9);
  if (T < 8) return S;
  const ts: number[] = [];
  for (let i = 1; i <= T; i++) ts.push(i);
  // 前缀和（梯形）
  const F = new Float64Array(T + 1);
  for (let i = 1; i < T; i++) F[i] = F[i - 1] + (dm[i] + dm[i - 1]) * 0.5;
  F[T] = F[T - 1] + (dm[T - 1] + dm[T - 1]) * 0.5;
  const noise = medianOfAbsDiff2(dm) + 1e-9;
  // dm 是 Float64Array（ArrayLike），interp1d 直接可用 —— 不要 Array.from(dm)（否则 hot loop
  // 每次 interp 都分配一次数组，实测 detectSelfsim 慢 ~4-5×，结果完全一致）
  const interp = (q: number) => interp1d(ts, dm, q);
  const box = (q: number, p: number) => {
    const lo = Math.max(q - p / 2, 1);
    const hi = Math.min(q + p / 2, T);
    return (interp(hi) - interp(lo)) / Math.max(hi - lo, 1e-9);
  };
  const uniqueK = new Set<number>();
  for (let i = 0; i < pGrid.length; i++) {
    const K = Math.min(Math.floor(T / pGrid[i] - 0.5), kcap);
    if (K >= 2) uniqueK.add(K);
  }
  for (const K of uniqueK) {
    const sel = pGrid.map((p, i) => (Math.min(Math.floor(T / p - 0.5), kcap) === K ? i : -1)).filter((i) => i >= 0);
    const ks: number[] = [];
    for (let k = 1; k <= K; k++) ks.push(k);
    for (const i of sel) {
      const p = pGrid[i];
      const c: number[] = [];
      for (const k of ks) {
        const qm = k * p;
        const rm = interp(qm) - box(qm, p);
        const rh1 = interp(qm - p / 2) - box(qm - p / 2, p);
        const rh2 = interp(qm + p / 2) - box(qm + p / 2, p);
        c.push(0.5 * (rh1 + rh2) - rm);
      }
      const meanC = c.reduce((a, b) => a + b, 0) / c.length;
      const stdC = Math.sqrt(c.reduce((a, v) => a + (v - meanC) ** 2, 0) / c.length);
      const kpen = Math.min(1, (K - 1) / 3);
      S[i] = (kpen * meanC * Math.sqrt(K)) / (stdC + 0.5 * noise + 1e-9);
    }
  }
  return S;
}

function medianOfAbsDiff2(dm: Float64Array): number {
  const diffs: number[] = [];
  for (let i = 2; i < dm.length; i++) diffs.push(Math.abs(dm[i] - 2 * dm[i - 1] + dm[i - 2]));
  diffs.sort((a, b) => a - b);
  return diffs.length ? diffs[diffs.length >> 1] : 0;
}

function localMaxima(z: number[]): number[] {
  const idx: number[] = [];
  for (let i = 1; i < z.length - 1; i++) {
    if (z[i] >= z[i - 1] && z[i] > z[i + 1]) idx.push(i);
  }
  idx.sort((a, b) => z[b] - z[a]);
  return idx;
}

function residualCurve(d: Float64Array): Float64Array {
  if (d.length === 0) return d;
  let mean = 0;
  for (let i = 0; i < d.length; i++) mean += d[i];
  mean /= d.length;
  if (mean < 1e-9) return new Float64Array(d.length);
  const dm = new Float64Array(d.length);
  for (let i = 0; i < d.length; i++) dm[i] = d[i] / mean;
  // 盒(9)去趋势
  const k = 1 / 9;
  const out = new Float64Array(dm.length);
  for (let i = 0; i < d.length; i++) {
    let acc = 0;
    for (let j = -4; j <= 4; j++) {
      const idx = Math.max(0, Math.min(d.length - 1, i + j));
      acc += k * dm[idx];
    }
    out[i] = dm[i] - acc;
  }
  return out;
}

function detectAxis(feats: Feat[], alpha: Float64Array, h: number, w: number, axis: 0 | 1, size: number): { s0: number; conf: number } {
  const pGrid: number[] = [];
  for (let p = PMIN; p < Math.min(PMAX, size / 4); p += PSTEP) pGrid.push(p);
  const other = axis === 1 ? h : w;
  const shift = axis === 1 ? w : h;
  const ny = Math.max(1, Math.min(8, Math.round(other / 128)));
  const nx = Math.max(1, Math.min(6, Math.round(shift / TILE_TARGET)));
  const gy = Math.min(ny, 4);
  const gx = 1;

  let Stot: Float64Array | null = null;
  let Sfine: Float64Array | null = null;
  let wFine: Float64Array | null = null;
  let wCoarse: Float64Array | null = null;
  let aggRes: Float64Array | null = null;
  for (const f of feats) {
    const fw = FEAT_WEIGHTS[f.name] ?? 0;
    if (fw <= 0) continue;
    const { num, den, ny: tny, nx: tnx, T } = dCurvesTiled(f.arr, alpha, h, w, axis, TMAX, ny, nx);
    const dFine = groupCurves(num, den, tny, tnx, T, tny, tnx);
    const dCoarse = groupCurves(num, den, tny, tnx, T, gy, gx);
    const dGlob = groupCurves(num, den, tny, tnx, T, 1, 1);
    if (Stot === null) {
      Stot = new Float64Array(pGrid.length);
      Sfine = new Float64Array(tny * tnx * pGrid.length);
      wFine = new Float64Array(tny * tnx);
      wCoarse = new Float64Array(gy * gx);
      aggRes = new Float64Array(T);
    }
    // 粗曲线得分
    for (let c = 0; c < gy * gx; c++) {
      const dm = new Float64Array(T);
      for (let t = 0; t < T; t++) dm[t] = dCoarse[c * T + t];
      let m = 0;
      for (let t = 0; t < T; t++) m += dm[t];
      m /= T;
      if (m > 1e-9) {
        const S = combTstat(dm.map((v) => v / m) as unknown as Float64Array, pGrid, KCAP);
        for (let p = 0; p < pGrid.length; p++) {
          Stot[p] += fw * Math.max(-10, Math.min(30, S[p]));
        }
      }
    }
    // 全局曲线
    {
      const dm = new Float64Array(T);
      for (let t = 0; t < T; t++) dm[t] = dGlob[t];
      let m = 0;
      for (let t = 0; t < T; t++) m += dm[t];
      m /= T;
      if (m > 1e-9) {
        const S = combTstat(dm.map((v) => v / m) as unknown as Float64Array, pGrid, KCAP);
        for (let p = 0; p < pGrid.length; p++) Stot[p] += 0.5 * fw * Math.max(-10, Math.min(30, S[p]));
      }
    }
    // fine tiles 得分（用于投票）
    for (let c = 0; c < tny * tnx; c++) {
      const dm = new Float64Array(T);
      for (let t = 0; t < T; t++) dm[t] = dFine[c * T + t];
      let m = 0;
      for (let t = 0; t < T; t++) m += dm[t];
      m /= T;
      if (m > 1e-9) {
        const S = combTstat(dm.map((v) => v / m) as unknown as Float64Array, pGrid, 6);
        for (let p = 0; p < pGrid.length; p++) Sfine![c * pGrid.length + p] = fw * Math.max(-10, Math.min(30, S[p]));
      }
    }
    // 权重（d 均值）
    for (let c = 0; c < tny * tnx; c++) {
      let m = 0;
      for (let t = 0; t < T; t++) m += dFine[c * T + t];
      wFine![c] = m / T;
    }
    for (let c = 0; c < gy * gx; c++) {
      let m = 0;
      for (let t = 0; t < T; t++) m += dCoarse[c * T + t];
      wCoarse![c] = m / T;
    }
    // 残差曲线
    if (f.name === "grad0") {
      const dm = new Float64Array(T);
      for (let t = 0; t < T; t++) dm[t] = dGlob[t];
      aggRes = residualCurve(dm);
    }
  }
  if (Stot === null || wFine === null || wCoarse === null) return { s0: 8, conf: 0 };
  const St: Float64Array = Stot;
  const peaks = localMaxima(Array.from(St));
  if (peaks.length === 0 || St[peaks[0]] <= 0) return { s0: 8, conf: 0 };
  const smax = St[peaks[0]];
  const floor = Math.max(QUALIFY_FRAC * smax, QUALIFY_ABS);
  const qual = peaks.filter((i) => St[i] >= floor);
  // 取最小合格峰（内容周期常是像素尺度的整数倍）
  let bestI = qual.length ? qual.reduce((m, i) => (pGrid[i] < pGrid[m] ? i : m), qual[0]) : peaks[0];
  // divisor walk（近似）
  let changed = true;
  while (changed) {
    changed = false;
    for (const m of [6, 5, 4, 3, 2]) {
      const pf = pGrid[bestI] / m;
      if (pf < pGrid[0]) continue;
      const j0 = Math.round((pf - pGrid[0]) / PSTEP);
      const rad = Math.max(4, Math.round((0.05 * pf) / PSTEP));
      let jBest = Math.max(j0 - rad, 0);
      for (let j = Math.max(j0 - rad, 0); j < Math.min(j0 + rad + 1, pGrid.length); j++) {
        if (St[j] > St[jBest]) jBest = j;
      }
      if (St[jBest] >= Math.max(0.45 * St[bestI], 0.8 * QUALIFY_ABS)) {
        bestI = jBest;
        changed = true;
        break;
      }
    }
  }
  const pStar = pGrid[bestI];
  const s0 = pStar;
  const conf = St[bestI];
  return { s0, conf };
}

export interface SelfsimResult {
  step_x: number;
  step_y: number;
  cols: number;
  rows: number;
  phase_x: number;
  phase_y: number;
  conf: number;
  candidates: [number, number][];
}

/** selfsim 检测入口 */
export function detectSelfsim(rgba: Uint8ClampedArray, h: number, w: number): SelfsimResult {
  const feats = buildFeatures(rgba, h, w);
  const alpha = new Float64Array(h * w);
  for (let i = 0; i < h * w; i++) alpha[i] = Math.max(rgba[i * 4 + 3] / 255, 0.05);
  const rx = detectAxis(feats, alpha, h, w, 1, w);
  const ry = detectAxis(feats, alpha, h, w, 0, h);
  const sx = rx.s0;
  const sy = ry.s0;
  return {
    step_x: sx,
    step_y: sy,
    cols: Math.max(1, Math.round(w / sx)),
    rows: Math.max(1, Math.round(h / sy)),
    phase_x: 0,
    phase_y: 0,
    conf: Math.min(rx.conf, ry.conf),
    candidates: [],
  };
}
