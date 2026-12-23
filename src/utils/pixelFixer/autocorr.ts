/**
 * autocorr 检测器（移植自 pixel-art-fixer python/pixelfixer/autocorr.py）
 *
 * 带状自相关 + 倒谱：把边缘/曲率特征图按行带投影，做无偏 ACF（FFT），
 * 用 comb-minus-anticomb 评分在细步长网格上定位周期，再亚谐波抑制、
 * 峰列 LS 细化，最后分窗局部步长积分恢复格子数。
 */

import { rfft, irfft } from "./fft";
import { interp1d, median, argmax, parabolicPeak, medianBlur3x3 } from "./num";

const MIN_STEP = 2.0;
const MAX_STEP = 24.0;
const STEP_GRID = 0.02;
const BAND = 24;

/** 灰度 + alpha 折叠 */
function toGray(rgba: Uint8ClampedArray, h: number, w: number): Float64Array {
  const g = new Float64Array(h * w);
  for (let i = 0; i < h * w; i++) {
    const r = rgba[i * 4];
    const gg = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3] / 255;
    const lum = 0.299 * r + 0.587 * gg + 0.114 * b;
    g[i] = lum * a + 127.5 * (1 - a);
  }
  return g;
}

/** 沿轴一阶差分绝对值，末尾补 0 */
function d1Along(g: Float64Array, h: number, w: number, axis: 0 | 1): Float64Array {
  const out = new Float64Array(h * w);
  if (axis === 1) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w - 1; x++) out[y * w + x] = Math.abs(g[y * w + x + 1] - g[y * w + x]);
    }
  } else {
    for (let y = 0; y < h - 1; y++) {
      for (let x = 0; x < w; x++) out[y * w + x] = Math.abs(g[(y + 1) * w + x] - g[y * w + x]);
    }
  }
  return out;
}

/** 沿轴二阶差分绝对值，两端补 0 */
function d2Along(g: Float64Array, h: number, w: number, axis: 0 | 1): Float64Array {
  const out = new Float64Array(h * w);
  if (axis === 1) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w - 2; x++) {
        out[y * w + x + 1] = Math.abs(g[y * w + x + 2] - 2 * g[y * w + x + 1] + g[y * w + x]);
      }
    }
  } else {
    for (let y = 0; y < h - 2; y++) {
      for (let x = 0; x < w; x++) {
        out[(y + 1) * w + x] = Math.abs(g[(y + 2) * w + x] - 2 * g[(y + 1) * w + x] + g[y * w + x]);
      }
    }
  }
  return out;
}

/** 中值模糊后按 12 量化 */
function medianQuant(g: Float64Array, h: number, w: number): Float64Array {
  const blurred = medianBlur3x3(g, h, w, 1);
  const out = new Float64Array(h * w);
  for (let i = 0; i < h * w; i++) out[i] = Math.round(blurred[i] / 12) * 12;
  return out;
}

/** 特征图按 band 行分组求和 → (nb, extent) 平坦 */
function bandProfiles(feat: Float64Array, featH: number, featW: number, axis: 0 | 1, band: number): { nb: number; extent: number; data: Float64Array } {
  const rows = axis === 1 ? featH : featW; // 投影后行数
  const extent = axis === 1 ? featW : featH;
  const nb = Math.max(1, Math.floor(rows / band));
  const used = nb * band;
  const out = new Float64Array(nb * extent);
  for (let b = 0; b < nb; b++) {
    for (let k = 0; k < band; k++) {
      const srcRow = b * band + k;
      for (let e = 0; e < extent; e++) {
        const val = axis === 1 ? feat[srcRow * featW + e] : feat[e * featW + srcRow];
        out[b * extent + e] += val;
      }
    }
  }
  return { nb, extent, data: out };
}

