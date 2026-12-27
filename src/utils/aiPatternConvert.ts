/**
 * AI 结果图 → 拼豆网格（浏览器端）。
 *
 * 编排参考仓库的 pixelFixer 检测/已知格数提取链路：
 *   1. 服务端给出提示词网格且非自定义描述：先试无损精确格（tryExactGrid），
 *      描边小图标优先按轮廓对齐，其他情况走整图等比采样或 analyzeKnownGrid 的近似对齐；
 *   2. 自定义描述或已知格数无可靠结果：客户端全图检测 runGridDetection，
 *      高置信时按检测格数与真实格线 twoStagePackGrid 提取；否则按目标格数兜底；
 *   3. 提取的 RGBA 网格经 CIEDE2000 映射为珠色，再做 AI 图专用的
 *      低频合并 / 平滑背景塌缩 / 空间去杂色；
 *   4. 输出编辑器使用的 pixels: number[][]（BEAD_PALETTE 下标，-1 为空格）。
 */
import { BEAD_PALETTE, loadLut } from "@/utils/beadColors";
import { mergeLowFreqBeadColors, flattenSmoothBackground, limitAiPalette } from "@/utils/colorQuantization";
import { fitAiCanvas, hasSquareGrid, packAiCanvas, runGridDetection, twoStagePackGrid } from "@/utils/gridDetection";
import { extractCellColorsFromPacked } from "@/utils/patternExtractor";
import { denoisePatternCells } from "@/utils/spatialDenoise";
import { AI_GRID_MIN, AI_SIZE_BUDGET, type AiPatternSize } from "@/utils/aiConfig";
import { analyzeKnownGrid, squarePitch, tryExactGrid } from "@/utils/pixelFixer/knownGrid";
import { fitIconGrid, iconColorLimit } from "@/utils/pixelFixer/iconGrid";
import { createEmptyGrid } from "@/utils/pixelGrid";
import type { PatternCell } from "@/types/bead";

export interface ScaledImageData {
  data: Uint8ClampedArray;
  w: number;
  h: number;
  scale: number;
}

export interface AiGridTarget {
  cols: number;
  rows: number;
}

export interface ConvertAiResultOptions {
  /** 预设标识，决定是否使用小图标描边对齐和限色。 */
  styleType?: string;
  /** 服务端最终写入提示词的网格尺寸（Q 版宽高修正后） */
  promptCols?: number;
  promptRows?: number;
  /** 自定义描述（非空时不信任提示词格数，走客户端检测） */
  customPrompt?: string;
  /** 兜底目标格数（由裁剪宽高比 + 尺寸预算推导） */
  targetCols: number;
  targetRows: number;
  onProgress?: (text: string) => void;
}

export interface ConvertAiResult {
  pixels: number[][];
  cols: number;
  rows: number;
  /** 实际使用的提取路径，便于调试/埋点 */
  method: "exact" | "known" | "detect" | "target";
}

/** 按裁剪宽高比 + 尺寸预算推导目标网格（最长边 = 预算，短边不小于 8）。 */
export function computeAiGrid(cropW: number, cropH: number, size: AiPatternSize): AiGridTarget {
  const budget = AI_SIZE_BUDGET[size] ?? AI_SIZE_BUDGET.small;
  const safeW = Math.max(1, Math.round(cropW) || 1);
  const safeH = Math.max(1, Math.round(cropH) || 1);
  const ratio = safeW / safeH;
  if (ratio >= 1) {
    return {
      cols: budget,
      rows: Math.max(AI_GRID_MIN, Math.round(budget / ratio)),
    };
  }
  return {
    cols: Math.max(AI_GRID_MIN, Math.round(budget * ratio)),
    rows: budget,
  };
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image_load_failed"));
    img.src = src;
  });
}

/** 用 canvas 解码图片并按最长边缩放读取像素（最近邻，和参考仓库检测路径一致）。 */
export async function loadScaledImageData(src: string, maxDim: number): Promise<ScaledImageData> {
  const img = await loadImage(src);
  const naturalW = Math.max(1, Math.round(img.naturalWidth || img.width));
  const naturalH = Math.max(1, Math.round(img.naturalHeight || img.height));
  const scale = Math.min(1, maxDim / naturalW, maxDim / naturalH);
  const w = Math.max(1, Math.round(naturalW * scale));
  const h = Math.max(1, Math.round(naturalH * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas_unavailable");
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, 0, 0, w, h);
  const part = ctx.getImageData(0, 0, w, h);
  return { data: part.data, w, h, scale: w / naturalW };
}

function cropData(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  box: { x: number; y: number; width: number; height: number }
): { data: Uint8ClampedArray; w: number; h: number; x: number; y: number } {
  const x0 = Math.max(0, Math.min(w - 1, Math.round(box.x)));
  const y0 = Math.max(0, Math.min(h - 1, Math.round(box.y)));
  const x1 = Math.max(x0 + 1, Math.min(w, Math.round(box.x + box.width)));
  const y1 = Math.max(y0 + 1, Math.min(h, Math.round(box.y + box.height)));
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (x0 === 0 && y0 === 0 && cw === w && ch === h) {
    return { data, w, h, x: 0, y: 0 };
  }
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const src = ((y0 + y) * w + x0) * 4;
    out.set(data.subarray(src, src + cw * 4), y * cw * 4);
  }
  return { data: out, w: cw, h: ch, x: x0, y: y0 };
}

