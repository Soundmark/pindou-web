/**
 * channels 证据 helper（移植自 pixel-art-fixer python/pixelfixer/channels.py）
 *
 * 仅移植生产路径（fusion.build_evidence lean=True + ACTIVE_CHANNELS）用到的：
 *  axis_profiles(E1/E2)、_rayleigh_score、_grad_maps、_tile_peaks/_tiles_ray_z、
 *  _axis_spectrum/_spectral_background/_spectral_z、JPEG 陷波。
 * fit_grid / lattice_dp / 带状 warp 网格拟合不在此路径，未移植。
 */

import { rfft } from "./fft";
import { percentile, gaussianFilter1d, medianFilter1d, interp1d, findPeaks } from "./num";

/** 预乘 alpha 的浮点通道图（flat (H*W*C)，C=4） */
export function flattenChannels(rgba: Uint8ClampedArray, h: number, w: number): Float64Array {
  const n = h * w;
  const out = new Float64Array(n * 4);
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3] / 255;
    out[i * 4] = rgba[i * 4] * a;
    out[i * 4 + 1] = rgba[i * 4 + 1] * a;
    out[i * 4 + 2] = rgba[i * 4 + 2] * a;
    out[i * 4 + 3] = a;
  }
  return out;
}

export interface AxisProfiles {
  e1x: Float64Array; // (W+1) 边能量
  e1y: Float64Array; // (H+1)
  e2x: Float64Array; // (W) 曲率能量
  e2y: Float64Array; // (H)
}

/** E1(边)/E2(曲率) 轮廓 */
export function axisProfiles(rgba: Uint8ClampedArray, h: number, w: number): AxisProfiles {
  const img = flattenChannels(rgba, h, w);
  const e1x = new Float64Array(w + 1);
  const e1y = new Float64Array(h + 1);
  // dx: (H, W-1) 通道 L2 范数，逐列求和
  let maxX = 0;
  let maxY = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w - 1; x++) {
      let acc = 0;
      for (let c = 0; c < 4; c++) {
        const d = img[(y * w + x + 1) * 4 + c] - img[(y * w + x) * 4 + c];
        acc += d * d;
      }
      const v = Math.sqrt(acc);
      e1x[x + 1] += v;
      if (e1x[x + 1] > maxX) maxX = e1x[x + 1];
    }
  }
  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let c = 0; c < 4; c++) {
        const d = img[((y + 1) * w + x) * 4 + c] - img[(y * w + x) * 4 + c];
        acc += d * d;
      }
      const v = Math.sqrt(acc);
      e1y[y + 1] += v;
      if (e1y[y + 1] > maxY) maxY = e1y[y + 1];
    }
  }
  const top = Math.max(maxX, maxY, 1);
  e1x[0] = top;
  e1x[w] = top;
  e1y[0] = top;
  e1y[h] = top;
  // E2: 二阶差分
  const e2x = new Float64Array(w);
  const e2y = new Float64Array(h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w - 2; x++) {
      let acc = 0;
      for (let c = 0; c < 4; c++) {
        const d = img[(y * w + x + 2) * 4 + c] - 2 * img[(y * w + x + 1) * 4 + c] + img[(y * w + x) * 4 + c];
        acc += d * d;
      }
      e2x[x + 1] += Math.sqrt(acc);
    }
  }
  for (let y = 0; y < h - 2; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let c = 0; c < 4; c++) {
        const d = img[((y + 2) * w + x) * 4 + c] - 2 * img[((y + 1) * w + x) * 4 + c] + img[(y * w + x) * 4 + c];
        acc += d * d;
      }
      e2y[y + 1] += Math.sqrt(acc);
    }
  }
  return { e1x, e1y, e2x, e2y };
}

/** 归一化轮廓（p95 缩放，clip [0,1.5]） */
export function normalise(profile: Float64Array): Float64Array {
  const n = profile.length;
  let scale = 0;
  if (n > 2) {
    const interior = new Array(n - 2);
    for (let i = 1; i < n - 1; i++) interior[i - 1] = profile[i];
    scale = percentile(interior, 95);
  }
  if (scale <= 0) {
    for (let i = 0; i < n; i++) if (profile[i] > scale) scale = profile[i];
    if (scale <= 0) scale = 1;
  }
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.max(0, Math.min(1.5, profile[i] / (scale + 1e-9)));
  return out;
}

