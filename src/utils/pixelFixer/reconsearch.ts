/**
 * reconsearch 蒸馏性通道（移植自 pixel-art-fixer python/pixelfixer/reconsearch.py）
 *
 * core.detect 只用它的 _prep / AxisData.eval_s / _s_grid / _coarse_curves /
 * _trend_fn / _score：度量"盒子降采样→最近邻上采样往返误差 = 单元内方差"，
 * 作为倍频/八度仲裁（distillability）。
 */

import { kmeansQuantize } from "./kmeans";
import { eighSymmetric } from "./num";

const S_MIN = 1.6;
const S_MAX = 24.0;
const S_RATIO = 1.025;
const MAX_ROWS = 360;
const N_ROWBLOCKS = 5;
const N_COLSEGS = 8;
const KMEANS_K = 14;

/** k-means 量化预乘 RGB → 质心色图 */
function quantize(rgb: Float32Array, w: number, h: number): Float32Array {
  // 复用像素级 k-means（喂入假 RGBA：alpha=255，rgb=预乘值）
  const fake = new Uint8ClampedArray(h * w * 4);
  for (let i = 0; i < h * w; i++) {
    fake[i * 4] = Math.max(0, Math.min(255, Math.round(rgb[i * 3])));
    fake[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(rgb[i * 3 + 1])));
    fake[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(rgb[i * 3 + 2])));
    fake[i * 4 + 3] = 255;
  }
  const km = kmeansQuantize(fake, w, h, KMEANS_K, 48000, 0);
  const out = new Float32Array(h * w * 3);
  for (let i = 0; i < h * w; i++) {
    const c = km.labels[i];
    out[i * 3] = km.centers[c * 3];
    out[i * 3 + 1] = km.centers[c * 3 + 1];
    out[i * 3 + 2] = km.centers[c * 3 + 2];
  }
  return out;
}

/** PCA 通道：取前 2 主成分，alpha 若变化则追加（返回 { comps, C }） */
function pcaChannels(img3: Float32Array, alpha: Float32Array, w: number, h: number): { comps: Float32Array; C: number } {
  const n = h * w;
  const mu = new Array(3).fill(0);
  for (let i = 0; i < n; i++) {
    mu[0] += img3[i * 3];
    mu[1] += img3[i * 3 + 1];
    mu[2] += img3[i * 3 + 2];
  }
  mu[0] /= n;
  mu[1] /= n;
  mu[2] /= n;
  // 协方差 3×3
  const cov = new Float64Array(9);
  for (let i = 0; i < n; i++) {
    const x0 = img3[i * 3] - mu[0];
    const x1 = img3[i * 3 + 1] - mu[1];
    const x2 = img3[i * 3 + 2] - mu[2];
    cov[0] += x0 * x0;
    cov[1] += x0 * x1;
    cov[2] += x0 * x2;
    cov[4] += x1 * x1;
    cov[5] += x1 * x2;
    cov[8] += x2 * x2;
  }
  for (let i = 0; i < 9; i++) cov[i] /= n;
  cov[3] = cov[1];
  cov[6] = cov[2];
  cov[7] = cov[5];
  const { values, vectors } = eighSymmetric(cov, 3);
  // 降序特征值 → 取前 2
  const order = [0, 1, 2].sort((a, b) => values[b] - values[a]);
  const comps = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    const x0 = img3[i * 3] - mu[0];
    const x1 = img3[i * 3 + 1] - mu[1];
    const x2 = img3[i * 3 + 2] - mu[2];
    for (let c = 0; c < 2; c++) {
      const e = order[c];
      comps[i * 2 + c] = x0 * vectors[e * 3 + 0] + x1 * vectors[e * 3 + 1] + x2 * vectors[e * 3 + 2];
    }
  }
  // alpha 若变化则追加第 3 通道
  let aStd = 0;
  const aMean = alpha.reduce((a, b) => a + b, 0) / n;
  for (let i = 0; i < n; i++) aStd += (alpha[i] - aMean) ** 2;
  aStd = Math.sqrt(aStd / n);
  if (aStd > 2) {
    const out = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      out[i * 3] = comps[i * 2];
      out[i * 3 + 1] = comps[i * 2 + 1];
      out[i * 3 + 2] = alpha[i] - aMean;
    }
    return { comps: out, C: 3 };
  }
  return { comps, C: 2 };
}

