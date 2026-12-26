/**
 * 已知目标格数的提取路径（docs/pixel-scene-craft-plan.md §二）。
 *
 * 场景：AI 结果图的格数由服务端提示词明确指定（C×R），客户端不需要再去全图猜格数。
 * 按输入情况分三档：
 *   1. 整数格、每格像素完全一致 → 每格直接取一个样本，最近邻还原逐像素相等（无损快速路径），
 *      跳过全图搜格与两阶段采样；
 *   2. 网格基本吻合但有压缩/偏移 → 参考 Craft 的 extract_virtual_grid：在目标间距下
 *      搜索横纵采样相位，格心 3×3 取中位数（格子较小时缩小窗口避免跨格）；
 *   3. 边缘留白、局部漂移或格数冲突 → 用已有 fitLattice/bbox/cuts 拟合，与现有两阶段
 *      采样在相同区域对照，按格内离散度、跨格边缘集中度、回放误差选优。
 *
 * 纯 typed-array 计算（无 canvas/Taro/DOM），回归脚本可直接编译运行；
 * 预览/珠色匹配/降噪等后续步骤仍复用现有链路（patternExtractor.ts）。
 */

import { contentBBox, type BBox } from "./bbox";
import { fitLattice, gradientProfiles } from "./lattice";
import { anchorRefineCuts } from "./anchorLattice";
import { bestPhase, twoStagePack } from "./twoStage";

// 允许整数格数取整产生的轻微误差，避免把窄内容框横向撑满目标网格。
export function squarePitch(dx: number, dy: number): boolean {
  return Math.min(dx, dy) > 0 && Math.max(dx, dy) <= 1.03 * Math.min(dx, dy);
}

// ---- 上线开关（方案 §三.4：提示词与提取逻辑分开开关）----
// 先上线验证通过的无损快速路径；近似路径离线回放通过后再打开。
export const KNOWN_GRID_EXACT_ENABLED = true;
export const KNOWN_GRID_APPROX_ENABLED = false;

export type KnownGridMethod = "exact" | "offset" | "lattice" | "twostage";

/** 采样质量指标（同一目标格数下互相比较；严禁用不同格数直接比回放误差） */
export interface KnownGridMetrics {
  /** 格内离散度：格内像素相对于本格均值的平均绝对差（RGB 均值，0..255，越小越干净） */
  dispersion: number;
  /** 跨格边缘集中度：全图梯度能量中落在格边界上的比例（0..1，越大越像对齐） */
  edgeConcentration: number;
  /** 回放误差：按格线最近邻还原的图与原图的平均绝对差（含透明度失配，0..255） */
  replayError: number;
  /** 纹理量：相邻像素平均绝对差（纯色/低纹理图不能只凭低误差判定可靠） */
  texture: number;
}

export interface KnownGridResult {
  cols: number;
  rows: number;
  /** 提取的 RGBA 矩阵（cols*rows*4）—— 与最终珠色矩阵分开保存，无损判定只针对它 */
  rgba: Uint8ClampedArray;
  /** 格线（**裁剪区局部坐标**：相对 result.region，长度 cols+1 / rows+1） */
  cutsX: number[];
  cutsY: number[];
  /** 本结果覆盖的提取区域（全图/裁剪局部坐标）；默认整幅图 */
  region: BBox;
  method: KnownGridMethod;
  /** 仅 exact 路径（整数格、格内完全一致、最近邻还原逐像素相等）为 true */
  lossless: boolean;
  metrics: KnownGridMetrics;
  /** 是否可靠对齐（可靠才允许自动转换；低纹理图不凭低误差判定） */
  reliable: boolean;
  note?: string;
}

export interface DetectedCandidate {
  cols: number;
  rows: number;
  confidence: string;
  /** 检测缩略图给出的内容区域（全图坐标）；只作为候选位置 */
  bbox?: BBox | null;
}

