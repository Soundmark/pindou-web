"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Spinner } from "@/components/ui/Spinner";
import { PatternViewControls } from "@/components/pattern/PatternViewControls";
import { BEAD_PALETTE } from "@/utils/beadColors";
import {
  CANVAS_THEME,
  getLabelColor,
  getLabelFontPx,
  LABEL_RASTER_MIN_PX,
} from "@/utils/canvasTheme";
import { fitViewFor, getStagePoint, pinchPattern, zoomPatternAt, type View } from "@/utils/canvasView";

interface PatternCanvasProps {
  pixels: number[][];
  highlightedColorId?: number | null;
  /** 全屏覆盖层形态：画布区撑满剩余高度（替代 aspect-4/3 卡片） */
  fullscreen?: boolean;
  /** 传入后在缩放按钮行末尾显示全屏切换钮 */
  onToggleFullscreen?: () => void;
  /** lg 宽屏三栏工作区：左侧竖排工具栏 + 画布撑满剩余空间 */
  workspace?: boolean;
}

const GRID_LINE_MIN_PX = 4; // 跳过细网格线的最小格子屏幕尺寸
const GRID_LINE_BOLD_MIN_PX = 3; // 每5格粗线的最小格子屏幕尺寸（比细线略低，3px 仍可辨）

/**
 * 已发布图纸的只读查看器：滚轮缩放、拖动平移、双指捏合，
 * 视口数学与编辑器共用 canvasView.ts。
 */