/** 无偏带状 ACF：ac[0]=1 */
function bandAcf(prof: Float64Array, nb: number, extent: number): Float64Array {
  const n = extent;
  const nfft = 1 << Math.ceil(Math.log2(2 * n));
  const ac = new Float64Array(n);
  for (let b = 0; b < nb; b++) {
    // 去均值
    let mean = 0;
    for (let i = 0; i < n; i++) mean += prof[b * n + i];
    mean /= n;
    const x = new Float64Array(n);
    for (let i = 0; i < n; i++) x[i] = prof[b * n + i] - mean;
    // rfft → 功率谱 → 按带功率归一
    const spec = rfft(padPow2(x, nfft));
    let psum = 0;
    const power = new Float64Array(spec.len);
    for (let k = 0; k < spec.len; k++) {
      const p = spec.re[k] ** 2 + spec.im[k] ** 2;
      power[k] = p;
      psum += p;
    }
    if (psum < 1e-12) continue;
    for (let k = 0; k < spec.len; k++) power[k] /= psum;
    const acBand = irfft(power, nfft);
    for (let i = 0; i < n; i++) ac[i] += acBand[i];
  }
  // 无偏：ac *= n/(n-lag)
  for (let lag = 0; lag < n; lag++) {
    ac[lag] *= n / Math.max(n - lag, 1);
  }
  if (ac[0] > 1e-12) for (let i = 0; i < n; i++) ac[i] /= ac[0];
  return ac;
}

function padPow2(x: Float64Array, nfft: number): Float64Array {
  const out = new Float64Array(nfft);
  out.set(x);
  return out;
}

/** 倒谱：均值 log 功率谱的 irfft，median/std 归一 */
function bandCepstrum(prof: Float64Array, nb: number, extent: number): Float64Array {
  const n = extent;
  const nfft = 1 << Math.ceil(Math.log2(2 * n));
  const logp = new Float64Array(nfft / 2 + 1);
  const count = new Int32Array(nfft / 2 + 1);
  for (let b = 0; b < nb; b++) {
    let mean = 0;
    for (let i = 0; i < n; i++) mean += prof[b * n + i];
    mean /= n;
    const x = new Float64Array(n);
    for (let i = 0; i < n; i++) x[i] = prof[b * n + i] - mean;
    const spec = rfft(padPow2(x, nfft));
    for (let k = 0; k < spec.len; k++) {
      logp[k] += Math.log(spec.re[k] ** 2 + spec.im[k] ** 2 + 1e-6);
      count[k]++;
    }
  }
  for (let k = 0; k < logp.length; k++) {
    if (count[k] > 0) logp[k] /= count[k];
    else logp[k] = Math.log(1e-6);
  }
  const lm = logp.reduce((a, b) => a + b, 0) / logp.length;
  for (let k = 0; k < logp.length; k++) logp[k] -= lm;
  const c = irfft(logp, nfft).subarray(0, Math.floor(n / 2));
  const med = median(c);
  const dev = Math.sqrt(c.reduce((a, v) => a + (v - med) ** 2, 0) / Math.max(c.length, 1)) + 1e-12;
  for (let i = 0; i < c.length; i++) c[i] = (c[i] - med) / dev;
  return c;
}

/** ACF 插值 */
function interpAc(ac: Float64Array, pos: number): number {
  return interp1d(arange(ac.length), ac, pos);
}

function arange(n: number): Float64Array {
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = i;
  return out;
}

/** 单步长 comb-minus-anticomb */
function combScore(ac: Float64Array, s: number, kMax = 24, k0 = 12): number {
  const n = ac.length;
  const K = Math.min(Math.floor((n - 2) / s), kMax);
  if (K < 2) return -1;
  let num = 0;
  let den = 0;
  for (let k = 1; k <= K; k++) {
    const pk = interpAc(ac, k * s);
    const tr = 0.5 * (interpAc(ac, (k - 0.5) * s) + interpAc(ac, (k + 0.5) * s));
    const w = Math.exp(-(k - 1) / k0);
    num += w * (pk - tr);
    den += w;
  }
  return num / den;
}

/** 批量 comb 评分 */
function combScoreVec(ac: Float64Array, steps: Float64Array, kMax = 24, k0 = 12): Float64Array {
  const n = ac.length;
  const out = new Float64Array(steps.length);
  for (let si = 0; si < steps.length; si++) {
    const s = steps[si];
    const K = Math.min(Math.floor((n - 2) / s), kMax);
    if (K < 2) {
      out[si] = -1;
      continue;
    }
    let num = 0;
    let den = 0;
    for (let k = 1; k <= K; k++) {
      const pk = interpAc(ac, k * s);
      const tr = 0.5 * (interpAc(ac, (k - 0.5) * s) + interpAc(ac, (k + 0.5) * s));
      const w = Math.exp(-(k - 1) / k0);
      num += w * (pk - tr);
      den += w;
    }
    out[si] = num / den;
  }
  return out;
}

