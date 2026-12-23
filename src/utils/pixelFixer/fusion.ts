/**
 * fusion 证据构建（移植自 pixel-art-fixer python/pixelfixer/fusion.py）
 *
 * 生产路径 lean=True，ACTIVE_CHANNELS = {ray_e1, tile_e1, tile_e2, spec_e1}。
 * 这里提供 buildEvidence / ladder / channelMatrix / fusedCurve。
 */

import { kmeansQuantize } from "./kmeans";
import { medianBlur3x3 } from "./num";
import {
  axisProfiles,
  rayleighScore,
  gradMaps,
  tilePeaks,
  tilesRayZ,
  axisSpectrum,
  spectralBackground,
  spectralZ,
  jpegLatticeStrength,
  notchJpeg,
  type Tile,
  type AxisProfiles,
} from "./channels";

export const CHANNELS = [
  "comb_e1", "comb_e2", "ray_e1", "ray_e2", "band_e1", "band_e2",
  "tile_e1", "tile_e2", "spec_e1", "spec_e2", "vc",
] as const;

export const ACTIVE_CHANNELS: string[] = ["ray_e1", "tile_e1", "tile_e2", "spec_e1"];

const WEIGHTS: Record<string, number> = {
  ray_e1: 1, tile_e1: 1, tile_e2: 1, spec_e1: 1,
};

/** 步长阶梯（几何） */
export function ladder(lo = 2.0, hi = 64.0, ratio = 1.03): number[] {
  const steps: number[] = [];
  let s = lo;
  while (s <= hi + 1e-9) {
    steps.push(Math.round(s * 10000) / 10000);
    s *= ratio;
  }
  return steps;
}

export interface AxisEvidence {
  e1: Float64Array;
  e2: Float64Array;
  tiles1: Tile[];
  tiles2: Tile[];
  spec1: { freqs: Float64Array; power: Float64Array; bg: Float64Array };
  spec2: { freqs: Float64Array; power: Float64Array; bg: Float64Array };
  extent: number;
}

export interface Evidence {
  w: number;
  h: number;
  jpegZ: number;
  x: AxisEvidence;
  y: AxisEvidence;
}

/** 构建证据（lean=True：只算活跃通道需要的输入） */
export function buildEvidence(rgba: Uint8ClampedArray, h: number, w: number, lean = true): Evidence {
  // 中值去噪后 k-means 量化（16 色），量化图用于 E1/梯度
  const base = medianBlur3x3(rgba, h, w, 4);
  const baseU8 = new Uint8ClampedArray(base);
  const km = kmeansQuantize(baseU8, w, h, 16);
  const quantized = new Uint8ClampedArray(h * w * 4);
  for (let i = 0; i < h * w; i++) {
    const c = km.labels[i];
    quantized[i * 4] = km.centers[c * 3];
    quantized[i * 4 + 1] = km.centers[c * 3 + 1];
    quantized[i * 4 + 2] = km.centers[c * 3 + 2];
    quantized[i * 4 + 3] = rgba[i * 4 + 3];
  }

  const profQ: AxisProfiles = axisProfiles(quantized, h, w);
  const profO: AxisProfiles = axisProfiles(rgba, h, w);
  const prof = {
    e1x: profQ.e1x, e1y: profQ.e1y,
    e2x: profO.e2x, e2y: profO.e2y,
  };

  const jpegZ = Math.max(jpegLatticeStrength(prof.e1x), jpegLatticeStrength(prof.e1y));
  const profMap: Record<string, Float64Array> = prof;
  if (jpegZ > 5) {
    for (const k of Object.keys(profMap)) profMap[k] = notchJpeg(profMap[k]);
  }

  const gm = gradMaps(rgba, quantized, h, w);

  const spec = (dmap: Float64Array, dmapH: number, dmapW: number, axis: 0 | 1) => {
    const { freqs, power } = axisSpectrum([dmap], dmapH, dmapW, axis);
    return { freqs, power, bg: spectralBackground(power) };
  };

  const mkAxis = (e1: Float64Array, e2: Float64Array, tiles1: Tile[], tiles2: Tile[], s1: ReturnType<typeof spec>, s2: ReturnType<typeof spec>, extent: number): AxisEvidence => ({
    e1, e2, tiles1, tiles2, spec1: s1, spec2: s2, extent,
  });

  return {
    w, h, jpegZ,
    x: mkAxis(prof.e1x, prof.e2x,
      tilePeaks(gm.dqx, h, w - 1, 0),
      tilePeaks(gm.cox, h, Math.max(w - 2, 0), 0),
      spec(gm.dqx, h, w - 1, 0), spec(gm.cox, h, Math.max(w - 2, 0), 0), w),
    y: mkAxis(prof.e1y, prof.e2y,
      tilePeaks(gm.dqy, h - 1, w, 1),
      tilePeaks(gm.coy, Math.max(h - 2, 0), w, 1),
      spec(gm.dqy, h - 1, w, 1), spec(gm.coy, Math.max(h - 2, 0), w, 1), h),
  };
}

/** 单步长活跃通道评分 */
export function channelScores(ev: Evidence, axis: "x" | "y", step: number, only: string[] = ACTIVE_CHANNELS): Record<string, number> {
  const ax = axis === "x" ? ev.x : ev.y;
  const fns: Record<string, () => number> = {
    ray_e1: () => rayleighScore(ax.e1, step)[0],
    tile_e1: () => tilesRayZ(ax.tiles1, step),
    tile_e2: () => tilesRayZ(ax.tiles2, step),
    spec_e1: () => spectralZ(ax.spec1.freqs, ax.spec1.power, ax.spec1.bg, step),
  };
  const out: Record<string, number> = {};
  for (const c of only) {
    out[c] = fns[c] ? fns[c]() : 0;
  }
  return out;
}

/** (n_steps, n_channels) 通道矩阵（只算 active） */
export function channelMatrix(ev: Evidence, axis: "x" | "y", steps: number[], only: string[] = ACTIVE_CHANNELS): Float64Array {
  const nSteps = steps.length;
  const nChan = CHANNELS.length;
  const mat = new Float64Array(nSteps * nChan);
  for (let s = 0; s < nSteps; s++) {
    const sc = channelScores(ev, axis, steps[s], only);
    for (let c = 0; c < nChan; c++) {
      mat[s * nChan + c] = sc[CHANNELS[c]] ?? 0;
    }
  }
  return mat;
}

/** 融合曲线：活跃通道等权、逐通道 max 归一后的和 */
export function fusedCurve(mat: Float64Array, nSteps: number): Float64Array {
  const nChan = CHANNELS.length;
  const fused = new Float64Array(nSteps);
  for (let c = 0; c < nChan; c++) {
    if (!WEIGHTS[CHANNELS[c]]) continue;
    let m = 0;
    for (let s = 0; s < nSteps; s++) {
      const v = Math.max(0, mat[s * nChan + c]);
      if (v > m) m = v;
    }
    if (m <= 1e-9) continue;
    for (let s = 0; s < nSteps; s++) {
      const v = Math.max(0, mat[s * nChan + c]);
      fused[s] += WEIGHTS[CHANNELS[c]] * (v / m);
    }
  }
  return fused;
}
