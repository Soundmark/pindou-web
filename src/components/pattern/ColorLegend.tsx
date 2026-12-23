"use client";

import { useMemo } from "react";
import { useTranslations } from "next-intl";
import { BEAD_PALETTE } from "@/utils/beadColors";

interface ColorLegendProps {
  pixels: number[][];
  highlightedColorId: number | null;
  onHighlightColor: (colorId: number | null) => void;
  /** wrap：换行列表；strip：全屏底部单行滚动条；panel：lg 右栏卡片（<lg 同 wrap） */
  orientation?: "wrap" | "strip" | "panel";
}

export function ColorLegend({
  pixels,
  highlightedColorId,
  onHighlightColor,
  orientation = "wrap",
}: ColorLegendProps) {
  const t = useTranslations("legend");
  const isStrip = orientation === "strip";
  const isPanel = orientation === "panel";
  const stats = useMemo(() => {
    const countMap = new Map<number, number>();
    let total = 0;
    for (let y = 0; y < pixels.length; y++) {
      for (let x = 0; x < pixels[y].length; x++) {
        const colorId = pixels[y][x];
        if (colorId < 0) continue; // 空格子不计入统计
        countMap.set(colorId, (countMap.get(colorId) || 0) + 1);
        total++;
      }
    }
    const entries = Array.from(countMap.entries())
      .map(([colorId, count]) => {
        const color = BEAD_PALETTE[colorId];
        return { colorId, count, color };
      })
      .filter((e) => e.color)
      .sort((a, b) => b.count - a.count);
    return { entries, total };
  }, [pixels]);

  if (stats.entries.length === 0) return null;

  const bold = (chunks: React.ReactNode) => (
    <span className="font-semibold text-text-primary">{chunks}</span>
  );

  return (
    <div
      className={
        isStrip
          ? "w-full shrink-0 border-t-[3px] border-clay-border bg-card-bg"
          : isPanel
            ? "w-full lg:flex lg:h-full lg:min-h-0 lg:w-80 lg:shrink-0 lg:flex-col lg:overflow-hidden lg:rounded-3xl lg:border-[3px] lg:border-clay-border lg:bg-card-bg lg:shadow-card"
            : "w-full"
      }
    >
      {!isStrip && (
        <p
          className={
            isPanel
              ? "mb-3 text-sm text-text-secondary lg:mb-0 lg:shrink-0 lg:border-b-[3px] lg:border-clay-border lg:px-4 lg:py-3 lg:text-xs"
              : "mb-3 text-sm text-text-secondary"
          }
        >
          {t.rich("stats", {
            total: stats.total,
            colors: stats.entries.length,
            b: bold,
          })}
        </p>
      )}
      <div
        className={
          isStrip
            ? "flex gap-2 overflow-x-auto px-3 py-2 overscroll-x-contain"
            : isPanel
              ? "flex flex-wrap gap-2 lg:min-h-0 lg:flex-1 lg:flex-col lg:flex-nowrap lg:gap-1.5 lg:overflow-y-auto lg:overscroll-contain lg:p-3"
              : "flex flex-wrap gap-2"
        }
      >
        {stats.entries.map(({ colorId, count, color }) => {
          const isActive = highlightedColorId === colorId;
          return (
            <button
              key={colorId}
              onClick={() =>
                onHighlightColor(isActive ? null : colorId)
              }
              className={`flex shrink-0 clay-press items-center gap-1.5 rounded-full border-[3px] px-3 py-1.5 text-sm min-h-11 ${
                isPanel ? "lg:w-full lg:justify-start lg:rounded-2xl lg:scale-100 lg:py-2" : ""
              } ${
                isActive
                  ? "border-primary/30 bg-primary/15 shadow-sm scale-105"
                  : "border-clay-border bg-surface shadow-button-secondary"
              }`}
              aria-label={
                isActive
                  ? t("clearHighlightAria", { name: color?.name })
                  : t("highlightAria", { name: color?.name })
              }
            >
              <span
                className={`inline-block h-4 w-4 rounded-sm border border-gray-200 shrink-0 ${
                  isPanel ? "lg:h-5 lg:w-5" : ""
                }`}
                style={{ backgroundColor: color?.hex ?? "#fff" }}
              />
              <span
                className={`font-mono text-xs font-medium ${
                  isActive ? "text-primary-strong" : "text-text-primary"
                }`}
              >
                {color?.id}
              </span>
              <span className={`text-xs text-text-muted ${isPanel ? "lg:ml-auto" : ""}`}>
                ×{count}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}