/** 仅 comb 求和（无 anticomb） */
function plainComb(ac: Float64Array, s: number, kMax = 16, k0 = 8): number {
  const n = ac.length;
  const K = Math.min(Math.floor((n - 2) / s), kMax);
  if (K < 1) return 0;
  let num = 0;
  let den = 0;
  for (let k = 1; k <= K; k++) {
    const w = Math.exp(-(k - 1) / k0);
    num += w * interpAc(ac, k * s);
    den += w;
  }
  return num / den;
}

/** ACF 峰列对 s0 的拟合质量（真基频 vs 有理别名） */
export function trainQuality(ac: Float64Array, s0: number, kMax = 20): number {
  const n = ac.length;
  const K = Math.min(Math.floor((n - 3) / s0), kMax);
  if (K < 2) return 0;
  const res: number[] = [];
  let mass = 0;
  let tot = 0;
  for (let k = 1; k <= K; k++) {
    const c0 = k * s0;
    const r = Math.max(2, Math.round(0.35 * s0));
    const lo = Math.max(1, Math.round(c0 - r));
    const hi = Math.min(n - 2, Math.ceil(c0 + r));
    if (hi <= lo) continue;
    tot++;
    let bi = lo;
    for (let i = lo; i <= hi; i++) if (ac[i] > ac[bi]) bi = i;
    if (bi <= lo || bi >= hi || ac[bi] <= 0) continue;
    const denom = ac[bi - 1] - 2 * ac[bi] + ac[bi + 1];
    const d = denom !== 0 ? (ac[bi - 1] - ac[bi + 1]) / (2 * denom) : 0;
    const p = bi + Math.max(-1, Math.min(1, d));
    res.push((p - c0) / s0);
    mass += ac[bi];
  }
  if (res.length === 0 || tot === 0) return 0;
  const rms = Math.sqrt(res.reduce((a, v) => a + v * v, 0) / res.length);
  return (mass / tot) * Math.exp(-4 * rms);
}

/** ACF 峰列 LS 细化步长 */
export function refineStepAcf(ac: Float64Array, s0: number, kMax = 24): number {
  const n = ac.length;
  const K = Math.min(Math.floor((n - 3) / s0), kMax);
  if (K < 2) return s0;
  const pos: number[] = [];
  const ks: number[] = [];
  const wts: number[] = [];
  for (let k = 1; k <= K; k++) {
    const c0 = k * s0;
    const r = Math.max(2, Math.round(0.3 * s0));
    const lo = Math.max(1, Math.round(c0 - r));
    const hi = Math.min(n - 2, Math.ceil(c0 + r));
    if (hi <= lo) continue;
    let bi = lo;
    for (let i = lo; i <= hi; i++) if (ac[i] > ac[bi]) bi = i;
    if (bi <= lo || bi >= hi) continue;
    const denom = ac[bi - 1] - 2 * ac[bi] + ac[bi + 1];
    const d = denom !== 0 ? (ac[bi - 1] - ac[bi + 1]) / (2 * denom) : 0;
    const p = bi + Math.max(-1, Math.min(1, d));
    pos.push(p);
    ks.push(k);
    wts.push(Math.max(ac[bi], 1e-6));
  }
  if (pos.length < 2) return s0;
  let s = s0;
  for (let it = 0; it < 3; it++) {
    const keep: number[] = [];
    for (let i = 0; i < pos.length; i++) {
      if (Math.abs(pos[i] - ks[i] * s) <= Math.max(0.3 * s0, 1.5)) keep.push(i);
    }
    if (keep.length < 2) break;
    let num = 0;
    let den = 0;
    for (const i of keep) {
      num += wts[i] * pos[i] * ks[i];
      den += wts[i] * ks[i] ** 2;
    }
    if (den <= 0) break;
    s = num / den;
  }
  if (!(0.8 * s0 <= s && s <= 1.25 * s0)) return s0;
  return s;
}