/** Rayleigh 相位相干评分 → (z, phase) */
export function rayleighScore(profile: Float64Array, step: number): [number, number] {
  const norm = normalise(profile);
  const n = norm.length - 1;
  if (step < 2 || step > n / 4) return [0, 0];
  const { peaks, peakHeights } = findPeaks(norm.subarray(1, -1), 0.15, Math.max(1, Math.floor(step * 0.4)));
  if (peaks.length < 5) return [0, 0];
  const p = peaks.map((v) => v + 1);
  const h = peakHeights;
  let sumH = 0;
  let sumH2 = 0;
  let re = 0;
  let im = 0;
  for (let i = 0; i < p.length; i++) {
    const ang = (2 * Math.PI * p[i]) / step;
    re += h[i] * Math.cos(ang);
    im += h[i] * Math.sin(ang);
    sumH += h[i];
    sumH2 += h[i] * h[i];
  }
  if (sumH <= 0) return [0, 0];
  const R = Math.sqrt(re * re + im * im) / sumH;
  const nEff = (sumH * sumH) / sumH2;
  const phase = ((Math.atan2(im, re) / (2 * Math.PI) * step) % step + step) % step;
  const slots = new Set<number>();
  let hits = 0;
  for (let i = 0; i < p.length; i++) {
    const s = Math.round((p[i] - phase) / step);
    if (Math.abs(p[i] - (phase + s * step)) < 0.35 * step) {
      slots.add(s);
      hits++;
    }
  }
  const nSlots = Math.max(1, Math.floor(n / step) - 1);
  const occupancy = Math.min(1, slots.size / nSlots);
  return [Math.sqrt(2 * nEff) * R * occupancy, phase];
}

export interface GradMaps {
  dqx: Float64Array; // (H, W-1)
  dqy: Float64Array; // (H-1, W)
  cox: Float64Array; // (H, W-2)
  coy: Float64Array; // (H-2, W)
}

/** 量化图一阶差 + 原图二阶差的梯度/曲率幅值图 */
export function gradMaps(rgba: Uint8ClampedArray, quantized: Uint8ClampedArray, h: number, w: number): GradMaps {
  const q = flattenChannels(quantized, h, w);
  const o = flattenChannels(rgba, h, w);
  const dqx = new Float64Array(h * (w - 1));
  const dqy = new Float64Array((h - 1) * w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w - 1; x++) {
      let acc = 0;
      for (let c = 0; c < 4; c++) {
        const d = q[(y * w + x + 1) * 4 + c] - q[(y * w + x) * 4 + c];
        acc += d * d;
      }
      dqx[y * (w - 1) + x] = Math.sqrt(acc);
    }
  }
  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let c = 0; c < 4; c++) {
        const d = q[((y + 1) * w + x) * 4 + c] - q[(y * w + x) * 4 + c];
        acc += d * d;
      }
      dqy[y * w + x] = Math.sqrt(acc);
    }
  }
  const cox = new Float64Array(h * Math.max(w - 2, 0));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w - 2; x++) {
      let acc = 0;
      for (let c = 0; c < 4; c++) {
        const d = o[(y * w + x + 2) * 4 + c] - 2 * o[(y * w + x + 1) * 4 + c] + o[(y * w + x) * 4 + c];
        acc += d * d;
      }
      cox[y * (w - 2) + x] = Math.sqrt(acc);
    }
  }
  const coy = new Float64Array(Math.max(h - 2, 0) * w);
  for (let y = 0; y < h - 2; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let c = 0; c < 4; c++) {
        const d = o[((y + 2) * w + x) * 4 + c] - 2 * o[((y + 1) * w + x) * 4 + c] + o[(y * w + x) * 4 + c];
        acc += d * d;
      }
      coy[y * w + x] = Math.sqrt(acc);
    }
  }
  return { dqx, dqy, cox, coy };
}

export interface Tile {
  p: number[];
  h: number[];
  ext: number;
}