export function PatternCanvas({
  pixels,
  highlightedColorId = null,
  fullscreen = false,
  onToggleFullscreen,
  workspace = false,
}: PatternCanvasProps) {
  const t = useTranslations("editor");
  const [showLabels, setShowLabels] = useState(true);
  const isRail = workspace && !fullscreen;
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const panRef = useRef<{ x: number; y: number; view: View } | null>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const rafRef = useRef<number | null>(null);

  const gridWidth = pixels[0]?.length ?? 0;
  const gridHeight = pixels.length;

  const [stage, setStage] = useState<{ w: number; h: number } | null>(null);
  const [view, setView] = useState<View>({ scale: 1, offsetX: 0, offsetY: 0 });
  const [hasUserZoomed, setHasUserZoomed] = useState(false);
  const [initKey, setInitKey] = useState<string | null>(null);

  const fitScale = useMemo(
    () =>
      stage && gridWidth > 0 && gridHeight > 0
        ? Math.min(stage.w / gridWidth, stage.h / gridHeight)
        : 1,
    [stage, gridWidth, gridHeight]
  );
  const percent = Math.round((view.scale / fitScale) * 100);

  // stage 与网格就绪且用户尚未缩放时，渲染期对齐视图（首帧不闪）
  if (stage && !hasUserZoomed && gridWidth > 0 && gridHeight > 0) {
    const key = `${stage.w}x${stage.h}/${gridWidth}x${gridHeight}`;
    if (initKey !== key) {
      setInitKey(key);
      setView(fitViewFor(stage, gridWidth, gridHeight));
    }
  }
  const viewReady = initKey !== null;

  // 测量舞台尺寸
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const { width, height } = entries[0].contentRect;
      if (width > 0 && height > 0) setStage({ w: width, h: height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || !stage) return;
    const dpr = window.devicePixelRatio || 1;
    const W = stage.w;
    const H = stage.h;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, W, H);

    const cs = view.scale; // 每格屏幕像素
    const gx = view.offsetX;
    const gy = view.offsetY;
    const isHighlighting = highlightedColorId !== null;

    // 视口裁剪：只遍历与舞台相交的格子
    const x0 = Math.max(0, Math.floor((0 - gx) / cs));
    const x1 = Math.min(gridWidth - 1, Math.ceil((W - gx) / cs));
    const y0 = Math.max(0, Math.floor((0 - gy) / cs));
    const y1 = Math.min(gridHeight - 1, Math.ceil((H - gy) / cs));

    // 色号常显：只有格子小于光栅化下限（文字不可见）时才跳过
    const drawLabels = showLabels && cs >= LABEL_RASTER_MIN_PX;
    if (drawLabels) {
      ctx.font = `${getLabelFontPx(cs)}px monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
    }

    for (let y = y0; y <= y1; y++) {
      const row = pixels[y];
      if (!row) continue;
      for (let x = x0; x <= x1; x++) {
        const id = row[x];
        const px = gx + x * cs;
        const py = gy + y * cs;
        if (id < 0) {
          // 空格子（不贴珠）：留白，不显示任何内容
          continue;
        }
        if (isHighlighting) ctx.globalAlpha = id === highlightedColorId ? 1 : 0.25;
        const color = BEAD_PALETTE[id];
        ctx.fillStyle = color?.hex ?? "#ffffff";
        ctx.fillRect(px, py, cs, cs);
        if (isHighlighting && id === highlightedColorId) {
          ctx.strokeStyle = CANVAS_THEME.highlight;
          ctx.lineWidth = 2;
          ctx.strokeRect(px + 1, py + 1, cs - 2, cs - 2);
        }
        if (drawLabels && color) {
          ctx.fillStyle = getLabelColor(color.hex);
          ctx.fillText(color.id, px + cs / 2, py + cs / 2);
        }
        // 标注画完再恢复透明度：高亮时其他色号随格子一起变淡
        ctx.globalAlpha = 1;
      }
    }

    // 细网格线
    if (cs >= GRID_LINE_MIN_PX) {
      ctx.strokeStyle = CANVAS_THEME.gridLine;
      ctx.lineWidth = 0.5;
      ctx.beginPath();
      for (let x = x0; x <= x1 + 1; x++) {
        const px = Math.round(gx + x * cs) + 0.5;
        ctx.moveTo(px, Math.max(0, gy));
        ctx.lineTo(px, Math.min(H, gy + gridHeight * cs));
      }
      for (let y = y0; y <= y1 + 1; y++) {
        const py = Math.round(gy + y * cs) + 0.5;
        ctx.moveTo(Math.max(0, gx), py);
        ctx.lineTo(Math.min(W, gx + gridWidth * cs), py);
      }
      ctx.stroke();
    }

    // 每 5 格粗网格线，对应实体拼豆板的定位筋
    if (cs >= GRID_LINE_BOLD_MIN_PX) {
      ctx.strokeStyle = CANVAS_THEME.gridLineStrong;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let x = x0 - (x0 % 5); x <= x1 + 1; x += 5) {
        const px = Math.round(gx + x * cs) + 0.5;
        ctx.moveTo(px, Math.max(0, gy));
        ctx.lineTo(px, Math.min(H, gy + gridHeight * cs));
      }
      for (let y = y0 - (y0 % 5); y <= y1 + 1; y += 5) {
        const py = Math.round(gy + y * cs) + 0.5;
        ctx.moveTo(Math.max(0, gx), py);
        ctx.lineTo(Math.min(W, gx + gridWidth * cs), py);
      }
      ctx.stroke();
    }
  }, [stage, view, gridWidth, gridHeight, pixels, highlightedColorId, showLabels]);

  const scheduleDraw = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      draw();
    });
  }, [draw]);

  // 任何视觉状态变化都经 rAF 合并重绘
  useEffect(() => {
    scheduleDraw();
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [scheduleDraw]);

  const applyZoomAt = useCallback(
    (factor: number, anchor: { x: number; y: number }) => {
      if (!stage) return;
      setHasUserZoomed(true);
      setView((v) => zoomPatternAt(v, anchor, factor, fitScale));
    },
    [stage, fitScale]
  );

  const zoomBy = useCallback(
    (factor: number) => {
      if (!stage) return;
      applyZoomAt(factor, { x: stage.w / 2, y: stage.h / 2 });
    },
    [stage, applyZoomAt]
  );

  const handleFit = useCallback(() => {
    setHasUserZoomed(false);
    setInitKey(null);
  }, []);

  // 进入/退出全屏都重新适应窗口（新容器尺寸下居中）
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 对 fullscreen prop 变化的命令式视图重置，渲染期替代会引入 set-state-in-render
    handleFit();
  }, [fullscreen, handleFit]);

  // 滚轮缩放。React 绑定的 wheel 是 passive，需原生绑定以 allow preventDefault；
  // ctrl+wheel 保留浏览器页面缩放。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !stage || !viewReady) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return;
      e.preventDefault();
      const p = getStagePoint(canvas, e.clientX, e.clientY);
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      applyZoomAt(Math.exp(-delta * 0.0015), p);
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [stage, viewReady, applyZoomAt]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || !stage || !viewReady) return;
    if (e.pointerType === "mouse") e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    const p = getStagePoint(canvas, e.clientX, e.clientY);
    pointersRef.current.set(e.pointerId, p);

    // 第二根手指落下 → 进入手势模式
    if (pointersRef.current.size === 2) {
      panRef.current = null;
      return;
    }
    if (pointersRef.current.size > 2) return;

    // 查看器只读：单指/鼠标拖动即平移
    panRef.current = { x: p.x, y: p.y, view: { ...view } };
    setHasUserZoomed(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || !stage) return;
    const p = getStagePoint(canvas, e.clientX, e.clientY);
    const pointers = pointersRef.current;
    const previous = pointers.get(e.pointerId);
    if (!previous) return;
    pointers.set(e.pointerId, p);

    // 在事件内取出坐标快照，避免 React 批量更新时读到后续事件的距离。
    if (pointers.size > 2) return;
    if (pointers.size === 2) {
      const [a, b] = pointers.values();
      const other = a === p ? b : a;
      setHasUserZoomed(true);
      setView((v) => pinchPattern(v, previous, p, other, fitScale));
      return;
    }

    if (panRef.current) {
      const start = panRef.current;
      setHasUserZoomed(true);
      setView({
        scale: start.view.scale,
        offsetX: start.view.offsetX + (p.x - start.x),
        offsetY: start.view.offsetY + (p.y - start.y),
      });
    }
  };

  const handlePointerEnd = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!pointersRef.current.delete(e.pointerId)) return;
    if (pointersRef.current.size === 0) {
      panRef.current = null;
      return;
    }
    // 双指松开一根 → 余指转平移
    if (pointersRef.current.size === 1) {
      const [only] = Array.from(pointersRef.current.values());
      panRef.current = { x: only.x, y: only.y, view: { ...view } };
    }
  };

  if (gridWidth === 0 || gridHeight === 0) return null;

  return (
    <div
      className={
        fullscreen
          ? "flex w-full min-h-0 flex-1 flex-col items-center gap-4 overflow-y-auto px-4 pb-3"
          : workspace
            ? "flex w-full flex-col items-center gap-4 lg:min-h-0 lg:flex-1 lg:flex-row lg:items-stretch lg:gap-3"
            : "flex w-full flex-col items-center gap-4"
      }
    >
      <div
        ref={containerRef}
        className={
          fullscreen
            ? "relative w-full flex-1 min-h-48 overflow-hidden rounded-3xl border-[3px] border-clay-border bg-surface shadow-card"
            : workspace
              ? "relative aspect-square sm:aspect-4/3 w-full max-w-120 overflow-hidden rounded-3xl border-[3px] border-clay-border bg-surface shadow-card lg:aspect-auto lg:max-w-none lg:min-h-0 lg:flex-1"
              : "relative aspect-square sm:aspect-4/3 w-full max-w-120 overflow-hidden rounded-3xl border-[3px] border-clay-border bg-surface shadow-card"
        }
      >
        {viewReady ? (
          <canvas
            ref={canvasRef}
            className="absolute inset-0 h-full w-full"
            style={{ cursor: "grab", touchAction: "none" }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerEnd}
            onPointerCancel={handlePointerEnd}
            onContextMenu={(e) => e.preventDefault()}
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center">
            <Spinner className="h-8 w-8" />
          </div>
        )}
      </div>

      <PatternViewControls
        percent={percent}
        zoomBy={zoomBy}
        handleFit={handleFit}
        showLabels={showLabels}
        onToggleLabels={() => setShowLabels((v) => !v)}
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
        isRail={isRail}
      />
      {!fullscreen && <p className="text-center text-xs text-text-secondary lg:hidden">{t("viewHelp")}</p>}
    </div>
  );
}
