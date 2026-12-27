/**
 * 两阶段重建（移植自 pixel-art-fixer python/pixelfixer/reconstruct.py:250-328）
 *
 * two_stage_pack 是生产默认路径：在用户给定的偶数网格 (cols, rows) 上
 * 把源图像压缩为低分辨率像素画。
 *   Stage 1（结构）：像素级 k-means 量化出少量"平色标签"，每格对标签加权投票
 *                    定归属 —— 边界干净（像素画式硬边）。
 *   Stage 2（颜色）：每格从"原始未量化像素"中取携带胜出标签像素的中心加权均值
 *                    —— 颜色准确，稀有色不被钳掉。
 *
 * 额外支持相位 (phaseX/phaseY)：默认相位 0（左上角对齐）。若 AI 生成的格子
 * 整体偏移，相位 0 会把切点落在真实格边界上 → 每格混色。bestPhase() 扫描
 * 亚格相位取"单元内方差最小"，恢复对齐。
 */

import { kmeansQuantize } from "./kmeans";

/** 小图标的格线评分与结构投票需使用同一深色判定。 */
export function isInk(rgba: Uint8ClampedArray, i: number): boolean {
  return rgba[i + 3] >= 128 && rgba[i] + 2 * rgba[i + 1] + rgba[i + 2] < 4 * 92;
}

/**
 * 结构用颜色数：按图复杂度自适应。
 * 4-bit 色桶计数，占不透明像素比例 >= share 的桶数，clamp 到 [lo, hi]。
 */
export function adaptiveK(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  lo = 16,
  hi = 48,
  share = 0.003,
): number {
  const cnt = new Map<number, number>();
  let total = 0;
  const n = w * h;
  for (let i = 0; i < n; i++) {
    if (rgba[i * 4 + 3] <= 0) continue;
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    cnt.set(key, (cnt.get(key) || 0) + 1);
    total++;
  }
  if (total === 0) return lo;
  let k = 0;
  for (const c of cnt.values()) if (c / total >= share) k++;
  return Math.max(lo, Math.min(hi, k));
}

/**
 * 估算最优网格相位（移植自 reconstruct.py:66-90 _best_phase）
 * 扫描 n×n 个亚格相位偏移，取"单元内颜色方差最小"的相位。
 * AI 输出格子若整体偏移，正确相位能让切点回到真实格边界上。
 */
export function bestPhase(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number,
  n = 5,
): { phaseX: number; phaseY: number } {
  if (cols <= 0 || rows <= 0) return { phaseX: 0, phaseY: 0 };
  const stride = w + 1;
  // S1(3 通道) + S2 积分图；下标统一为 (y*stride + x)*3 + c / (y*stride + x)
  const S1 = new Float64Array((h + 1) * stride * 3);
  const S2 = new Float64Array((h + 1) * stride);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const r = rgba[i];
      const g = rgba[i + 1];
      const b = rgba[i + 2];
      const base = (y + 1) * stride + (x + 1);
      const top = y * stride + x;
      const left = (y + 1) * stride + x;
      const up = y * stride + (x + 1);
      S1[base * 3] = r + S1[left * 3] + S1[up * 3] - S1[top * 3];
      S1[base * 3 + 1] = g + S1[left * 3 + 1] + S1[up * 3 + 1] - S1[top * 3 + 1];
      S1[base * 3 + 2] = b + S1[left * 3 + 2] + S1[up * 3 + 2] - S1[top * 3 + 2];
      S2[base] = r * r + g * g + b * b + S2[left] + S2[up] - S2[top];
    }
  }
  const cellVar = (xs: number[], ys: number[]): number => {
    let totalVar = 0;
    let totalArea = 0;
    for (let yi = 0; yi < ys.length - 1; yi++) {
      const y0 = ys[yi];
      const y1 = ys[yi + 1];
      for (let xi = 0; xi < xs.length - 1; xi++) {
        const x0 = xs[xi];
        const x1 = xs[xi + 1];
        const area = (y1 - y0) * (x1 - x0);
        if (area <= 0) continue;
        const bb = y1 * stride + x1;
        const bl = y1 * stride + x0;
        const tr = y0 * stride + x1;
        const tl = y0 * stride + x0;
        const s2 = S2[bb] - S2[bl] - S2[tr] + S2[tl];
        let mSq = 0;
        for (let c = 0; c < 3; c++) {
          const s1 = S1[bb * 3 + c] - S1[bl * 3 + c] - S1[tr * 3 + c] + S1[tl * 3 + c];
          mSq += (s1 / area) ** 2;
        }
        totalVar += Math.max(s2 / area - mSq, 0) * area;
        totalArea += area;
      }
    }
    return totalArea > 0 ? totalVar / totalArea : 0;
  };
  const cutsAt = (phase: number, extent: number, step: number): number[] => {
    const out: number[] = [];
    for (let p = phase; p < extent + step; p += step) out.push(Math.max(0, Math.min(extent, Math.round(p))));
    const uniq = [...new Set(out)];
    if (uniq[0] !== 0) uniq.unshift(0);
    return uniq;
  };
  const stepX = w / cols;
  const stepY = h / rows;
  let best = [0, 0, Infinity] as [number, number, number];
  for (let i = 0; i < n; i++) {
    const py = (i * stepY) / n;
    for (let j = 0; j < n; j++) {
      const px = (j * stepX) / n;
      const v = cellVar(cutsAt(px, w, stepX), cutsAt(py, h, stepY));
      if (v < best[2]) best = [px, py, v];
    }
  }
  return { phaseX: best[0], phaseY: best[1] };
}