export interface KnownGridOptions {
  /** AI 拼豆输出要求格子等宽等高，普通网格回放仍可处理矩形像素。 */
  squareCells?: boolean;
  /** 是否允许近似路径（默认 true；调用方可按开关传 false） */
  approximate?: boolean;
  /** 检测缩略图给出的候选：仅用于「检测尺寸 vs 目标尺寸」提示与 bbox 候选 */
  detected?: DetectedCandidate | null;
  /** 是否同时评估现有两阶段基线（离线回放对照用，运行时不必要） */
  includeBaseline?: boolean;
  /** 强制聚类色数（测试用） */
  kColors?: number;
}

export interface KnownGridAnalysis {
  cols: number;
  rows: number;
  /** 无损快速路径结果（未命中为 null） */
  exact: KnownGridResult | null;
  /** 最终选中的结果（无可靠候选为 null） */
  chosen: KnownGridResult | null;
  /** 参与比较的候选（含未可靠/未选中） */
  candidates: KnownGridResult[];
  /** 检测候选（可能为 null） */
  detected: DetectedCandidate | null;
  /** 检测格数与目标格数是否冲突（保留目标尺寸，仅提示） */
  conflict: boolean;
  failureReason?: string;
}

// =============================================================================
// 基础工具
// =============================================================================

function fullRegion(w: number, h: number): BBox {
  return { x: 0, y: 0, width: w, height: h };
}

/** 均匀格线（局部坐标）：cuts[k] = extent * k / count，首尾严格为 0 / extent */
export function uniformCuts(extent: number, count: number): number[] {
  const out: number[] = new Array(count + 1);
  for (let k = 0; k <= count; k++) out[k] = (extent * k) / count;
  out[0] = 0;
  out[count] = extent;
  return out;
}

/** 裁剪区域副本（整数像素框，钳制到图内） */
function cropRegion(data: Uint8ClampedArray, w: number, h: number, box: BBox): {
  data: Uint8ClampedArray;
  w: number;
  h: number;
} {
  const x0 = Math.max(0, Math.min(w - 1, Math.round(box.x)));
  const y0 = Math.max(0, Math.min(h - 1, Math.round(box.y)));
  const x1 = Math.max(x0 + 1, Math.min(w, Math.round(box.x + box.width)));
  const y1 = Math.max(y0 + 1, Math.min(h, Math.round(box.y + box.height)));
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (x0 === 0 && y0 === 0 && cw === w && ch === h) return { data, w, h };
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const src = ((y0 + y) * w + x0) * 4;
    out.set(data.subarray(src, src + cw * 4), y * cw * 4);
  }
  return { data: out, w: cw, h: ch };
}

/** 像素 → 格索引（cuts 可为小数；首格含 cuts[0] 之前、末格含 cuts[count] 之后） */
function axisCellIndex(cuts: number[], extent: number): Int32Array {
  const count = cuts.length - 1;
  const idx = new Int32Array(extent);
  let k = 0;
  for (let i = 0; i < extent; i++) {
    while (k < count - 1 && i >= cuts[k + 1]) k++;
    idx[i] = k;
  }
  return idx;
}

// =============================================================================
// 质量指标
// =============================================================================

/** 格内离散度：各格不透明像素到本格均值的平均绝对差（RGB 均值） */
function computeDispersion(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number,
  cutsX: number[],
  cutsY: number[],
  idxX?: Int32Array,
  idxY?: Int32Array
): number {
  const ix = idxX || axisCellIndex(cutsX, w);
  const iy = idxY || axisCellIndex(cutsY, h);
  const cells = cols * rows;
  const sum = new Float64Array(cells * 3);
  const cnt = new Int32Array(cells);
  for (let y = 0; y < h; y++) {
    const cy = iy[y];
    const rowBase = y * w;
    for (let x = 0; x < w; x++) {
      const i = (rowBase + x) * 4;
      if (data[i + 3] < 128) continue;
      const c = cy * cols + ix[x];
      sum[c * 3] += data[i];
      sum[c * 3 + 1] += data[i + 1];
      sum[c * 3 + 2] += data[i + 2];
      cnt[c]++;
    }
  }
  const mean = new Float64Array(cells * 3);
  for (let c = 0; c < cells; c++) {
    if (cnt[c] === 0) continue;
    mean[c * 3] = sum[c * 3] / cnt[c];
    mean[c * 3 + 1] = sum[c * 3 + 1] / cnt[c];
    mean[c * 3 + 2] = sum[c * 3 + 2] / cnt[c];
  }
  let total = 0;
  let n = 0;
  for (let y = 0; y < h; y++) {
    const cy = iy[y];
    const rowBase = y * w;
    for (let x = 0; x < w; x++) {
      const i = (rowBase + x) * 4;
      if (data[i + 3] < 128) continue;
      const c = cy * cols + ix[x];
      total +=
        Math.abs(data[i] - mean[c * 3]) +
        Math.abs(data[i + 1] - mean[c * 3 + 1]) +
        Math.abs(data[i + 2] - mean[c * 3 + 2]);
      n += 3;
    }
  }
  return n > 0 ? total / n : 0;
}

