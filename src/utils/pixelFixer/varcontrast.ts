/**
 * CellVarContrast（移植自 pixel-art-fixer python/pixelfixer/varcontrast.py）
 *
 * "方形打包器"通道：候选格子尺寸 s 正确时，单元内部颜色均匀 → 最佳相位的
 * 单元内方差极小、最差相位极大。对比度 contrast(s) = (worst-best)/(best+ε)，
 * 在真实格子尺寸处出现峰（无需边缘特征，对糊掉的 AI 图也有效）。
 * core.detect 用它提供 vc_z 曲线参与仲裁打分。
 */

import { median, interp1d, argmax, medianFilter1d } from "./num";

export class CellVarContrast {
  H: number;
  W: number;
  /** 融合 SAT：flat ( (h+1)*(w+1)*5 )，前 4 通道为 S1（RGBA 预乘），第 5 为 S2 */
  SC: Float64Array;
  stride: number;
  totalVar: number;
  activeVar: number;
  px: number[];
  py: number[];
  tileId: Int32Array;
  nTiles: number;
  nActive: number;

  /** SC 访问器：scAt(y, x, c) */
  private scAt(y: number, x: number, c: number): number {
    return this.SC[(y * this.stride + x) * 5 + c];
  }

  constructor(rgba: Uint8ClampedArray, h: number, w: number, maxPoints = 2600, tilePx = 112) {
    this.H = h;
    this.W = w;
    const n = h * w;
    // 预乘 alpha 的 4 通道
    const img = new Float64Array(n * 4);
    for (let i = 0; i < n; i++) {
      const a = rgba[i * 4 + 3] / 255;
      img[i * 4] = rgba[i * 4] * a;
      img[i * 4 + 1] = rgba[i * 4 + 1] * a;
      img[i * 4 + 2] = rgba[i * 4 + 2] * a;
      img[i * 4 + 3] = a;
    }
    // 融合 SAT
    const stride = w + 1;
    this.stride = stride;
    const SC = new Float64Array((h + 1) * stride * 5);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const o = (y + 1) * stride + (x + 1);
        for (let c = 0; c < 4; c++) {
          SC[o * 5 + c] =
            img[i * 4 + c] +
            SC[((y + 1) * stride + x) * 5 + c] +
            SC[(y * stride + (x + 1)) * 5 + c] -
            SC[(y * stride + x) * 5 + c];
        }
        const sq = img[i * 4] ** 2 + img[i * 4 + 1] ** 2 + img[i * 4 + 2] ** 2 + img[i * 4 + 3] ** 2;
        SC[o * 5 + 4] = sq + SC[((y + 1) * stride + x) * 5 + 4] + SC[(y * stride + (x + 1)) * 5 + 4] - SC[(y * stride + x) * 5 + 4];
      }
    }
    this.SC = SC;

    // total variance = S2/n - Σ((S1/n)^2)
    const s2Tot = SC[(h * stride + w) * 5 + 4];
    let meanSq = 0;
    for (let c = 0; c < 4; c++) {
      const s1c = SC[(h * stride + w) * 5 + c];
      meanSq += (s1c / n) ** 2;
    }
    this.totalVar = Math.max(s2Tot / n - meanSq, 1e-9);

    // 活跃图：8×8 块方差
    const bs = 8;
    const by: number[] = [];
    for (let y = 0; y <= h - bs; y += bs) by.push(y);
    const bx: number[] = [];
    for (let x = 0; x <= w - bs; x += bs) bx.push(x);
    if (by.length === 0 || bx.length === 0) {
      by.length = 0;
      bx.length = 0;
      by.push(0);
      bx.push(0);
    }
    const thresh = Math.max(1e-6, 0.02 * this.totalVar);
    const bvar: number[] = [];
    const actYs: number[] = [];
    const actXs: number[] = [];
    for (let yy = 0; yy < by.length; yy++) {
      for (let xx = 0; xx < bx.length; xx++) {
        const s1 = new Array(4).fill(0);
        for (let c = 0; c < 4; c++) {
          s1[c] =
            SC[((by[yy] + bs) * stride + (bx[xx] + bs)) * 5 + c] -
            SC[((by[yy] + bs) * stride + bx[xx]) * 5 + c] -
            SC[(by[yy] * stride + (bx[xx] + bs)) * 5 + c] +
            SC[(by[yy] * stride + bx[xx]) * 5 + c];
        }
        const s2 =
          SC[((by[yy] + bs) * stride + (bx[xx] + bs)) * 5 + 4] -
          SC[((by[yy] + bs) * stride + bx[xx]) * 5 + 4] -
          SC[(by[yy] * stride + (bx[xx] + bs)) * 5 + 4] +
          SC[(by[yy] * stride + bx[xx]) * 5 + 4];
        const area = bs * bs;
        let v = s2 / area;
        for (let c = 0; c < 4; c++) v -= (s1[c] / area) ** 2;
        bvar.push(v);
        if (v > thresh) {
          actYs.push(by[yy] + bs / 2);
          actXs.push(bx[xx] + bs / 2);
        }
      }
    }
    let ysArr = actYs;
    let xsArr = actXs;
    if (ysArr.length < 8) {
      ysArr = [];
      xsArr = [];
      for (let yy = 0; yy < by.length; yy++)
        for (let xx = 0; xx < bx.length; xx++) {
          ysArr.push(by[yy] + bs / 2);
          xsArr.push(bx[xx] + bs / 2);
        }
    }
    // 超过 maxPoints 时均匀抽样
    if (ysArr.length > maxPoints) {
      const idx = new Set<number>();
      for (let i = 0; i < maxPoints; i++) idx.add(Math.floor((i * ysArr.length) / maxPoints));
      ysArr = [...idx].map((i) => ysArr[i]);
      xsArr = [...idx].map((i) => xsArr[i]);
    }
    this.px = xsArr;
    this.py = ysArr;
    this.nActive = xsArr.length;

    // tile 分组（局部相位自由）
    const tileRaw = new Array(xsArr.length);
    for (let i = 0; i < xsArr.length; i++) {
      tileRaw[i] = Math.floor(ysArr[i] / tilePx) * 64 + Math.floor(xsArr[i] / tilePx);
    }
    const unique = [...new Set(tileRaw)];
    const map = new Map(unique.map((v, i) => [v, i]));
    this.tileId = new Int32Array(xsArr.length);
    for (let i = 0; i < xsArr.length; i++) this.tileId[i] = map.get(tileRaw[i])!;
    this.nTiles = unique.length;

    const actVarVals = bvar.filter((v) => v > thresh);
    this.activeVar = actVarVals.length ? actVarVals.reduce((a, b) => a + b, 0) / actVarVals.length : this.totalVar;
  }

  /** 每个活跃点的单元内方差（角点取整到整数格，融合 SAT 单次 gather） */
  private cellsVariance(stepX: number, stepY: number, phaseX: number, phaseY: number): Float64Array {
    const n = this.nActive;
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const px = this.px[i];
      const py = this.py[i];
      const x0c = Math.max(0, Math.min(this.W - 1, Math.round(phaseX + Math.floor((px - phaseX) / stepX) * stepX)));
      const y0c = Math.max(0, Math.min(this.H - 1, Math.round(phaseY + Math.floor((py - phaseY) / stepY) * stepY)));
      const x1c = Math.max(x0c + 1, Math.min(this.W, Math.round(x0c + stepX)));
      const y1c = Math.max(y0c + 1, Math.min(this.H, Math.round(y0c + stepY)));
      const area = (x1c - x0c) * (y1c - y0c);
      if (area <= 0) {
        out[i] = 0;
        continue;
      }
      const s2 =
        this.scAt(y1c, x1c, 4) - this.scAt(y1c, x0c, 4) - this.scAt(y0c, x1c, 4) + this.scAt(y0c, x0c, 4);
      let mSq = 0;
      for (let c = 0; c < 4; c++) {
        const s1 = this.scAt(y1c, x1c, c) - this.scAt(y1c, x0c, c) - this.scAt(y0c, x1c, c) + this.scAt(y0c, x0c, c);
        mSq += (s1 / area) ** 2;
      }
      out[i] = Math.max(s2 / area - mSq, 0);
    }
    return out;
  }

  /** 全局相位版对比度（候选扫描用），返回 (contrast, phase_x, phase_y) */
  contrast(stepX: number, stepY: number | null = null, nPhases = 3): [number, number, number] {
    if (stepY === null) stepY = stepX;
    if (
      stepX < 1.5 || stepY < 1.5 ||
      stepX > this.W / 3 || stepY > this.H / 3 ||
      this.totalVar <= 1e-9 || this.nActive === 0
    ) {
      return [0, 0, 0];
    }
    let best = Infinity;
    let worst = -Infinity;
    let bx = 0;
    let by = 0;
    for (let i = 0; i < nPhases; i++) {
      const py = (i * stepY) / nPhases;
      for (let j = 0; j < nPhases; j++) {
        const px = (j * stepX) / nPhases;
        const v = this.meanCellVariance(stepX, stepY, px, py);
        if (v < best) {
          best = v;
          bx = px;
          by = py;
        }
        if (v > worst) worst = v;
      }
    }
    const q = (worst - best) / (best + 0.05 * this.activeVar);
    return [q, bx, by];
  }

  private meanCellVariance(stepX: number, stepY: number, px: number, py: number): number {
    const v = this.cellsVariance(stepX, stepY, px, py);
    let s = 0;
    for (let i = 0; i < v.length; i++) s += v[i];
    return s / v.length;
  }

  /** 消趋势 prominence z 曲线（方形格子） */
  scoredCurve(minStep = 2.0, maxStep: number | null = null): { steps: number[]; z: number[]; cs: number[] } {
    const L = Math.min(this.W, this.H);
    if (maxStep === null) maxStep = Math.min(Math.max(4.0, L / 8), 64);
    const steps: number[] = [];
    for (let s = minStep; s <= maxStep; s *= 1.04) steps.push(s);
    const cs = steps.map((s) => this.contrast(s, null, 3)[0]);
    const base = medianFilter1d(cs, 15, "nearest");
    const resid = cs.map((v, i) => v - base[i]);
    const sigma = median(resid.map(Math.abs)) * 1.4826 + 1e-9;
    const z = resid.map((v) => v / sigma);
    return { steps, z, cs };
  }

  /** 局部细化 → (step, contrast) */
  refine(step: number, spanRatio = 0.1, nPhases = 4): [number, number] {
    const span = Math.max(0.4, step * spanRatio);
    const lo0 = Math.max(1.6, step - span);
    const coarse: number[] = [];
    for (let i = 0; i < 9; i++) coarse.push(lo0 + ((2 * span) * i) / 8);
    const csi = coarse.map((s) => this.contrast(s, null, nPhases)[0]);
    const i = argmax(Float64Array.from(csi));
    const lo = coarse[Math.max(0, i - 1)];
    const hi = coarse[Math.min(coarse.length - 1, i + 1)];
    const fine: number[] = [];
    for (let j = 0; j < 7; j++) fine.push(lo + ((hi - lo) * j) / 6);
    const cfi = fine.map((s) => this.contrast(s, null, nPhases)[0]);
    const j = argmax(Float64Array.from(cfi));
    return [fine[j], cfi[j]];
  }

  /** z 通道：(z_of 函数, 候选) */
  zChannel(minStep = 2.0, maxStep: number | null = null): { zOf: (step: number) => number; cands: [number, number][] } {
    const { steps, z } = this.scoredCurve(minStep, maxStep);
    const logs = steps.map(Math.log);
    const zOf = (step: number): number => {
      if (step < steps[0] || step > steps[steps.length - 1]) return 0;
      return interp1d(logs, z, Math.log(step));
    };
    const idx: number[] = [];
    for (let i = 0; i < z.length; i++) {
      const prev = i > 0 ? z[i - 1] : -1e9;
      const next = i < z.length - 1 ? z[i + 1] : -1e9;
      if (z[i] > 2.0 && z[i] >= prev && z[i] >= next) idx.push(i);
    }
    idx.sort((a, b) => z[b] - z[a]);
    const cands: [number, number][] = [];
    const seen: number[] = [];
    for (const i of idx.slice(0, 8)) {
      const s0 = steps[i];
      if (seen.some((s1) => Math.abs(s0 - s1) / s1 < 0.06)) continue;
      seen.push(s0);
      const sRef = this.refine(s0)[0];
      cands.push([sRef, z[i]]);
    }
    return { zOf, cands };
  }
}