/** 单轴分格查找表：每像素所属格 + 每格的区间（用于三角中心权重） */
interface AxisIndex {
  cell: Int32Array;
  start: Float64Array;
  span: Float64Array;
  /** 是否来自显式 cuts（最外格可能不完整 → 权重比例需夹到 [0,1]） */
  clamp: boolean;
}

/**
 * 建立单轴分格查找表。
 * 无 cuts 时用 `phase + k·step` 均分，与旧实现逐字节等价（含越界像素夹到两端格）；
 * 有 cuts（长度 count+1、递增）时按显式格线分格 —— cuts[0] 之前的像素归第 0 格、
 * cuts[count] 之后归末格，保证末格被源图截断时仍按可见范围采样。
 */
function buildAxisIndex(
  extent: number,
  count: number,
  step: number,
  phase: number,
  cuts?: number[],
): AxisIndex {
  const cell = new Int32Array(extent);
  const start = new Float64Array(count);
  const span = new Float64Array(count);
  if (cuts && cuts.length === count + 1) {
    for (let k = 0; k < count; k++) {
      start[k] = cuts[k];
      span[k] = Math.max(1e-9, cuts[k + 1] - cuts[k]);
    }
    let k = 0;
    for (let i = 0; i < extent; i++) {
      while (k < count - 1 && i >= cuts[k + 1]) k++;
      cell[i] = k;
    }
    return { cell, start, span, clamp: true };
  }
  for (let k = 0; k < count; k++) {
    start[k] = phase + k * step;
    span[k] = step;
  }
  for (let i = 0; i < extent; i++) {
    cell[i] = Math.max(0, Math.min(count - 1, Math.floor((i - phase) / step)));
  }
  return { cell, start, span, clamp: false };
}

/**
 * 两阶段重建：把 RGBA 源图压缩到 (cols, rows) 偶数网格。
 *
 * @param rgba 平坦 RGBA 像素数据
 * @param w 源图宽
 * @param h 源图高
 * @param cols 目标网格列数
 * @param rows 目标网格行数
 * @param kColors 强制聚类数（0 = 自适应 adaptiveK）
 * @param phaseX 网格相位偏移（px，默认 0）
 * @param phaseY 网格相位偏移（py，默认 0）
 * @param opts.cutsX/cutsY 显式分割线（长度 count+1，递增；传了就不用 phase+step 均分）。
 *        用于按图纸**真实格距**切格（亚像素 pitch + 逐线局部吸附）：
 *        格线落在真实格边界上而不是 extent/count 反推的位置，避免误差沿轴累积。
 * @returns (rows*cols*4) 的平坦 RGBA 低分辨率像素画（alpha 为单元内不透明占比 > 0.5）
 */
