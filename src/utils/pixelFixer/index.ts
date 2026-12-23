/**
 * pixelFixer —— pixel-art-fixer 的 TS 移植（detect + two_stage_pack）
 *
 * Phase 1：两阶段重建（珠色映射）。
 * Phase 2：网格检测快速路径（autocorr + runlengths 共识）。
 * Phase 3：selfsim 三方共识 + 完整仲裁（后续阶段加入）。
 */

export { adaptiveK, twoStagePack, bestPhase } from "./twoStage";
export { kmeansQuantize } from "./kmeans";
export { contentBBox, type BBox } from "./bbox";
export { promoteFundamental } from "./promote";
export { detectLattice, fitLattice, fitAxisLattice, snapCuts, gradientProfiles, refineGridCount, cellFlatness, buildFlatnessTables, type LatticeResult, type LatticeFit, type AxisLatticeFit, type FitLatticeOptions, type RefineCountOptions, type FlatnessTables } from "./lattice";
export { estimatePaperGrid, paperAxialProfile, type PaperGridResult } from "./paperGrid";
export { preQuantize } from "./prequant";
export { buildEvidenceMaps, cornerEvidenceAt, anchorRefineCuts, type EvidenceMaps, type AnchorRefineOptions, type AnchorRefineResult } from "./anchorLattice";
export {
  KNOWN_GRID_EXACT_ENABLED,
  KNOWN_GRID_APPROX_ENABLED,
  tryExactGrid,
  extractOffsetGrid,
  extractLatticeGrid,
  extractTwoStageBaseline,
  analyzeKnownGrid,
  type KnownGridMethod,
  type KnownGridMetrics,
  type KnownGridResult,
  type KnownGridOptions,
  type KnownGridAnalysis,
  type DetectedCandidate,
} from "./knownGrid";
import { detectGridFast, type DetectResult } from "./detect";
import { detectLattice } from "./lattice";
import { estimatePaperGrid } from "./paperGrid";
import { preQuantize } from "./prequant";
export { detectGridFast, type DetectResult };

export interface DetectGridOptions {
  /** 降采样目标最长边（默认 512） */
  maxDim?: number;
  /**
   * 全分辨率内容区（bbox 裁剪后，与 rgba 同源、仅分辨率更高）。
   * 纸面网格兜底在全分辨率上估计格距明显更准（实测本图 78×63 vs 512 副本 77×63），
   * 故调用方手上若有全分辨率数据应传进来。不传则退化为在降采样副本上估计。
   */
  fullResData?: { data: Uint8ClampedArray; w: number; h: number };
}

/**
 * 检测 AI 生成图的格子尺寸（cols/rows 对缩放不变）。
 * 内部先在最长边 maxDim 的缩放副本上跑快速路径，避免小程序端性能问题。
 *
 * 兜底（顺序固定，均为"主路径失败才执行"的附加手段）：
 *  1. 梯度剖面法 detectLattice——ACF+runlengths 对"大片均匀区域 + 软渐变"的 AI 图
 *     （如 a.png/b.png/c.jpg）边距不足会误判 medium，而剖面求和法免疫均匀区
 *     （见 lattice.ts）；
 *  2. 纸面网格估计 estimatePaperGrid——上一步对"AI 格线纸像素画"仍会失手
 *     （细波浪格线 + 块内软渐变把剖面峰均值/均值压到阈值之下，实测 1.483 vs 1.5）。
 *     纸面法按"浅色低饱和"掩膜挑出格线像素再求 ACF 基频，见 paperGrid.ts；
 *  3. 清色重试 preQuantize——主链全失败后在 k-means 清色副本上重跑 fast + lattice
 *     （软渐变过渡像素摊平剖面峰，先清色再测让峰重新立起来），见 prequant.ts。
 *
 * 注意：第 1 步的格距估计曾是"峰间隔整数众数"，对非整数格距（AI 图几乎总是）
 * 会把 53 格算成 57 格、78 格算成 85 格；现已改为容差带均值，见 lattice.ts 的
 * analyzeAxis 与 npm run regress:spacing。
 */
export function detectGrid(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  opts?: DetectGridOptions,
): ReturnType<typeof detectGridFast> {
  const maxDim = opts?.maxDim ?? 512;
  const scale = Math.min(1, maxDim / w, maxDim / h);
  const { data, w: dw, h: dh } = downscaleToMaxDim(rgba, w, h, maxDim);
  // 未降采样（图 ≤ maxDim）时检测在全分辨率进行：格数必为整数，允许出口做计数细化
  const fast = detectGridFast(data, dh, dw, { fullRes: scale >= 1 });
  if (fast.confidence === "high") return fast;
  const lat = detectLattice(data, dw, dh);
  if (lat) {
    return {
      step_x: dw / lat.cols,
      step_y: dh / lat.rows,
      cols: lat.cols,
      rows: lat.rows,
      phase_x: lat.phaseX,
      phase_y: lat.phaseY,
      consensus: "fast:lattice",
      confidence: "high",
    };
  }
  const src = opts?.fullResData ?? { data, w: dw, h: dh };
  const pg = estimatePaperGrid(src.data, src.w, src.h);
  if (pg) {
    // step/phase 是估计所用数据（fullResData）坐标系下的值
    return {
      step_x: pg.stepX,
      step_y: pg.stepY,
      cols: pg.cols,
      rows: pg.rows,
      phase_x: pg.phaseX,
      phase_y: pg.phaseY,
      consensus: "fast:papergrid",
      confidence: "high",
    };
  }
  // 清色重试（兜底第 3 层）：主链全失败，大概率是软渐变把剖面峰摊平了。
  // 先 k-means 清成 ≤16 个平色锐化边界，再在清色副本上重跑 fast 路径。
  // ⚠️ 只重跑 fast、不重跑 detectLattice：清色把过渡带压成 2~3 级台阶后，
  // 梯度剖面会在带内多出平台脊线，峰距均值锁到亚周期（实测 40 格报 80）；
  // fast 路径出口的 promoteFundamental 恰好治这个（亚周期提升回基频）。
  // paperGrid 也不重试：它有自己的纸面掩膜，输入是全分辨率原图，清色无益。
  // 只回收失败路径，成功路径零开销；consensus 沿用既有标签。
  const pq = preQuantize(data, dw, dh);
  const fast2 = detectGridFast(pq.data, pq.h, pq.w, { fullRes: scale >= 1 });
  if (fast2.confidence === "high") return fast2;
  return fast;
}

/** 盒式平均降采样到最长边 maxDim（保留 alpha）。 */
export function downscaleToMaxDim(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  maxDim: number,
): { data: Uint8ClampedArray; w: number; h: number } {
  const scale = Math.min(1, maxDim / w, maxDim / h);
  if (scale >= 1) return { data: rgba, w, h };
  const dw = Math.max(1, Math.round(w * scale));
  const dh = Math.max(1, Math.round(h * scale));
  const out = new Uint8ClampedArray(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor((y * h) / dh);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / dh));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor((x * w) / dw);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / dw));
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sa = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * w + sx) * 4;
          sr += rgba[i];
          sg += rgba[i + 1];
          sb += rgba[i + 2];
          sa += rgba[i + 3];
        }
      }
      const area = (y1 - y0) * (x1 - x0);
      const o = (y * dw + x) * 4;
      out[o] = Math.round(sr / area);
      out[o + 1] = Math.round(sg / area);
      out[o + 2] = Math.round(sb / area);
      out[o + 3] = Math.round(sa / area);
    }
  }
  return { data: out, w: dw, h: dh };
}