/** 跨格边缘集中度：梯度能量落在格边界上的比例 */
function computeEdgeConcentration(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cutsX: number[],
  cutsY: number[]
): number {
  // 水平差分能量 H[x]（x=1..w-1，表示 x-1→x 的边界）与垂直差分能量 V[y]
  const H = new Float64Array(w);
  const V = new Float64Array(h);
  let total = 0;
  for (let y = 0; y < h; y++) {
    const rowBase = y * w;
    for (let x = 1; x < w; x++) {
      const i = (rowBase + x) * 4;
      const j = i - 4;
      const dr = Math.abs(data[i] - data[j]);
      const dg = Math.abs(data[i + 1] - data[j + 1]);
      const db = Math.abs(data[i + 2] - data[j + 2]);
      const m = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;
      H[x] += m;
      total += m;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 1; y < h; y++) {
      const i = (y * w + x) * 4;
      const j = i - w * 4;
      const dr = Math.abs(data[i] - data[j]);
      const dg = Math.abs(data[i + 1] - data[j + 1]);
      const db = Math.abs(data[i + 2] - data[j + 2]);
      const m = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;
      V[y] += m;
      total += m;
    }
  }
  if (!(total > 0)) return 0;
  let on = 0;
  for (let k = 1; k < cutsX.length - 1; k++) {
    const b = Math.round(cutsX[k]);
    if (b >= 1 && b < w) on += H[b];
  }
  for (let k = 1; k < cutsY.length - 1; k++) {
    const b = Math.round(cutsY[k]);
    if (b >= 1 && b < h) on += V[b];
  }
  return on / total;
}

/** 纹理量：相邻像素 RGB 平均绝对差（纯色图为 0） */
function computeTexture(data: Uint8ClampedArray, w: number, h: number): number {
  // 大步长抽样即可（只用于区分纯色/低纹理与有内容图）
  const stepX = Math.max(1, Math.floor(w / 256));
  const stepY = Math.max(1, Math.floor(h / 256));
  let total = 0;
  let n = 0;
  for (let y = 0; y < h; y += stepY) {
    const rowBase = y * w;
    for (let x = 0; x < w; x += stepX) {
      const i = (rowBase + x) * 4;
      if (x + 1 < w) {
        const j = i + 4;
        total += Math.abs(data[i] - data[j]) + Math.abs(data[i + 1] - data[j + 1]) + Math.abs(data[i + 2] - data[j + 2]);
        n += 3;
      }
      if (y + 1 < h) {
        const j = i + w * 4;
        total += Math.abs(data[i] - data[j]) + Math.abs(data[i + 1] - data[j + 1]) + Math.abs(data[i + 2] - data[j + 2]);
        n += 3;
      }
    }
  }
  return n > 0 ? total / n : 0;
}

