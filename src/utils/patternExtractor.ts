/**
 * 从裁剪后的像素数据中提取每个格子的颜色
 *
 * 流程：
 * 1. 将裁剪区域按网格尺寸均分
 * 2. 对每个格子，取中心 60% 区域的中位数颜色
 * 3. 用 CIEDE2000（感知最精确）匹配到最近的珠子颜色
 * 4. 后处理合并 Delta E < 3 的极相似珠子颜色，消除 LUT 边界效应
 */

import { findNearestBeadColorFast, BEAD_PALETTE, getColorDistance } from "@/utils/beadColors";
import type { BeadColor } from "@/utils/beadColors";
import type { PatternCell } from "@/types/bead";
import { twoStagePackGrid } from "./gridDetection";

// 透明像素对应的"已擦除"珠子颜色（与橡皮擦逻辑一致）
const ERASED_BEAD_COLOR: BeadColor = {
  id: '__ERASED__',
  name: '已擦除',
  hex: '#FFFFFF',
  r: 255,
  g: 255,
  b: 255,
};

/**
 * 让出主线程一帧（分块让帧）。提取循环每若干行让一次，进度文案才有机会渲染；
 * 波浪动效已改纯 CSS（渲染层驱动，不依赖主线程让帧），保留让帧是让大网格
 * 提取的进度文字/其他 UI 有机会刷新（两阶段提取每格查 LUT 很快，主要开销
 * twoStagePack 单块 ~250ms，改动 pixelFixer 签名会破坏回归测试）。
 */
function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * 在裁剪像素数据中采样一个区域，取中位数 RGB
 *
 * @param data - 完整像素数据 (Uint8ClampedArray, RGBA)
 * @param imgWidth - 图片宽度（像素）
 * @param centerX - 采样中心 X
 * @param centerY - 采样中心 Y
 * @param radius - 采样半径
 */
function sampleRegionMedian(
  data: Uint8ClampedArray,
  imgWidth: number,
  centerX: number,
  centerY: number,
  radius: number
): { r: number; g: number; b: number } {
  const x0 = Math.max(0, Math.floor(centerX - radius));
  const y0 = Math.max(0, Math.floor(centerY - radius));
  const x1 = Math.min(imgWidth - 1, Math.ceil(centerX + radius));
  const y1 = Math.ceil(centerY + radius);

  // 收集所有像素的亮度值，按亮度排序取中位数
  type Rgb = { r: number; g: number; b: number; lum: number };
  const pixels: Rgb[] = [];

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const idx = (y * imgWidth + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      // BT.601 亮度
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      pixels.push({ r, g, b, lum });
    }
  }

  if (pixels.length === 0) {
    return { r: 255, g: 255, b: 255 };
  }

  // 按亮度排序后取中位数（比 RGB 逐个通道排序更鲁棒）
  pixels.sort((a, b) => a.lum - b.lum);
  const mid = pixels[Math.floor(pixels.length / 2)];

  return { r: mid.r, g: mid.g, b: mid.b };
}

/**
 * 在裁剪像素数据中采样中心单点 RGB（适用于像素画/小格子图）
 *
 * @param data - 完整像素数据 (Uint8ClampedArray, RGBA)
 * @param imgWidth - 图片宽度（像素）
 * @param centerX - 采样中心 X（整数坐标）
 * @param centerY - 采样中心 Y（整数坐标）
 */
function sampleRegionCenter(
  data: Uint8ClampedArray,
  imgWidth: number,
  centerX: number,
  centerY: number
): { r: number; g: number; b: number } {
  const x = Math.max(0, Math.min(imgWidth - 1, Math.round(centerX)));
  const y = Math.max(0, Math.round(centerY));
  const idx = (y * imgWidth + x) * 4;
  return { r: data[idx], g: data[idx + 1], b: data[idx + 2] };
}

/**
 * 合并视觉上几乎相同的珠子颜色（Delta E < threshold）
 * 解决 LUT 边界效应：同一物理颜色因微小 RGB 差异被匹配到不同但极相似的珠子颜色
 */