function cepsScore(c: Float64Array, s: number): number {
  const n = c.length;
  const K = Math.min(Math.floor((n - 2) / s), 6);
  if (K < 1) return 0;
  let num = 0;
  let den = 0;
  for (let k = 1; k <= K; k++) {
    const w = Math.exp(-(k - 1) / 3);
    num += w * interpAc(c, k * s);
    den += w;
  }
  return num / den;
}

/** 每轴估计：返回 (best, candidates, ac_sum) */
function axisEstimate(
  maps: { feat: Float64Array; fh: number; fw: number; wgt: number }[],
  axis: 0 | 1,
  extent: number,
): { best: number; cands: [number, number][]; acSum: Float64Array } {
  const steps: number[] = [];
  for (let s = MIN_STEP; s < Math.min(MAX_STEP, extent / 4); s += STEP_GRID) steps.push(s);
  const raw = new Float64Array(steps.length);
  const acSum = new Float64Array(extent);

  for (const { feat, fh, fw, wgt } of maps) {
    const nLines = axis === 1 ? fh : fw;
    const bandConfigs: [number, number][] = [
      [12, 0.5],
      [BAND, 1.0],
      [nLines, 1.0],
    ];
    for (const [band, bw] of bandConfigs) {
      const { nb, extent: ext, data } = bandProfiles(feat, fh, fw, axis, band);
      const ac = bandAcf(data, nb, ext);
      for (let i = 0; i < Math.min(extent, ext); i++) acSum[i] += wgt * bw * ac[i];
      const cs = combScoreVec(ac, Float64Array.from(steps));
      for (let i = 0; i < steps.length; i++) raw[i] += wgt * bw * cs[i];
    }
  }

  // 倒谱投票（主特征图）
  const primary = maps[0];
  const { nb: cnb, extent: cext, data: cdata } = bandProfiles(primary.feat, primary.fh, primary.fw, axis, 1);
  const c = bandCepstrum(cdata, cnb, cext);
  const cz = steps.map((s) => cepsScore(c, s));
  const rawMax = Math.max(...raw, 1e-9);
  for (let i = 0; i < steps.length; i++) {
    const czv = Math.max(0, cz[i]);
    const rv = Math.max(0, raw[i]);
    raw[i] += 0.1 * (czv * rv) / rawMax;
  }

  // 亚谐波抑制：pen = max over s/2..s/5 的 raw 插值
  const pen = new Float64Array(steps.length);
  for (const m of [2, 3, 4, 5]) {
    for (let i = 0; i < steps.length; i++) {
      const sSub = steps[i] / m;
      if (sSub < steps[0]) continue;
      const val = Math.max(0, interp1d(steps, raw, sSub));
      pen[i] = Math.max(pen[i], val);
    }
  }
  const sel = new Float64Array(steps.length);
  for (let i = 0; i < steps.length; i++) sel[i] = raw[i] - 0.5 * pen[i];

  // 局部极大 → 按 sel 降序取前 8
  const loc: number[] = [];
  for (let i = 1; i < sel.length - 1; i++) {
    if (sel[i] > sel[i - 1] && sel[i] >= sel[i + 1]) loc.push(i);
  }
  loc.sort((a, b) => sel[b] - sel[a]);
  let cands: [number, number][] = loc.slice(0, 8).map((i) => {
    const s = parabolicPeak(steps, raw, i);
    return [s, sel[i]];
  });
  if (cands.length === 0) {
    const i = argmax(sel);
    cands = [[steps[i], sel[i]]];
  }

  // 近并列消歧（train_quality）
  if (cands.length >= 2 && cands[1][1] >= 0.85 * cands[0][1]) {
    const top = cands.filter((c) => c[1] >= 0.85 * cands[0][1]).slice(0, 3);
    const qs = top.map((c) => trainQuality(acSum, c[0]));
    let j = 0;
    let bestV = -Infinity;
    for (let i = 0; i < top.length; i++) {
      const v = top[i][1] * (0.1 + qs[i]);
      if (v > bestV) {
        bestV = v;
        j = i;
      }
    }
    if (j !== 0) cands = [top[j], ...cands.filter((c) => c !== top[j])];
  }
  // 精度：对每个候选做 ACF 峰列细化
  cands = cands.map(([s, z]) => [refineStepAcf(acSum, s), z]);
  return { best: cands[0][0], cands, acSum };
}