/** 回放误差：按格线最近邻还原（每像素取所属格的采样色）与原图的平均绝对差 */
function computeReplayError(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  grid: Uint8ClampedArray,
  cols: number,
  cutsX: number[],
  cutsY: number[]
): number {
  const ix = axisCellIndex(cutsX, w);
  const iy = axisCellIndex(cutsY, h);
  let total = 0;
  let n = 0;
  for (let y = 0; y < h; y++) {
    const cy = iy[y];
    const rowBase = y * w;
    for (let x = 0; x < w; x++) {
      const i = (rowBase + x) * 4;
      const o = (cy * cols + ix[x]) * 4;
      const srcOpaque = data[i + 3] >= 128;
      const gridOpaque = grid[o + 3] >= 128;
      if (srcOpaque !== gridOpaque) {
        total += 255 * 3;
      } else if (srcOpaque) {
        total +=
          Math.abs(data[i] - grid[o]) +
          Math.abs(data[i + 1] - grid[o + 1]) +
          Math.abs(data[i + 2] - grid[o + 2]);
      }
      n += 3;
    }
  }
  return n > 0 ? total / n : 0;
}

function measureMetrics(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  grid: Uint8ClampedArray,
  cols: number,
  rows: number,
  cutsX: number[],
  cutsY: number[],
  texture?: number
): KnownGridMetrics {
  const ix = axisCellIndex(cutsX, w);
  const iy = axisCellIndex(cutsY, h);
  return {
    dispersion: computeDispersion(data, w, h, cols, rows, cutsX, cutsY, ix, iy),
    edgeConcentration: computeEdgeConcentration(data, w, h, cutsX, cutsY),
    replayError: computeReplayError(data, w, h, grid, cols, cutsX, cutsY),
    texture: texture === undefined ? computeTexture(data, w, h) : texture,
  };
}

/** 半格偏移对照格线：用来判断「对齐后的低误差」是否真的来自网格（低纹理图无对照差异） */
function shiftedCuts(extent: number, count: number): number[] {
  const pitch = extent / count;
  const out: number[] = [0];
  for (let k = 1; k < count; k++) out.push(Math.min(extent, (k + 0.5) * pitch));
  out.push(extent);
  return out;
}

/**
 * 可靠对齐判定：
 *  - 纹理量过低（纯色/近纯色）→ 任何网格误差都低，不能凭低误差判可靠；
 *  - 必须比「半格偏移」对照分区明显更干净（格内离散度降 ≥15% 或边缘集中度 +0.15）。
 */
function evaluateReliability(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number,
  metrics: KnownGridMetrics
): boolean {
  if (!(metrics.texture >= MIN_TEXTURE)) return false;
  const ctrlX = shiftedCuts(w, cols);
  const ctrlY = shiftedCuts(h, rows);
  const ctrlDispersion = computeDispersion(data, w, h, cols, rows, ctrlX, ctrlY);
  const ctrlEdge = computeEdgeConcentration(data, w, h, ctrlX, ctrlY);
  const dispersionGain =
    ctrlDispersion > 1e-6 ? (ctrlDispersion - metrics.dispersion) / ctrlDispersion : 0;
  const edgeGain = metrics.edgeConcentration - ctrlEdge;
  return dispersionGain >= MIN_DISPERSION_GAIN || edgeGain >= MIN_EDGE_GAIN;
}

const MIN_TEXTURE = 0.75;
const MIN_DISPERSION_GAIN = 0.15;
const MIN_EDGE_GAIN = 0.15;

// =============================================================================
// 1. 精确路径（整数格 + 格内完全一致 + 最近邻还原逐像素相等）
// =============================================================================

/**
 * 整数格、每格像素完全一致（含 alpha）→ 每格取一个样本。
 * 因为每格内所有像素相同，按格最近邻还原与原图逐像素相等（lossless=true）。
 * 返回 null 表示不满足整数格或存在格内不一致（有压缩/偏移/抗锯齿等），需走近似路径。
 */