/** _prep：预乘 → k-means 量化 → PCA，返回 { ch, C } */
export function prep(rgba: Uint8ClampedArray, h: number, w: number): { ch: Float32Array; C: number } {
  const n = h * w;
  const rgb = new Float32Array(n * 3);
  const alpha = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3] / 255;
    rgb[i * 3] = rgba[i * 4] * a;
    rgb[i * 3 + 1] = rgba[i * 4 + 1] * a;
    rgb[i * 3 + 2] = rgba[i * 4 + 2] * a;
    alpha[i] = a;
  }
  const q = quantize(rgb, w, h);
  const pc = pcaChannels(q, alpha, w, h);
  return { ch: pc.comps, C: pc.C };
}

export class AxisData {
  S: Float64Array; // (H, W+1, C)
  Q: Float64Array; // (H, W+1, C)
  H: number;
  W: number;
  C: number;
  nbr: number;
  rEdges: number[];
  maxNbc: number;
  seg: Map<number, { cEdges: number[]; qT: Float64Array }>;
  tSum: number;

  constructor(ch: Float32Array, chH: number, chW: number, C: number, axis: 0 | 1) {
    // axis=0 分析宽度(x)；axis=1 转置先
    let H = axis === 0 ? chH : chW;
    const W = axis === 0 ? chW : chH;
    const at = (r: number, c: number, cc: number): number =>
      axis === 0 ? ch[(r * chW + c) * C + cc] : ch[(c * chH + r) * C + cc];
    if (H > MAX_ROWS) {
      const rows: number[] = [];
      for (let i = 0; i < MAX_ROWS; i++) rows.push(Math.floor((i * H) / MAX_ROWS));
      // 抽样行重建（简化：直接取整除索引行的值，另建映射）
      const newH = MAX_ROWS;
      this.H = newH;
      this.W = W;
      this.C = C;
      this.S = new Float64Array(newH * (W + 1) * C);
      this.Q = new Float64Array(newH * (W + 1) * C);
      for (let r = 0; r < newH; r++) {
        const srcRow = rows[r];
        let s = 0;
        for (let c = 0; c < W; c++) {
          for (let cc = 0; cc < C; cc++) {
            const v = at(srcRow, c, cc);
            s += v;
            this.S[(r * (W + 1) + c + 1) * C + cc] = s;
          }
        }
        let q = 0;
        for (let c = 0; c < W; c++) {
          for (let cc = 0; cc < C; cc++) {
            const v = at(srcRow, c, cc);
            q += v * v;
          }
          this.Q[(r * (W + 1) + c + 1) * C] += q;
        }
      }
      H = newH;
    } else {
      this.H = H;
      this.W = W;
      this.C = C;
      this.S = new Float64Array(H * (W + 1) * C);
      this.Q = new Float64Array(H * (W + 1) * C);
      for (let r = 0; r < H; r++) {
        let s = 0;
        for (let c = 0; c < W; c++) {
          for (let cc = 0; cc < C; cc++) {
            const v = at(r, c, cc);
            s += v;
            this.S[(r * (W + 1) + c + 1) * C + cc] = s;
          }
        }
        let q = 0;
        for (let c = 0; c < W; c++) {
          for (let cc = 0; cc < C; cc++) {
            const v = at(r, c, cc);
            q += v * v;
          }
          this.Q[(r * (W + 1) + c + 1) * C] += q;
        }
      }
    }
    this.nbr = Math.max(1, Math.min(N_ROWBLOCKS, Math.floor(H / 48)));
    this.rEdges = [];
    for (let i = 0; i <= this.nbr; i++) this.rEdges.push(Math.round((H * i) / this.nbr));
    this.maxNbc = Math.max(1, Math.min(N_COLSEGS, Math.floor(W / 96)));
    this.seg = new Map();
    for (let nbc = 1; nbc <= this.maxNbc; nbc++) {
      const cEdges: number[] = [];
      for (let i = 0; i <= nbc; i++) cEdges.push(Math.round((W * i) / nbc));
      // q_t per rowblock: sum over segments of Q diff, over rowblocks
      const qT = new Float64Array(this.nbr);
      for (let rb = 0; rb < this.nbr; rb++) {
        let acc = 0;
        for (let r = this.rEdges[rb]; r < this.rEdges[rb + 1]; r++) {
          for (let segI = 0; segI < nbc; segI++) {
            const c0 = cEdges[segI];
            const c1 = cEdges[segI + 1];
            acc += this.Q[(r * (W + 1) + c1) * C] - this.Q[(r * (W + 1) + c0) * C];
          }
        }
        qT[rb] = acc;
      }
      this.seg.set(nbc, { cEdges, qT });
    }
    // 归一化：总方差（去掉每 rowblock 均值）
    let tSum = 0;
    const { cEdges } = this.seg.get(1)!;
    for (let rb = 0; rb < this.nbr; rb++) {
      let en = 0;
      for (let r = this.rEdges[rb]; r < this.rEdges[rb + 1]; r++) {
        for (let cc = 0; cc < C; cc++) {
          const scol = this.S[(r * (W + 1) + cEdges[1]) * C + cc] - this.S[(r * (W + 1) + cEdges[0]) * C + cc];
          en += (scol * scol) / W;
        }
      }
      const q = this.seg.get(1)!.qT[rb];
      tSum += Math.max(q - en, 1e-9);
    }
    this.tSum = tSum;
  }