/** 分窗局部步长积分（漂移感知格子数），供 core.detect 复用 */
export function localCount(
  maps: { feat: Float64Array; fh: number; fw: number; wgt: number }[],
  axis: 0 | 1,
  extent: number,
  s0: number,
): number {
  const uniform = extent / s0;
  const nw = Math.max(1, Math.min(8, Math.round(extent / (14 * s0))));
  if (nw < 2 || uniform < 96) return uniform;
  let total = 0;
  const edges: number[] = [];
  for (let i = 0; i <= nw; i++) edges.push(Math.round((extent * i) / nw));
  for (let e = 0; e < nw; e++) {
    const a = edges[e];
    const b = edges[e + 1];
    const segExtent = b - a;
    const acLoc = new Float64Array(segExtent);
    for (const { feat, fh, fw, wgt } of maps) {
      // 切片
      const nLines = axis === 1 ? fh : fw;
      const sliceH = axis === 1 ? fh : segExtent;
      const sliceW = axis === 1 ? segExtent : fw;
      const slice = new Float64Array(sliceH * sliceW);
      if (axis === 1) {
        for (let y = 0; y < fh; y++) for (let x = a; x < b; x++) slice[y * segExtent + (x - a)] = feat[y * fw + x];
      } else {
        for (let y = a; y < b; y++) for (let x = 0; x < fw; x++) slice[(y - a) * fw + x] = feat[y * fw + x];
      }
      const bandConfigs: [number, number][] = [
        [BAND, 1.0],
        [nLines, 1.0],
      ];
      for (const [band, bw] of bandConfigs) {
        const { nb, extent: ext, data } = bandProfiles(slice, sliceH, sliceW, axis, band);
        const ac = bandAcf(data, nb, ext);
        for (let i = 0; i < segExtent; i++) acLoc[i] += wgt * bw * ac[i];
      }
    }
    // 局部重扫
    const scan: number[] = [];
    for (let s = 0.85 * s0; s < 1.18 * s0; s += 0.01 * s0) scan.push(s);
    const sc = scan.map((s) => combScore(acLoc, s, 12, 8));
    const sGlob = combScore(acLoc, s0, 12, 8);
    let sI: number;
    const scMax = Math.max(...sc);
    if (scMax > Math.max(1.6 * Math.max(sGlob, 0), 0.02)) {
      sI = refineStepAcf(acLoc, scan[argmax(Float64Array.from(sc))], 12);
    } else {
      sI = refineStepAcf(acLoc, s0, 10);
    }
    sI = Math.max(0.82 * s0, Math.min(1.2 * s0, sI));
    total += (b - a) / sI;
  }
  return Math.abs(total - uniform) >= 2.5 ? total : uniform;
}

export interface AutocorrResult {
  step_x: number;
  step_y: number;
  cols: number;
  rows: number;
  phase_x: number;
  phase_y: number;
  candidates: [number, number][];
  /** 供 core.detect 仲裁复用的内部状态 */
  mapsX: { feat: Float64Array; fh: number; fw: number; wgt: number }[];
  mapsY: { feat: Float64Array; fh: number; fw: number; wgt: number }[];
  estX: { best: number; cands: [number, number][]; acSum: Float64Array };
  estY: { best: number; cands: [number, number][]; acSum: Float64Array };
}