export function tryExactGrid(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number
): KnownGridResult | null {
  if (!(cols > 0 && rows > 0)) return null;
  if (w % cols !== 0 || h % rows !== 0) return null;
  const kx = w / cols;
  const ky = h / rows;
  if (!(kx >= 1 && ky >= 1)) return null;

  const out = new Uint8ClampedArray(cols * rows * 4);
  for (let cy = 0; cy < rows; cy++) {
    const y0 = cy * ky;
    for (let cx = 0; cx < cols; cx++) {
      const x0 = cx * kx;
      const i0 = (y0 * w + x0) * 4;
      const r = data[i0];
      const g = data[i0 + 1];
      const b = data[i0 + 2];
      const a = data[i0 + 3];
      for (let y = y0; y < y0 + ky; y++) {
        const rowBase = y * w;
        for (let x = x0; x < x0 + kx; x++) {
          const i = (rowBase + x) * 4;
          if (data[i] !== r || data[i + 1] !== g || data[i + 2] !== b || data[i + 3] !== a) {
            return null;
          }
        }
      }
      const o = (cy * cols + cx) * 4;
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
      out[o + 3] = a;
    }
  }
  const cutsX = uniformCuts(w, cols);
  const cutsY = uniformCuts(h, rows);
  const metrics: KnownGridMetrics = {
    dispersion: 0,
    edgeConcentration: computeEdgeConcentration(data, w, h, cutsX, cutsY),
    replayError: 0,
    texture: computeTexture(data, w, h),
  };
  return {
    cols,
    rows,
    rgba: out,
    cutsX,
    cutsY,
    region: fullRegion(w, h),
    method: "exact",
    lossless: true,
    metrics,
    reliable: true,
    note: "整数格逐像素一致（无损）",
  };
}

// =============================================================================
// 2. 近似路径 A：Craft 式格心采样（目标间距 + 相位搜索 + 格心中位数）
// =============================================================================

function sampleIndices(count: number, maxCount: number): number[] {
  if (count <= maxCount) {
    const all: number[] = [];
    for (let i = 0; i < count; i++) all.push(i);
    return all;
  }
  const out: number[] = [];
  for (let i = 0; i < maxCount; i++) {
    out.push(Math.round((i * (count - 1)) / (maxCount - 1)));
  }
  return Array.from(new Set(out));
}

function medianChannel(values: number[], len: number, channel: number): number {
  // 3×3 最多 9 个：插入排序即可
  const arr: number[] = [];
  for (let i = 0; i < len; i++) arr.push(values[i * 4 + channel]);
  arr.sort((a, b) => a - b);
  return arr[arr.length >> 1];
}