/** 梯度图的 2D tile 峰列表（局部相位自由） */
export function tilePeaks(dmap: Float64Array, dmapH: number, dmapW: number, axis: 0 | 1, offset = 1, maxTiles = 360): Tile[] {
  // axis=0: 沿 x 分析；axis=1: 转置（分析 y）
  const H = axis === 0 ? dmapH : dmapW;
  const W = axis === 0 ? dmapW : dmapH;
  const at = (r: number, c: number): number => (axis === 0 ? dmap[r * W + c] : dmap[c * H + r]);
  const tw = Math.max(48, Math.min(192, W >> 6));
  const th = Math.max(48, Math.min(192, H >> 6));
  const tiles: Tile[] = [];
  for (let y0 = 0; y0 < Math.max(H - (th >> 1), 1); y0 += th) {
    for (let x0 = 0; x0 < Math.max(W - (tw >> 1), 1); x0 += tw) {
      // 块内行求和 → 1D profile
      const prof = new Float64Array(tw);
      const yEnd = Math.min(H, y0 + th);
      const xEnd = Math.min(W, x0 + tw);
      for (let y = y0; y < yEnd; y++) {
        for (let x = x0; x < xEnd; x++) prof[x - x0] += at(y, x);
      }
      const scale = percentile(Array.from(prof), 95);
      if (scale <= 0) continue;
      const norm = prof.map((v) => Math.max(0, Math.min(1.5, v / scale)));
      const { peaks, peakHeights } = findPeaks(norm, 0.2, 2);
      if (peaks.length < 4) continue;
      tiles.push({ p: peaks.map((v) => v + x0 + offset), h: peakHeights, ext: xEnd - x0 });
    }
  }
  if (tiles.length > maxTiles) {
    const out: Tile[] = [];
    for (let i = 0; i < maxTiles; i++) out.push(tiles[Math.floor((i * tiles.length) / maxTiles)]);
    return out;
  }
  return tiles;
}

/** 跨 tile 的 Rayleigh 相干 Stouffer 组合 */
export function tilesRayZ(tiles: Tile[], step: number): number {
  if (tiles.length === 0 || step < 2) return 0;
  const zs: number[] = [];
  for (const t of tiles) {
    if (step > t.ext / 3 || t.p.length < 4) continue;
    let sumH = 0;
    let sumH2 = 0;
    let re = 0;
    let im = 0;
    for (let i = 0; i < t.p.length; i++) {
      const ang = (2 * Math.PI * t.p[i]) / step;
      re += t.h[i] * Math.cos(ang);
      im += t.h[i] * Math.sin(ang);
      sumH += t.h[i];
      sumH2 += t.h[i] * t.h[i];
    }
    if (sumH <= 0) continue;
    const R = Math.sqrt(re * re + im * im) / sumH;
    const nEff = (sumH * sumH) / sumH2;
    const phase = ((Math.atan2(im, re) / (2 * Math.PI) * step) % step + step) % step;
    const slots = new Set<number>();
    for (let i = 0; i < t.p.length; i++) {
      const s = Math.round((t.p[i] - phase) / step);
      if (Math.abs(t.p[i] - (phase + s * step)) < 0.35 * step) slots.add(s);
    }
    const nSlots = Math.max(1, Math.floor(t.ext / step));
    const occ = Math.min(1, slots.size / nSlots);
    zs.push(Math.sqrt(2 * nEff) * R * occ - 1);
  }
  if (zs.length < 2) return 0;
  return zs.reduce((a, b) => a + b, 0) / Math.sqrt(zs.length);
}

/** Welch 平均功率谱 → (freqs, power) */
export function axisSpectrum(dmaps: Float64Array[], dmapH: number, dmapW: number, axis: 0 | 1, rowGroup = 4, maxWin = 1024): { freqs: Float64Array; power: Float64Array } {
  // 窗口圆整到 2 的幂（fft 实现要求 pow2，消除补零对频谱旁瓣的扰动）
  const winRaw = Math.min(dmapW, maxWin);
  const win = 1 << Math.floor(Math.log2(winRaw));
  const nfft = win;
  const freqs = new Float64Array(nfft / 2 + 1);
  for (let k = 0; k < freqs.length; k++) freqs[k] = k / nfft;
  let specs: Float64Array | null = null;
  let count = 0;
  if (winRaw < 32) {
    return { freqs: new Float64Array([0]), power: new Float64Array([0]) };
  }
  const window = new Float64Array(win);
  for (let i = 0; i < win; i++) window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (win - 1)));
  const hop = Math.max(win >> 1, 1);
  for (const dmap of dmaps) {
    const H = axis === 0 ? dmapH : dmapW;
    const W = axis === 0 ? dmapW : dmapH;
    const at = (r: number, c: number): number => (axis === 0 ? dmap[r * W + c] : dmap[c * H + r]);
    for (let y0 = 0; y0 <= H - rowGroup; y0 += rowGroup) {
      const prof = new Float64Array(W);
      for (let r = y0; r < y0 + rowGroup; r++) {
        for (let c = 0; c < W; c++) prof[c] += at(r, c);
      }
      let mean = 0;
      for (let c = 0; c < W; c++) mean += prof[c];
      mean /= W;
      for (let c = 0; c < W; c++) prof[c] -= mean;
      for (let x0 = 0; x0 <= W - win; x0 += hop) {
        const seg = new Float64Array(win);
        for (let i = 0; i < win; i++) seg[i] = prof[x0 + i] * window[i];
        const spec = rfft(seg);
        if (specs === null) specs = new Float64Array(spec.len);
        for (let k = 0; k < spec.len; k++) specs[k] += spec.re[k] ** 2 + spec.im[k] ** 2;
        count++;
      }
    }
  }
  if (specs === null || count === 0) {
    return { freqs: new Float64Array([0]), power: new Float64Array([0]) };
  }
  for (let k = 0; k < specs.length; k++) specs[k] /= count;
  return { freqs, power: specs };
}