function cellsToPixels(cells: PatternCell[], cols: number, rows: number): number[][] {
  const grid = createEmptyGrid(cols, rows);
  const indexById = new Map(BEAD_PALETTE.map((c, i) => [c.id, i]));
  for (const cell of cells) {
    if (cell.x < 0 || cell.y < 0 || cell.x >= cols || cell.y >= rows) continue;
    if (cell.color.id === "__ERASED__") continue;
    const idx = indexById.get(cell.color.id);
    if (idx === undefined) continue;
    grid[cell.y][cell.x] = idx;
  }
  return grid;
}

function yieldFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * 把 AI 结果图（blob URL）转成编辑器像素网格。
 */
export async function convertAiResultToPixels(
  imageUrl: string,
  opts: ConvertAiResultOptions
): Promise<ConvertAiResult> {
  const progress = (text: string) => opts.onProgress?.(text);
  progress("loading_lut");
  await loadLut();

  const promptCols = Math.floor(Number(opts.promptCols) || 0);
  const promptRows = Math.floor(Number(opts.promptRows) || 0);
  const hasPromptTarget = promptCols >= 2 && promptRows >= 2;
  const presetPrompt = !(opts.customPrompt || "").trim();
  const colorLimit = presetPrompt ? iconColorLimit(opts.styleType) : undefined;

  let packed: Uint8ClampedArray | null = null;
  let cols = 0;
  let rows = 0;
  let method: ConvertAiResult["method"] = "target";

  // 1) 已知格数路径（预置风格 + 服务端提示词尺寸）
  if (hasPromptTarget && presetPrompt) {
    progress("aligning_known_grid");
    try {
      const native = await loadScaledImageData(imageUrl, 4096);
      const exact = squarePitch(native.w / promptCols, native.h / promptRows)
        ? tryExactGrid(native.data, native.w, native.h, promptCols, promptRows) : null;
      if (exact) {
        packed = exact.rgba;
        cols = promptCols;
        rows = promptRows;
        method = "exact";
      } else {
        const icon = colorLimit && fitIconGrid(native.data, native.w, native.h, promptCols, promptRows, colorLimit);
        const fit = icon || fitAiCanvas(native.data, native.w, native.h, promptCols, promptRows);
        const chosen = fit ?? analyzeKnownGrid(native.data, native.w, native.h, promptCols, promptRows, {
          approximate: true, squareCells: true,
        }).chosen;
        if (chosen) {
          packed = chosen.rgba;
          cols = promptCols;
          rows = promptRows;
          method = fit ? "target" : "known";
        }
      }
    } catch {
      // 读图/对齐失败：继续走检测或目标格数兜底
    }
  }

  // 2) 客户端全图检测（自定义描述 / 已知格数未命中）
  if (!packed) {
    progress("detecting_grid");
    try {
      const scaled = await loadScaledImageData(imageUrl, 2048);
      const det = runGridDetection(scaled.data, scaled.w, scaled.h, scaled.scale);
      const ok =
        det.confidence === "high" &&
        det.cols >= 8 &&
        det.rows >= 8 &&
        det.cols <= 200 &&
        det.rows <= 200 &&
        hasSquareGrid(det, scaled.w / scaled.scale, scaled.h / scaled.scale);
      if (ok) {
        const region = det.bbox
          ? {
              x: det.bbox.x * scaled.scale,
              y: det.bbox.y * scaled.scale,
              width: det.bbox.width * scaled.scale,
              height: det.bbox.height * scaled.scale,
            }
          : { x: 0, y: 0, width: scaled.w, height: scaled.h };
        const cropped = cropData(scaled.data, scaled.w, scaled.h, region);
        const cutsX = det.cutsX.map((v) => v * scaled.scale - cropped.x);
        const cutsY = det.cutsY.map((v) => v * scaled.scale - cropped.y);
        packed = twoStagePackGrid(cropped.data, cropped.w, cropped.h, det.cols, det.rows, {
          cutsX,
          cutsY,
        });
        cols = det.cols;
        rows = det.rows;
        method = "detect";
      }
    } catch {
      // 检测失败：走目标格数兜底
    }
  }

  // 3) 目标格数兜底（服务端提示词尺寸优先，其次裁剪比例推导）
  if (!packed) {
    progress("packing_fallback");
    const targetCols = hasPromptTarget ? promptCols : Math.max(2, Math.floor(opts.targetCols));
    const targetRows = hasPromptTarget ? promptRows : Math.max(2, Math.floor(opts.targetRows));
    const native = await loadScaledImageData(imageUrl, 2048);
    packed = packAiCanvas(native.data, native.w, native.h, targetCols, targetRows).rgba;
    cols = targetCols;
    rows = targetRows;
    method = "target";
  }

  progress("mapping_colors");
  const rawCells = await extractCellColorsFromPacked(packed, cols, rows);
  await yieldFrame();

  progress("cleaning");
  const lowFreq = mergeLowFreqBeadColors(rawCells, { softDeltaE: 4 });
  const smooth = flattenSmoothBackground(lowFreq.cells);
  const den = denoisePatternCells(smooth.cells, { strength: "standard" });

  return {
    pixels: cellsToPixels(colorLimit ? limitAiPalette(den.cells, colorLimit) : den.cells, cols, rows),
    cols,
    rows,
    method,
  };
}
