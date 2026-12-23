"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { WandIcon } from "@/components/editor/icons";
import { SIZE_OPTIONS, STYLE_OPTIONS, type AiPatternSize, type AiStyleType } from "@/utils/aiConfig";

const STYLES = STYLE_OPTIONS;
const SIZES = SIZE_OPTIONS.map((o) => ({ ...o, grid: o.defaultGrid }));

interface AiGeneratePanelProps {
  generating: boolean;
  stageText: string;
  errorText: string | null;
  remaining: number | null;
  authenticated: boolean;
  onBack: () => void;
  onSignIn: () => void;
  onGenerate: (opts: { style: AiStyleType; size: AiPatternSize; customPrompt: string }) => void;
}

export function AiGeneratePanel({
  generating,
  stageText,
  errorText,
  remaining,
  authenticated,
  onBack,
  onSignIn,
  onGenerate,
}: AiGeneratePanelProps) {
  const t = useTranslations("ai");
  const tc = useTranslations("common");
  // 默认选 STYLE_OPTIONS 第一项 + small（与 pindou 的 CreatePatternPopup 一致）
  const [style, setStyle] = useState<AiStyleType>(STYLE_OPTIONS[0].value);
  const [size, setSize] = useState<AiPatternSize>("small");
  const [prompt, setPrompt] = useState("");

  const quotaBlocked = typeof remaining === "number" && remaining <= 0;
  const canGenerate = !generating && authenticated && !quotaBlocked;

  return (
    <div className="flex flex-col items-center gap-6">
      <div className="w-full max-w-lg space-y-6">
        {/* Header */}
        <div className="flex items-center justify-center gap-2 text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-full border-[3px] border-primary-light bg-primary/15 text-primary-strong">
            <WandIcon className="h-5 w-5" />
          </span>
          <h2 className="font-heading text-lg font-bold text-text-primary">{t("title")}</h2>
        </div>

        {/* Quota / sign-in hint */}
        {authenticated ? (
          typeof remaining === "number" && (
            <p
              className={`rounded-full border-[3px] px-4 py-2 text-center text-sm font-semibold ${
                quotaBlocked
                  ? "border-coral bg-coral/20 text-primary-strong"
                  : "border-clay-border bg-surface text-text-secondary shadow-inset"
              }`}
            >
              {quotaBlocked ? t("noQuota") : t("remaining", { count: remaining })}
            </p>
          )
        ) : (
          <div className="rounded-2xl border-[3px] border-clay-border bg-surface p-4 text-center shadow-inset">
            <p className="text-sm text-text-secondary">{t("signInHint")}</p>
            <Button className="mt-3" onClick={onSignIn}>
              {tc("signIn")}
            </Button>
          </div>
        )}

        {/* Styles */}
        <div>
          <p className="mb-2 text-sm font-semibold text-text-primary">{t("styleLabel")}</p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {STYLES.map((opt) => {
              const active = style === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={active}
                  disabled={generating}
                  onClick={() => setStyle(opt.value)}
                  className={`min-h-11 rounded-2xl border-[3px] px-3 py-2 text-left transition-[transform,box-shadow,background-color] duration-150 disabled:opacity-60 ${
                    active
                      ? "border-primary-light bg-primary text-primary-ink shadow-button"
                      : "border-clay-border bg-surface text-text-secondary shadow-button-secondary active:translate-y-1 active:shadow-button-secondary-pressed"
                  }`}
                >
                  <span className="block text-sm font-bold">{t(opt.labelKey)}</span>
                  <span className={`block text-xs ${active ? "text-primary-ink/80" : "text-text-muted"}`}>
                    {t(opt.descKey)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Sizes */}
        <div>
          <p className="mb-2 text-sm font-semibold text-text-primary">{t("sizeLabel")}</p>
          <div className="flex flex-col gap-2 sm:flex-row">
            {SIZES.map((opt) => {
              const active = size === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={active}
                  disabled={generating}
                  onClick={() => setSize(opt.value)}
                  className={`min-h-11 flex-1 rounded-full border-[3px] px-4 py-2 text-center transition-[transform,box-shadow,background-color] duration-150 disabled:opacity-60 ${
                    active
                      ? "border-primary-light bg-primary text-primary-ink shadow-button"
                      : "border-clay-border bg-surface text-text-secondary shadow-button-secondary active:translate-y-1 active:shadow-button-secondary-pressed"
                  }`}
                >
                  <span className="block text-sm font-semibold">
                    {t(opt.labelKey)} · {t("approxGrid", { count: opt.grid })}
                  </span>
                </button>
              );
            })}
          </div>
          <p className="mt-2 text-xs text-text-muted">{t("sizeHint")}</p>
        </div>

        {/* Custom prompt */}
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-semibold text-text-primary">{t("promptLabel")}</span>
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            maxLength={500}
            rows={3}
            disabled={generating}
            placeholder={t("promptPlaceholder")}
            className="rounded-2xl border-[3px] border-clay-border bg-surface px-4 py-3 text-sm text-text-primary shadow-inset outline-none transition-colors focus:border-primary disabled:opacity-60"
          />
          <span className="text-xs text-text-muted">{t("promptHint")}</span>
        </label>

        {errorText && (
          <p
            role="alert"
            className="rounded-2xl border-[3px] border-coral bg-coral/20 px-4 py-2 text-center text-sm font-semibold text-primary-strong"
          >
            {errorText}
          </p>
        )}

        {generating && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center justify-center gap-3 rounded-2xl border-[3px] border-clay-border bg-surface px-4 py-3 shadow-inset"
          >
            <Spinner className="h-5 w-5" />
            <span className="text-sm font-semibold text-text-secondary">{stageText}</span>
          </div>
        )}
      </div>

      <div className="flex flex-wrap justify-center gap-3">
        <Button variant="secondary" onClick={onBack} disabled={generating}>
          {tc("back")}
        </Button>
        <Button
          onClick={() => onGenerate({ style, size, customPrompt: prompt.trim() })}
          disabled={!canGenerate}
        >
          {generating ? t("generating") : t("generate")}
        </Button>
      </div>
    </div>
  );
}
