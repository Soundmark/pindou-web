"use client";

import { ChevronRight } from "lucide-react";
import { useTranslations } from "next-intl";
import { GridSquareIcon, LayersIcon, PhotoIcon, WandIcon } from "@/components/editor/icons";

export type CreateMode = "convert" | "underlay" | "blank" | "ai";

interface ModeSelectorProps {
  onSelectMode: (mode: CreateMode) => void;
}

export function ModeSelector({ onSelectMode }: ModeSelectorProps) {
  const t = useTranslations("create");

  const modes: {
    key: CreateMode;
    title: string;
    desc: string;
    Icon: React.ComponentType<{ className?: string }>;
  }[] = [
    { key: "convert", title: t("modeConvertTitle"), desc: t("modeConvertDesc"), Icon: PhotoIcon },
    { key: "underlay", title: t("modeUnderlayTitle"), desc: t("modeUnderlayDesc"), Icon: LayersIcon },
    { key: "blank", title: t("modeBlankTitle"), desc: t("modeBlankDesc"), Icon: GridSquareIcon },
    { key: "ai", title: t("modeAiTitle"), desc: t("modeAiDesc"), Icon: WandIcon },
  ];

  return (
    <div className="w-full">
      <p className="mb-4 text-center text-base sm:mb-6 sm:text-lg font-semibold text-text-primary">{t("modeTitle")}</p>
      <div className="grid gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-4">
        {modes.map(({ key, title, desc, Icon }) => (
          <button
            key={key}
            type="button"
            onClick={() => onSelectMode(key)}
            className="clay-press flex min-h-11 items-center sm:flex-col gap-3 rounded-2xl border-[3px] border-clay-border bg-card-bg p-3 text-left sm:p-6 sm:text-center shadow-card transition-[transform,box-shadow,border-color] duration-150 hover:border-clay-border-strong active:translate-y-1 active:shadow-button-secondary-pressed"
          >
            <span className="flex size-12 shrink-0 items-center sm:size-14 justify-center rounded-full border-[3px] border-primary-light bg-primary/15 text-primary-strong">
              <Icon className="h-7 w-7" />
            </span>
            <span className="flex flex-1 flex-col gap-1 sm:gap-3">
              <span className="font-heading text-base font-bold text-text-primary">{title}</span>
              <span className="text-sm text-text-secondary">{desc}</span>
            </span>
            <ChevronRight aria-hidden className="size-5 shrink-0 text-text-secondary sm:hidden" />
          </button>
        ))}
      </div>
    </div>
  );
}