/** 频谱背景（中值滤波） */
export function spectralBackground(power: Float64Array): Float64Array {
  let k = Math.max(5, Math.floor(power.length / 24));
  if (k % 2 === 0) k++;
  return medianFilter1d(power, k, "nearest");
}

/** 频谱 prominence z（对数尺度） */
export function spectralZ(freqs: Float64Array, power: Float64Array, bg: Float64Array, step: number): number {
  if (step < 2 || freqs.length < 8) return 0;
  const f = 1 / step;
  if (f <= freqs[1] || f >= freqs[freqs.length - 1]) return 0;
  let idx = 0;
  while (idx < freqs.length && freqs[idx] < f) idx++;
  idx = Math.max(1, Math.min(power.length - 1, idx));
  const lo = Math.max(1, idx - 1);
  const hi = Math.min(power.length - 1, idx + 1);
  let p = power[lo];
  for (let i = lo; i <= hi; i++) if (power[i] > p) p = power[i];
  const b = bg[idx] + 1e-12;
  const ratio = Math.max(p / b, 1e-6);
  return 6 * Math.log10(ratio);
}

/** JPEG 8px 块晶格的差分 z */
export function jpegLatticeStrength(profile: Float64Array): number {
  const norm = gaussianFilter1d(normalise(profile), 0.6);
  const n = norm.length - 1;
  const on: number[] = [];
  const off: number[] = [];
  for (let i = 8; i < n - 7; i += 8) on.push(i);
  for (let i = 4; i < n - 3; i += 8) off.push(i);
  if (on.length < 4 || off.length < 4) return 0;
  let mean = 0;
  for (let i = 1; i < n - 1; i++) mean += norm[i];
  mean /= Math.max(n - 2, 1);
  let dev = 0;
  for (let i = 1; i < n - 1; i++) dev += (norm[i] - mean) ** 2;
  dev = Math.sqrt(dev / Math.max(n - 2, 1)) + 1e-9;
  const zOn = (on.reduce((a, i) => a + norm[i], 0) / on.length - mean) / (dev / Math.sqrt(on.length));
  const zOff = (off.reduce((a, i) => a + norm[i], 0) / off.length - mean) / (dev / Math.sqrt(off.length));
  return zOn - Math.max(zOff, 0);
}

/** 移除 8px 块晶格（对 8 的倍数附近插值） */
export function notchJpeg(profile: Float64Array, width = 1): Float64Array {
  const n = profile.length - 1;
  const mask = new Array(n + 1).fill(false);
  for (let i = 0; i <= n; i++) {
    const m = Math.min(i % 8, 8 - (i % 8));
    if (m <= width) mask[i] = true;
  }
  mask[0] = false;
  mask[n] = false;
  let anyTrue = false;
  let allTrue = true;
  for (let i = 0; i <= n; i++) {
    if (mask[i]) anyTrue = true;
    else allTrue = false;
  }
  if (!anyTrue || allTrue) return profile;
  const out = new Float64Array(profile);
  const good: number[] = [];
  for (let i = 0; i <= n; i++) if (!mask[i]) good.push(i);
  for (let i = 0; i <= n; i++) {
    if (!mask[i]) continue;
    out[i] = interp1d(good, Array.from(profile), i);
  }
  return out;
}

/** 是否落在 JPEG 晶格族上 */
export function isJpegSuspect(step: number): boolean {
  for (const b of [8, 4, 8 / 3, 16, 24]) {
    if (Math.abs(step - b) < 0.09) return true;
  }
  return false;
}