function clampInt(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 由相位生成格线（相位是格心位置的小数部分，边界 = (k + px - 0.5) * pitch） */
function phaseCuts(extent: number, count: number, px: number): number[] {
  const pitch = extent / count;
  const out: number[] = new Array(count + 1);
  out[0] = 0;
  for (let k = 1; k < count; k++) {
    out[k] = Math.max(0, Math.min(extent, Math.round((k + px - 0.5) * pitch * 100) / 100));
  }
  out[count] = extent;
  return out;
}

/**
 * Craft extract_virtual_grid 的 TS 版：
 *  - 目标间距 pitchX/pitchY = w/cols, h/rows；
 *  - 在 [0.25, 0.75] 格心相位上 11×11 网格搜索，取「格心与四邻域局部 MAD」最小的相位；
 *  - 按相位在每个格心取窗口像素的中位数：格子≥3px 用 3×3，格子更小用单点（避免跨格）。
 */
export function extractOffsetGrid(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number,
  opts?: { kColors?: number; texture?: number; skipReliability?: boolean }
): KnownGridResult {
  const pitchX = w / cols;
  const pitchY = h / rows;
  const xsSample = sampleIndices(cols, 60);
  const ysSample = sampleIndices(rows, 40);
  const clampX = (v: number) => clampInt(v, 1, w - 2);
  const clampY = (v: number) => clampInt(v, 1, h - 2);

  let bestPx = 0.5;
  let bestPy = 0.5;
  let bestMad = Infinity;
  let bestReg = Infinity;
  for (let iy = 0; iy < 11; iy++) {
    const py = 0.25 + (iy * 0.5) / 10;
    const ys = ysSample.map((y) => clampY(Math.round((y + py) * pitchY)));
    for (let ix = 0; ix < 11; ix++) {
      const px = 0.25 + (ix * 0.5) / 10;
      const xs = xsSample.map((x) => clampX(Math.round((x + px) * pitchX)));
      let mad = 0;
      let n = 0;
      for (let yi = 0; yi < ys.length; yi++) {
        const cy = ys[yi];
        for (let xi = 0; xi < xs.length; xi++) {
          const cx = xs[xi];
          const c = (cy * w + cx) * 4;
          const l = c - 4;
          const r = c + 4;
          const u = c - w * 4;
          const d = c + w * 4;
          mad +=
            Math.abs(data[l] - data[c]) + Math.abs(data[r] - data[c]) +
            Math.abs(data[u] - data[c]) + Math.abs(data[d] - data[c]) +
            Math.abs(data[l + 1] - data[c + 1]) + Math.abs(data[r + 1] - data[c + 1]) +
            Math.abs(data[u + 1] - data[c + 1]) + Math.abs(data[d + 1] - data[c + 1]) +
            Math.abs(data[l + 2] - data[c + 2]) + Math.abs(data[r + 2] - data[c + 2]) +
            Math.abs(data[u + 2] - data[c + 2]) + Math.abs(data[d + 2] - data[c + 2]);
          n += 12;
        }
      }
      const score = n > 0 ? mad / n : Infinity;
      // 格心在整格平色内移动时局部 MAD 并列：并列时偏向 0.5（格心居中），
      // 避免选中 0.25 导致相位格线整体偏一格。
      const reg = (px - 0.5) ** 2 + (py - 0.5) ** 2;
      if (score < bestMad - 1e-9 || (Math.abs(score - bestMad) <= 1e-9 && reg < bestReg)) {
        bestMad = score;
        bestReg = reg;
        bestPx = px;
        bestPy = py;
      }
    }
  }

  const cutsX = phaseCuts(w, cols, bestPx);
  const cutsY = phaseCuts(h, rows, bestPy);
  const rad = Math.min(pitchX, pitchY) >= 3 ? 1 : 0;
  const out = new Uint8ClampedArray(cols * rows * 4);
  const buf = new Array<number>(25 * 4);

  for (let y = 0; y < rows; y++) {
    const cellY0 = clampInt(Math.round(y * pitchY), 0, h - 1);
    const cellY1 = clampInt(Math.round((y + 1) * pitchY) - 1, cellY0, h - 1);
    const cy = clampInt(Math.round((y + bestPy) * pitchY), cellY0, cellY1);
    for (let x = 0; x < cols; x++) {
      const cellX0 = clampInt(Math.round(x * pitchX), 0, w - 1);
      const cellX1 = clampInt(Math.round((x + 1) * pitchX) - 1, cellX0, w - 1);
      const cx = clampInt(Math.round((x + bestPx) * pitchX), cellX0, cellX1);
      const o = (y * cols + x) * 4;
      if (rad === 0) {
        const i = (cy * w + cx) * 4;
        out[o] = data[i];
        out[o + 1] = data[i + 1];
        out[o + 2] = data[i + 2];
        out[o + 3] = data[i + 3];
      } else {
        let len = 0;
        for (let dy = -rad; dy <= rad; dy++) {
          const sy = clampInt(cy + dy, cellY0, cellY1);
          for (let dx = -rad; dx <= rad; dx++) {
            const sx = clampInt(cx + dx, cellX0, cellX1);
            const i = (sy * w + sx) * 4;
            buf[len * 4] = data[i];
            buf[len * 4 + 1] = data[i + 1];
            buf[len * 4 + 2] = data[i + 2];
            buf[len * 4 + 3] = data[i + 3];
            len++;
          }
        }
        out[o] = medianChannel(buf, len, 0);
        out[o + 1] = medianChannel(buf, len, 1);
        out[o + 2] = medianChannel(buf, len, 2);
        out[o + 3] = medianChannel(buf, len, 3);
      }
    }
  }

  const metrics = measureMetrics(data, w, h, out, cols, rows, cutsX, cutsY, opts?.texture);
  const reliable = opts?.skipReliability ? true : evaluateReliability(data, w, h, cols, rows, metrics);
  return {
    cols,
    rows,
    rgba: out,
    cutsX,
    cutsY,
    region: fullRegion(w, h),
    method: "offset",
    lossless: false,
    metrics,
    reliable,
    note: `相位 (${bestPx.toFixed(2)}, ${bestPy.toFixed(2)}) 局部MAD ${bestMad.toFixed(2)}`,
  };
}

// =============================================================================
// 3. 近似路径 B：bbox + fitLattice + cuts 两阶段（边缘留白/局部漂移/格数冲突）
// =============================================================================

/**
 * 用已有 fitLattice 在内容区域（bbox，无留白时整图）按目标格数拟合格线，
 * 再用现有 twoStagePack（带 cuts）采样 —— 与现有两阶段链路同底层，只是区域/格线由目标格数决定。
 */
export function extractLatticeGrid(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number,
  opts?: { bbox?: BBox | null; squareCells?: boolean; kColors?: number; texture?: number; skipReliability?: boolean }
): KnownGridResult {
  const detectedBox = opts?.bbox || null;
  const autoBox = contentBBox(data, w, h);
  const box = detectedBox || autoBox;
  const region: BBox = box
    ? {
        x: Math.max(0, Math.round(box.x)),
        y: Math.max(0, Math.round(box.y)),
        width: Math.max(1, Math.round(box.width)),
        height: Math.max(1, Math.round(box.height)),
      }
    : fullRegion(w, h);
  // 钳制到图内
  region.width = Math.min(region.width, w - region.x);
  region.height = Math.min(region.height, h - region.y);
  if (!(region.width > 0 && region.height > 0)) {
    region.x = 0;
    region.y = 0;
    region.width = w;
    region.height = h;
  }
  const cropped = cropRegion(data, w, h, region);
  const cw = cropped.w;
  const ch = cropped.h;
  const profiles = gradientProfiles(cropped.data, cw, ch);
  const fit = cols >= 2 && rows >= 2 ? fitLattice(cropped.data, cw, ch, cols, rows, { profiles }) : null;
  let localCutsX: number[];
  let localCutsY: number[];
  let note: string;
  if (fit && (!opts?.squareCells || squarePitch(fit.stepX, fit.stepY))) {
    localCutsX = fit.cutsX;
    localCutsY = fit.cutsY;
    if (fit.supportX >= 1.3 && fit.supportY >= 1.3) {
      const refined = anchorRefineCuts(cropped.data, cw, ch, cols, rows, localCutsX, localCutsY);
      localCutsX = refined.cutsX;
      localCutsY = refined.cutsY;
    }
    note = `fitLattice support (${fit.supportX.toFixed(2)}, ${fit.supportY.toFixed(2)})`;
  } else {
    localCutsX = uniformCuts(cw, cols);
    localCutsY = uniformCuts(ch, rows);
    note = "fitLattice 无支持度，退化为区域均分";
  }
  const packed = twoStagePack(cropped.data, cw, ch, cols, rows, opts?.kColors || 0, 0, 0, {
    cutsX: localCutsX,
    cutsY: localCutsY,
  });
  // 格线保持裁剪区局部坐标（相对 region），由调用方决定是否换算到全图坐标
  const cutsX = localCutsX;
  const cutsY = localCutsY;
  const metrics = measureMetrics(cropped.data, cw, ch, packed, cols, rows, localCutsX, localCutsY, opts?.texture);
  const reliable = opts?.skipReliability
    ? true
    : evaluateReliability(cropped.data, cw, ch, cols, rows, metrics);
  return {
    cols,
    rows,
    rgba: packed,
    cutsX,
    cutsY,
    region,
    method: "lattice",
    lossless: false,
    metrics,
    reliable,
    note: note + (box ? "，内容区域裁剪" : ""),
  };
}

// =============================================================================
// 4. 基线（现有两阶段 twoStagePackGrid 等价实现，仅离线对照用）
// =============================================================================

export function extractTwoStageBaseline(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number
): KnownGridResult {
  const { phaseX, phaseY } = bestPhase(data, w, h, cols, rows);
  const packed = twoStagePack(data, w, h, cols, rows, 0, phaseX, phaseY);
  const stepX = w / cols;
  const stepY = h / rows;
  const cutsX = uniformCuts(w, cols).map((_, k) => (k === 0 ? 0 : Math.min(w, phaseX + k * stepX)));
  const cutsY = uniformCuts(h, rows).map((_, k) => (k === 0 ? 0 : Math.min(h, phaseY + k * stepY)));
  cutsX[cols] = w;
  cutsY[rows] = h;
  const metrics = measureMetrics(data, w, h, packed, cols, rows, cutsX, cutsY);
  return {
    cols,
    rows,
    rgba: packed,
    cutsX,
    cutsY,
    region: fullRegion(w, h),
    method: "twostage",
    lossless: false,
    metrics,
    reliable: evaluateReliability(data, w, h, cols, rows, metrics),
    note: `bestPhase (${phaseX}, ${phaseY})`,
  };
}

// =============================================================================
// 自动选择
// =============================================================================

function candidateScore(r: KnownGridResult): number {
  // 同一目标格数下比较：格内离散度 + 回放误差越低越好，边缘集中度越高越好
  return r.metrics.dispersion + r.metrics.replayError - r.metrics.edgeConcentration * 8;
}

/**
 * 已知目标格数 C×R 的自动提取：
 *   1) exact（无损快速路径）命中直接返回，不做任何检测/搜索；
 *   2) 否则（approximate=true）对 offset / lattice（+ 可选基线）三路候选计算
 *      格内离散度、跨格边缘集中度、回放误差，并与半格偏移对照判定可靠性后选优；
 *   3) 无可靠候选 → chosen=null，由调用方保留手动校格入口，不自动改格数、不重新付费出图。
 */
export function analyzeKnownGrid(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number,
  opts?: KnownGridOptions
): KnownGridAnalysis {
  const detected = opts?.detected || null;
  const conflict = !!detected && (detected.cols !== cols || detected.rows !== rows);
  const base = {
    cols,
    rows,
    exact: null as KnownGridResult | null,
    chosen: null as KnownGridResult | null,
    candidates: [] as KnownGridResult[],
    detected,
    conflict,
  };
  if (!(cols >= 2 && rows >= 2) || cols > w || rows > h) {
    return { ...base, failureReason: "目标格数非法" };
  }

  const exact = tryExactGrid(data, w, h, cols, rows);
  if (exact && (!opts?.squareCells || squarePitch(w / cols, h / rows))) {
    const chosen = exact;
    if (!opts?.includeBaseline) {
      return { ...base, exact, chosen, candidates: [exact] };
    }
    // 离线回放：即使精确命中，也收集基线/近似候选做并排比较
    const candidates: KnownGridResult[] = [exact];
    candidates.push(extractTwoStageBaseline(data, w, h, cols, rows));
    candidates.push(extractOffsetGrid(data, w, h, cols, rows));
    candidates.push(extractLatticeGrid(data, w, h, cols, rows, { bbox: detected?.bbox, squareCells: opts?.squareCells, kColors: opts?.kColors }));
    return { ...base, exact, chosen, candidates };
  }

  if (opts?.approximate === false) {
    return { ...base, failureReason: "非无损精确格，近似路径未开启" };
  }

  const texture = computeTexture(data, w, h);
  const candidates: KnownGridResult[] = [];
  if (opts?.includeBaseline) {
    candidates.push(extractTwoStageBaseline(data, w, h, cols, rows));
  }
  candidates.push(extractOffsetGrid(data, w, h, cols, rows, { texture }));
  candidates.push(
    extractLatticeGrid(data, w, h, cols, rows, { bbox: detected?.bbox, squareCells: opts?.squareCells, kColors: opts?.kColors, texture })
  );

  const reliable = candidates.filter((c) => c.reliable && (!opts?.squareCells ||
    squarePitch(c.region.width / cols, c.region.height / rows)));
  if (reliable.length === 0) {
    return {
      ...base,
      candidates,
      failureReason: texture < MIN_TEXTURE ? "低纹理图无法确认网格对齐" : "未找到可靠对齐",
    };
  }
  reliable.sort((a, b) => candidateScore(a) - candidateScore(b));
  return { ...base, candidates, chosen: reliable[0] };
}