  /** 每段持有 >= min_cells 格子的段数 */
  nbcFor(s: number, minCells = 15): number {
    return Math.max(1, Math.min(this.maxNbc, Math.floor(this.W / (minCells * s))));
  }

  private nPhase(s: number, dense = false): number {
    const n = Math.max(8, Math.min(40, Math.round((dense ? 4 : 2) * s)));
    return n & ~1;
  }

  /** 多相位的分 tile 单元能量：(P, nbr, nbc) */
  energyTilesMulti(s: number, phases: number[], nbc: number): Float64Array {
    const W = this.W;
    const { cEdges } = this.seg.get(nbc)!;
    const P = phases.length;
    const J = Math.ceil(W / s) + 2;
    // 相位 + k*s 的分数边界
    const B: number[][] = [];
    for (let p = 0; p < P; p++) {
      const row: number[] = [];
      for (let k = -1; k < J; k++) {
        let v = phases[p] + s * k;
        v = Math.max(0, Math.min(W, v));
        row.push(v);
      }
      B.push(row);
    }
    const out = new Float64Array(P * this.nbr * nbc);
    for (let p = 0; p < P; p++) {
      // 每行、每段：能量 = Σ_cells (ΔS)^2 / width
      const cellEnergy = new Float64Array(this.H * J);
      for (let r = 0; r < this.H; r++) {
        for (let j = 0; j < J; j++) {
          const b0 = B[p][j];
          const b1 = B[p][j + 1];
          const width = Math.max(b1 - b0, 1e-3);
          let e = 0;
          for (let cc = 0; cc < this.C; cc++) {
            const i0 = Math.floor(b0);
            const i1 = Math.min(W, Math.floor(b1) + 1);
            // 插值 S at b0/b1（分数边界）
            const s0 = this.interpS(r, b0, cc);
            const s1 = this.interpS(r, b1, cc);
            const d = s1 - s0;
            e += (d * d) / width;
          }
          cellEnergy[r * J + j] = e;
        }
      }
      // 段内列求和 → (H, nbc)，再按 rowblock 求和
      for (let rb = 0; rb < this.nbr; rb++) {
        for (let segI = 0; segI < nbc; segI++) {
          const c0 = cEdges[segI];
          const c1 = cEdges[segI + 1];
          // 每个单元 j 的中心在 [c0, c1) 内
          let acc = 0;
          for (let r = this.rEdges[rb]; r < this.rEdges[rb + 1]; r++) {
            for (let j = 0; j < J; j++) {
              const center = 0.5 * (B[p][j] + B[p][j + 1]);
              if (center >= c0 && center < c1) acc += cellEnergy[r * J + j];
            }
          }
          out[p * this.nbr * nbc + rb * nbc + segI] = acc;
        }
      }
    }
    return out;
  }