export function twoStagePack(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number,
  kColors = 0,
  phaseX = 0,
  phaseY = 0,
  opts?: { cutsX?: number[]; cutsY?: number[]; outline?: boolean },
): Uint8ClampedArray {
  const n = w * h;
  const K = kColors > 0 ? kColors : adaptiveK(rgba, w, h);
  // 结构聚类在 Oklab（chroma×2）上进行：RGB 空间里"大明度差/小色相差"的中间色
  // 归属易错，感知空间定归属更稳（见 docs/pixel-pipeline-comparison.md §2.4）。
  // centers 为 Oklab 坐标，下游只读 labels。
  const km = kmeansQuantize(rgba, w, h, K, 60000, 42, "oklab");
  const lab = km.labels;

  // 实际聚类数（防止空簇导致的索引空洞）
  let actualK = 0;
  for (let i = 0; i < n; i++) if (lab[i] > actualK) actualK = lab[i];
  actualK += 1;

  // 每像素所属格 + 三角中心权重（区间端点从 cuts 或 phase+step 均分取）
  const stepX = w / cols;
  const stepY = h / rows;
  const ax = buildAxisIndex(w, cols, stepX, phaseX, opts?.cutsX);
  const ay = buildAxisIndex(h, rows, stepY, phaseY, opts?.cutsY);

  const cell = new Int32Array(n);
  const wgt = new Float64Array(n);
  for (let y = 0; y < h; y++) {
    const iy = ay.cell[y];
    let fy = (y + 0.5 - ay.start[iy]) / ay.span[iy];
    // 显式 cuts 下最外格可能只有部分落在源图内，中心落到格外的像素必须夹到边界
    // （否则 wx<0 → 权重为负，会在标签投票里做减法污染该格）
    if (ay.clamp) fy = Math.max(0, Math.min(1, fy));
    const wy = 1 - 2 * Math.abs(fy - 0.5);
    const rowBase = y * w;
    for (let x = 0; x < w; x++) {
      const ix = ax.cell[x];
      const i = rowBase + x;
      cell[i] = iy * cols + ix;
      let fx = (x + 0.5 - ax.start[ix]) / ax.span[ix];
      if (ax.clamp) fx = Math.max(0, Math.min(1, fx));
      const wx = 1 - 2 * Math.abs(fx - 0.5);
      // 小图标中的一格细线未必穿过格心。放缓边缘衰减并略微提高深色票重。
      if (opts?.outline) {
        const j = i * 4;
        wgt[i] = rgba[j + 3] < 128 ? 0 : (0.68 + 0.32 * wy) * (0.68 + 0.32 * wx) * (isInk(rgba, j) ? 1.6 : 1);
      } else {
        wgt[i] = wy * wx + 1e-4;
      }
    }
  }

  const cells = cols * rows;

  // ---- Stage 1：每格对标签加权投票 → 胜出标签 ----
  const wsum = new Float64Array(cells * actualK);
  for (let i = 0; i < n; i++) {
    wsum[cell[i] * actualK + lab[i]] += wgt[i];
  }
  const winLabel = new Int32Array(cells);
  for (let c = 0; c < cells; c++) {
    let best = 0;
    let bestV = -1;
    for (let k2 = 0; k2 < actualK; k2++) {
      const v = wsum[c * actualK + k2];
      if (v > bestV) {
        bestV = v;
        best = k2;
      }
    }
    winLabel[c] = best;
  }

  // ---- Stage 2：从原始像素取携带胜出标签像素的中心加权均值 ----
  const selAcc = new Float64Array(cells); // 每格选中像素权重和
  const colAcc = new Float64Array(cells * 3);
  const cntAcc = new Float64Array(cells); // 每格像素总数（含透明）
  const meanAcc = new Float64Array(cells * 3);
  const alphaAcc = new Float64Array(cells); // 每格不透明像素数
  for (let i = 0; i < n; i++) {
    const c = cell[i];
    const r = rgba[i * 4] / 255;
    const g = rgba[i * 4 + 1] / 255;
    const b = rgba[i * 4 + 2] / 255;
    const wv = wgt[i];
    cntAcc[c]++;
    meanAcc[c * 3] += r;
    meanAcc[c * 3 + 1] += g;
    meanAcc[c * 3 + 2] += b;
    if (rgba[i * 4 + 3] > 127) alphaAcc[c]++;
    if (lab[i] === winLabel[c]) {
      selAcc[c] += wv;
      colAcc[c * 3] += r * wv;
      colAcc[c * 3 + 1] += g * wv;
      colAcc[c * 3 + 2] += b * wv;
    }
  }

  const out = new Uint8ClampedArray(cells * 4);
  for (let c = 0; c < cells; c++) {
    let r: number, g: number, b: number;
    if (selAcc[c] > 0.5) {
      const d = selAcc[c];
      r = colAcc[c * 3] / d;
      g = colAcc[c * 3 + 1] / d;
      b = colAcc[c * 3 + 2] / d;
    } else {
      const d = Math.max(cntAcc[c], 1);
      r = meanAcc[c * 3] / d;
      g = meanAcc[c * 3 + 1] / d;
      b = meanAcc[c * 3 + 2] / d;
    }
    out[c * 4] = Math.max(0, Math.min(255, Math.round(r * 255)));
    out[c * 4 + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
    out[c * 4 + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
    out[c * 4 + 3] = alphaAcc[c] / Math.max(cntAcc[c], 1) > 0.5 ? 255 : 0;
  }
  return out;
}