/** autocorr 检测入口 */
export function detectAutocorr(rgba: Uint8ClampedArray, h: number, w: number): AutocorrResult {
  const g = toGray(rgba, h, w);
  const gq = medianQuant(g, h, w);
  const mapsX = [
    { feat: d2Along(g, h, w, 1), fh: h, fw: w, wgt: 1.0 },
    { feat: d1Along(gq, h, w, 1), fh: h, fw: w, wgt: 0.7 },
  ];
  const mapsY = [
    { feat: d2Along(g, h, w, 0), fh: h, fw: w, wgt: 1.0 },
    { feat: d1Along(gq, h, w, 0), fh: h, fw: w, wgt: 0.7 },
  ];
  const ex = axisEstimate(mapsX, 1, w);
  const ey = axisEstimate(mapsY, 0, h);
  let sx = ex.best;
  let sy = ey.best;
  const acX = ex.acSum;
  const acY = ey.acSum;
  const cx = ex.cands;
  const cy = ey.cands;

  // 跨轴谐波调和：小轴是 ~2x/3x 且小轴 ACF 有大步长质量 → 升到大步长
  const reconcile = (sSmall: number, sBig: number, acSmall: Float64Array): number => {
    for (const m of [2, 3]) {
      if (Math.abs(sBig / sSmall - m) <= 0.06 * m) {
        const pcBig = plainComb(acSmall, sBig);
        const pcSmall = plainComb(acSmall, sSmall);
        if (pcBig >= 0.55 * pcSmall && pcBig > 0) return refineStepAcf(acSmall, sBig);
      }
    }
    return sSmall;
  };
  if (sx < sy) sx = reconcile(sx, sy, acX);
  else if (sy < sx) sy = reconcile(sy, sx, acY);

  // 联合方形配对
  if (Math.abs(Math.log(sx / sy)) > 0.08) {
    const zx0 = Math.max(...cx.map((c) => c[1]));
    const zy0 = Math.max(...cy.map((c) => c[1]));
    let bestPair: [number, number] | null = null;
    let bestSum = 0;
    for (let i = 0; i < Math.min(6, cx.length); i++) {
      for (let j = 0; j < Math.min(6, cy.length); j++) {
        const [s1, z1] = cx[i];
        const [s2, z2] = cy[j];
        if (Math.abs(Math.log(s1 / s2)) <= 0.08 && z1 >= 0.6 * zx0 && z2 >= 0.6 * zy0) {
          if (z1 + z2 > bestSum) {
            bestSum = z1 + z2;
            bestPair = [s1, s2];
          }
        }
      }
    }
    if (bestPair && (Math.abs(Math.log(bestPair[0] / sx)) > 1e-6 || Math.abs(Math.log(bestPair[1] / sy)) > 1e-6)) {
      sx = refineStepAcf(acX, bestPair[0]);
      sy = refineStepAcf(acY, bestPair[1]);
    }
  }

  // 轻度分歧第二遍：把弱轴拉到与强轴兼容的自身候选
  if (0.05 < Math.abs(Math.log(sx / sy)) && Math.abs(Math.log(sx / sy)) <= 0.13) {
    const zx0 = Math.max(...cx.map((c) => c[1]));
    const zy0 = Math.max(...cy.map((c) => c[1]));
    const pull = (candsA: [number, number][], za0: number, sOther: number): [number, number] | null => {
      let best: [number, number] | null = null;
      for (let i = 0; i < Math.min(6, candsA.length); i++) {
        const [s, z] = candsA[i];
        if (Math.abs(Math.log(s / sOther)) <= 0.08 && z >= 0.3 * za0) {
          if (best === null || z > best[1]) best = [s, z];
        }
      }
      return best;
    };
    const moveY = pull(cy, zy0, sx);
    const moveX = pull(cx, zx0, sy);
    const scoreA = zx0 + (moveY ? moveY[1] : -1e9);
    const scoreB = zy0 + (moveX ? moveX[1] : -1e9);
    if (moveY && scoreA >= scoreB) {
      const sNew = refineStepAcf(acY, moveY[0]);
      sy = Math.abs(Math.log(sNew / moveY[0])) < 0.04 ? sNew : moveY[0];
    } else if (moveX) {
      const sNew = refineStepAcf(acX, moveX[0]);
      sx = Math.abs(Math.log(sNew / moveX[0])) < 0.04 ? sNew : moveX[0];
    }
  }

  // 漂移感知计数
  const nCols = localCount(mapsX, 1, w, sx);
  const nRows = localCount(mapsY, 0, h, sy);

  const cands = [...cx, ...cy].sort((a, b) => b[1] - a[1]).slice(0, 8);

  return {
    step_x: w / nCols,
    step_y: h / nRows,
    cols: Math.round(nCols),
    rows: Math.round(nRows),
    phase_x: 0,
    phase_y: 0,
    candidates: cands,
    mapsX,
    mapsY,
    estX: ex,
    estY: ey,
  };
}