function mergeSimilarBeadResults(
  cells: PatternCell[]
): PatternCell[] {
  // 统计每种珠子颜色的出现次数
  const colorCounts = new Map<string, { bead: BeadColor; count: number }>();
  for (const cell of cells) {
    const id = cell.color.id;
    if (colorCounts.has(id)) {
      colorCounts.get(id)!.count++;
    } else {
      colorCounts.set(id, { bead: cell.color, count: 1 });
    }
  }

  const entries = Array.from(colorCounts.entries());
  const MERGE_THRESHOLD = 3; // Delta E < 3 视为同一颜色（人眼几乎无法区分）

  // 构建合并映射：低频颜色 -> 高频颜色
  const mergeMap = new Map<string, string>();
  for (const [id] of entries) mergeMap.set(id, id);

  // 按频率从高到低排序
  const sorted = [...entries].sort((a, b) => b[1].count - a[1].count);

  for (let i = 0; i < sorted.length; i++) {
    const [idA, infoA] = sorted[i];
    if (mergeMap.get(idA) !== idA) continue;

    for (let j = i + 1; j < sorted.length; j++) {
      const [idB] = sorted[j];
      if (mergeMap.get(idB) !== idB) continue;

      const dist = getColorDistance(infoA.bead, sorted[j][1].bead);
      if (dist < MERGE_THRESHOLD) {
        mergeMap.set(idB, idA);
      }
    }
  }

  // 应用合并映射
  return cells.map(cell => {
    const finalId = mergeMap.get(cell.color.id);
    if (finalId && finalId !== cell.color.id) {
      const merged = BEAD_PALETTE.find(c => c.id === finalId);
      if (merged) return { ...cell, color: merged };
    }
    return cell;
  });
}

/**
 * 从裁剪区域的像素数据中提取每个格子的颜色
 *
 * @param data - 裁剪区域的 RGBA 像素数据
 * @param cropWidth - 裁剪区域宽度（像素）
 * @param cropHeight - 裁剪区域高度（像素）
 * @param gridWidth - 网格宽度（格子数）
 * @param gridHeight - 网格高度（格子数）
 * @param onProgress - 进度回调（可选），用于大网格时显示进度
 * @returns PatternCell[] 数组
 */
export async function extractCellColors(
  data: Uint8ClampedArray,
  cropWidth: number,
  cropHeight: number,
  gridWidth: number,
  gridHeight: number,
  onProgress?: (current: number, total: number) => void
): Promise<PatternCell[]> {
  const cells: PatternCell[] = [];

  // 每个格子在裁剪区域中的像素尺寸
  const cellPixelW = cropWidth / gridWidth;
  const cellPixelH = cropHeight / gridHeight;

  // 像素画模式：每个格子像素很小（<=3px），禁用图像平滑后中心单点即为纯净原色
  const isPixelArtMode = cellPixelW <= 3 || cellPixelH <= 3;

  // 采样半径 = 格子像素尺寸的 30%（排除网格线干扰）
  const sampleRadiusW = cellPixelW * 0.3;
  const sampleRadiusH = cellPixelH * 0.3;
  const sampleRadius = Math.max(1, Math.min(sampleRadiusW, sampleRadiusH));

  const totalCells = gridWidth * gridHeight;

  for (let y = 0; y < gridHeight; y++) {
    for (let x = 0; x < gridWidth; x++) {
      // 格子中心在裁剪区域中的像素坐标
      const centerX = (x + 0.5) * cellPixelW;
      const centerY = (y + 0.5) * cellPixelH;

      let r: number, g: number, b: number;

      if (isPixelArtMode) {
        // 像素画模式：取中心单点像素（禁用图像平滑后颜色纯净）
        const result = sampleRegionCenter(
          data, cropWidth,
          Math.floor(centerX), Math.floor(centerY)
        );
        r = result.r;
        g = result.g;
        b = result.b;
      } else {
        // 普通模式：采样中心 60% 区域的中位数颜色，抗网格线/噪点
        const result = sampleRegionMedian(
          data, cropWidth,
          centerX, centerY,
          sampleRadius
        );
        r = result.r;
        g = result.g;
        b = result.b;
      }

      // 检查中心像素是否透明（PNG 透明区域不匹配珠子颜色，设为已擦除）
      const cx = Math.floor(centerX);
      const cy = Math.floor(centerY);
      const alphaIdx = (Math.min(cy, cropHeight - 1) * cropWidth + Math.min(cx, cropWidth - 1)) * 4 + 3;
      const alpha = data[alphaIdx];

      if (alpha < 128) {
        cells.push({ x, y, color: ERASED_BEAD_COLOR });
        continue;
      }

      // 用 CIEDE2000（感知最精确）匹配到最近的珠子颜色
      const beadColor = findNearestBeadColorFast(r, g, b, "ciede2000");

      cells.push({ x, y, color: beadColor });

      // 报告进度
      const current = y * gridWidth + x + 1;
      if (onProgress && current % 100 === 0) {
        onProgress(current, totalCells);
      }
    }
  }

  // 后处理：合并 Delta E < 3 的极相似珠子颜色，消除 LUT 边界效应
  return mergeSimilarBeadResults(cells);
}