  private interpS(r: number, pos: number, cc: number): number {
    const W1 = this.W + 1;
    const i0 = Math.max(0, Math.min(this.W - 1, Math.floor(pos)));
    const f = pos - i0;
    const v0 = this.S[(r * W1 + i0) * this.C + cc];
    const v1 = this.S[(r * W1 + i0 + 1) * this.C + cc];
    return v0 + (v1 - v0) * f;
  }

  /** (e_best, e_anti) at step s */
  evalS(s: number, dense = false, nbc = 1): [number, number] {
    const n = this.nPhase(s, dense);
    const phases: number[] = [];
    for (let i = 0; i < n; i++) phases.push((i * s) / n);
    const qT = this.seg.get(nbc)!.qT;
    const ens = this.energyTilesMulti(s, phases, nbc);
    // per-tile argmax phase → best / anti
    let errBest = 0;
    let errRef = 0;
    for (let rb = 0; rb < this.nbr; rb++) {
      for (let segI = 0; segI < nbc; segI++) {
        let best = 0;
        let bestV = -Infinity;
        for (let p = 0; p < n; p++) {
          const v = ens[p * this.nbr * nbc + rb * nbc + segI];
          if (v > bestV) {
            bestV = v;
            best = p;
          }
        }
        const refP = (best + n / 2) % n;
        const refV = ens[refP * this.nbr * nbc + rb * nbc + segI];
        errBest += Math.max(qT[rb] / nbc - bestV, 0);
        errRef += Math.max(qT[rb] / nbc - refV, 0);
      }
    }
    const tSum = Math.max(this.tSum, 1e-9);
    return [errBest / tSum, errRef / tSum];
  }
}

/** 几何 s 网格 */
export function sGrid(w: number): number[] {
  const smax = Math.min(S_MAX, w / 8);
  const n = Math.ceil(Math.log(smax / S_MIN) / Math.log(S_RATIO));
  const out: number[] = [];
  for (let i = 0; i <= n; i++) out.push(S_MIN * S_RATIO ** i);
  return out;
}

/** 粗扫描误差曲线 */
export function coarseCurves(ad: AxisData, sList: number[]): { eb: Float64Array; er: Float64Array } {
  const eb = new Float64Array(sList.length);
  const er = new Float64Array(sList.length);
  for (let i = 0; i < sList.length; i++) {
    const [b, r] = ad.evalS(sList[i]);
    eb[i] = b;
    er[i] = r;
  }
  return { eb, er };
}

/** 误对齐基线趋势（运行中值 → 插值函数） */
export function trendFn(sList: number[], eb: Float64Array): (s: number) => number {
  const ls = sList.map(Math.log);
  const trend = new Float64Array(sList.length);
  for (let i = 0; i < sList.length; i++) {
    const window: number[] = [];
    for (let j = 0; j < sList.length; j++) {
      if (Math.abs(ls[j] - ls[i]) <= 0.14) window.push(eb[j]);
    }
    window.sort((a, b) => a - b);
    trend[i] = Math.max(window[window.length >> 1], 1e-6);
  }
  return (s: number) => {
    // log 空间插值
    if (s <= sList[0]) return trend[0];
    if (s >= sList[sList.length - 1]) return trend[sList.length - 1];
    const l = Math.log(s);
    let lo = 0;
    let hi = sList.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (ls[mid] <= l) lo = mid;
      else hi = mid;
    }
    const f = (l - ls[lo]) / (ls[hi] - ls[lo] || 1e-12);
    return trend[lo] * (1 - f) + trend[hi] * f;
  };
}

/** 蒸馏性评分 */
export function score(eb: number, er: number, trendE: number): number {
  return Math.max(er - eb, 0) * Math.max(1 - eb / trendE, 0);
}
