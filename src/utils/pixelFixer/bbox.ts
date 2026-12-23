/**
 * 内容边界框（content bbox）：定位图片中非空白像素的外接矩形。
 *
 * 用于像素网格检测前的边距裁剪：AI 像素画/图纸常带透明或纯白边距，
 * 若直接全图检测，`cols = 整图宽/step` 会把空白边距也数成格子（渲染为白格）。
 * 检测前先裁到内容 bbox，网格数与相位都只针对内容计算。
 *
 * 空白判定：alpha < alphaThresh（透明）或 r,g,b 均 ≥ whiteThresh（近纯白）。
 * 注意：白色珠子与纯白边距在颜色上不可分，这里沿用代码库"白 ≈ 透明背景"
 * 的约定（见 colorQuantization.ts 排除 H02），只裁外缘空白，内部保留。
 *
 * 零外部依赖（无 Taro/React），可在回归脚本的独立 tsconfig 下编译。
 */

export interface BBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ContentBBoxOptions {
  /** alpha 低于此值视为空白（默认 128） */
  alphaThresh?: number;
  /** r,g,b 均不低于此值视为近纯白空白（默认 248） */
  whiteThresh?: number;
  /** bbox 覆盖超过此比例的图片视为无有效边距，返回 null（默认 0.95） */
  minCoverRatio?: number;
}

export function contentBBox(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  opts?: ContentBBoxOptions,
): BBox | null {
  const alphaThresh = opts?.alphaThresh ?? 128;
  const whiteThresh = opts?.whiteThresh ?? 248;
  const minCoverRatio = opts?.minCoverRatio ?? 0.95;

  let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
  let content = 0;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const a = rgba[i + 3];
      if (a < alphaThresh) continue;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      if (r >= whiteThresh && g >= whiteThresh && b >= whiteThresh) continue;
      content++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (content === 0 || maxX < 0) return null;
  const area = (maxX - minX + 1) * (maxY - minY + 1);
  if (area >= minCoverRatio * w * h) return null; // 覆盖近整图，无有效边距可裁

  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}