async function mapGridToCells(
  grid: Uint8ClampedArray,
  gridWidth: number,
  gridHeight: number,
  onProgress?: (current: number, total: number) => void
): Promise<PatternCell[]> {
  const cells: PatternCell[] = [];
  for (let y = 0; y < gridHeight; y++) {
    for (let x = 0; x < gridWidth; x++) {
      const idx = (y * gridWidth + x) * 4;
      const r = grid[idx];
      const g = grid[idx + 1];
      const b = grid[idx + 2];
      const a = grid[idx + 3];

      if (a < 128) {
        cells.push({ x, y, color: ERASED_BEAD_COLOR });
      } else {
        const beadColor = findNearestBeadColorFast(r, g, b, "ciede2000");
        cells.push({ x, y, color: beadColor });
      }

      const current = y * gridWidth + x + 1;
      if (onProgress && current % 100 === 0) {
        onProgress(current, gridWidth * gridHeight);
      }
    }
    // 分块让帧：每若干行让一次主线程（小网格 30×30 只让 1~2 次，大网格 200×200 约 10 次）
    if (y % 20 === 19) {
      await yieldToMainThread();
    }
  }
  return cells;
}

/**
 * 已知格数路径的珠色映射：把已提取好的 RGBA 网格（knownGrid 的 exact/offset/lattice 结果）
 * 直接按 CIEDE2000 匹配到珠色并做相近色合并 —— 透明格、珠色匹配、合并沿用既有链路，
 * 不再重跑 twoStagePack。调用方需把「提取 RGB」与「最终珠色矩阵」分开保存，
 * 无损判定只针对前者。
 */
export async function extractCellColorsFromPacked(
  packed: Uint8ClampedArray,
  gridWidth: number,
  gridHeight: number,
  onProgress?: (current: number, total: number) => void
): Promise<PatternCell[]> {
  if (packed.length !== gridWidth * gridHeight * 4) {
    throw new Error(`[extractCellColorsFromPacked] 网格尺寸不匹配: ${packed.length} vs ${gridWidth}x${gridHeight}`);
  }
  const cells = await mapGridToCells(packed, gridWidth, gridHeight, onProgress);
  return mergeSimilarBeadResults(cells);
}

/**
 * 两阶段珠色提取（AI 像素画模式专用）
 *
 * 用 pixel-art-fixer 的 two_stage_pack 先把裁剪区域压缩到 (gridWidth, gridHeight)
 * 低分辨率网格（结构投票定归属 + 原始像素回溯定色），再逐格匹配珠子颜色。
 * 相比 extractCellColors 的中心区域中位数采样，对平色/有限色板的 AI 像素画
 * 边界更干净、颜色更准。
 *
 * @param data - 裁剪区域的 RGBA 像素数据
 * @param cropWidth - 裁剪区域宽度（像素）
 * @param cropHeight - 裁剪区域高度（像素）
 * @param gridWidth - 网格宽度（格子数）
 * @param gridHeight - 网格高度（格子数）
 * @param onProgress - 进度回调（可选）
 * @param opts.cutsX / opts.cutsY - 显式格线（长度 count+1，**裁剪区域局部坐标**）。
 *        来自 fitLattice 按图纸真实格距拟合 + 逐线吸附；给了就跳过 bestPhase
 *        （无需再猜相位），格线直接落在真实格边界上，避免 extent/格数 反推的累积漂移。
 * @param opts.packed - 已由 knownGrid 路径提取好的 RGBA 网格（cols×rows×4）；
 *        给了就直接做珠色映射，跳过 twoStagePack（无损快速路径/已知格数路径用）。
 * @returns PatternCell[] 数组
 */
export async function extractCellColorsTwoStage(
  data: Uint8ClampedArray,
  cropWidth: number,
  cropHeight: number,
  gridWidth: number,
  gridHeight: number,
  onProgress?: (current: number, total: number) => void,
  opts?: { cutsX?: number[]; cutsY?: number[]; packed?: Uint8ClampedArray }
): Promise<PatternCell[]> {
  let grid: Uint8ClampedArray;
  if (opts?.packed && opts.packed.length === gridWidth * gridHeight * 4) {
    // 已知格数路径：直接复用提取好的 RGBA 网格（跳过 twoStagePack）
    grid = opts.packed;
  } else {
    const cutsX = opts?.cutsX?.length === gridWidth + 1 ? opts.cutsX : undefined;
    const cutsY = opts?.cutsY?.length === gridHeight + 1 ? opts.cutsY : undefined;
    // 主线程打包（regenerate/readjustConfig 有 showLoading 遮罩，转换流的打包段
    // ~300ms 级阻塞可接受 —— 动效已改 CSS 渲染层动画，不受影响）
    grid = twoStagePackGrid(data, cropWidth, cropHeight, gridWidth, gridHeight, { cutsX, cutsY });
  }
  const cells = await mapGridToCells(grid, gridWidth, gridHeight, onProgress);
  return mergeSimilarBeadResults(cells);
}
