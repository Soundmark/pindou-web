/**
 * Canvas 视口变换工具：裁剪、图纸查看与编辑共用的
 * 缩放/平移数学。坐标均为 stage（canvas CSS 像素）坐标。
 */

export interface View {
  scale: number;
  offsetX: number;
  offsetY: number;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function fitViewFor(
  stage: { w: number; h: number },
  imgW: number,
  imgH: number
): View {
  const scale = Math.min(stage.w / imgW, stage.h / imgH);
  return {
    scale,
    offsetX: (stage.w - imgW * scale) / 2,
    offsetY: (stage.h - imgH * scale) / 2,
  };
}

/** 以 anchor 为锚点缩放（锚点对应的场景点保持不动）。 */
export function zoomAt(anchor: { x: number; y: number }, view: View, newScale: number): View {
  const ratio = newScale / view.scale;
  return {
    scale: newScale,
    offsetX: anchor.x - (anchor.x - view.offsetX) * ratio,
    offsetY: anchor.y - (anchor.y - view.offsetY) * ratio,
  };
}

export function getStagePoint(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number
): { x: number; y: number } {
  const rect = canvas.getBoundingClientRect();
  return { x: clientX - rect.left, y: clientY - rect.top };
}

type Point = { x: number; y: number };

/** 小图纸适应窗口时可能已超过 40px/格，仍需留出放大空间。 */
export function zoomPatternAt(view: View, anchor: Point, factor: number, fitScale: number): View {
  const min = Math.min(view.scale, fitScale * 0.5);
  const max = Math.max(view.scale, 40, fitScale * 4);
  const scale = clamp(view.scale * factor, min, max);
  return scale === view.scale ? view : zoomAt(anchor, view, scale);
}

/** 每次 pointermove 只更新一根手指，另一根在这一帧保持不动。 */
export function pinchPattern(
  view: View,
  previous: Point,
  current: Point,
  other: Point,
  fitScale: number
): View {
  const before = Math.hypot(previous.x - other.x, previous.y - other.y);
  const after = Math.hypot(current.x - other.x, current.y - other.y);
  const factor = before > 0 && after > 0 ? after / before : 1;
  const anchor = { x: (previous.x + other.x) / 2, y: (previous.y + other.y) / 2 };
  const next = zoomPatternAt(view, anchor, factor, fitScale);
  return {
    scale: next.scale,
    offsetX: next.offsetX + (current.x - previous.x) / 2,
    offsetY: next.offsetY + (current.y - previous.y) / 2,
  };
}
