"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { fetchAiStyles } from "@/services/aiService";
import {
  Box,
  Check,
  ChevronDown,
  Mountain,
  PawPrint,
  Smile,
  Sparkles,
  UserRound,
} from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { WandIcon } from "@/components/editor/icons";
import {
  AI_DEFAULT_MODEL,
  AI_MODEL_OPTIONS,
  SIZE_OPTIONS,
  STYLE_OPTIONS,
  type AiModel,
  type AiPatternSize,
  type AiStyleOption,
  type AiStyleType,
} from "@/utils/aiConfig";

const STYLE_ICONS = new Map([
  ["person", UserRound],
  ["bear", Smile],
  ["paw", PawPrint],
  ["brick", Box],
  ["mountain", Mountain],
  ["sparkle", Sparkles],
]);

// 服务端可以随时替换或改名。仅翻译已知的 ID 和名称组合。
const STYLE_TRANSLATIONS = [
  ["hero_chibi", "Q版特摄英雄", "styleHeroChibi"],
  ["cute_pet", "萌系宠物", "styleCutePet"],
  ["mini_pet_patch", "迷你宠物绣章", "styleMiniPetPatch"],
  ["teacup_pet", "杯杯萌宠", "styleTeacupPet"],
  ["block_critter", "方块小生物", "styleBlockCritter"],
  ["couple_pets", "情侣与宠物", "styleCouplePets"],
] as const;

interface AiGeneratePanelProps {
  generating: boolean;
  stageText: string;
  errorText: string | null;
  remaining: number | null;
  authenticated: boolean;
  onBack: () => void;
  onSignIn: () => void;
  onGenerate: (opts: {
    style: AiStyleType;
    size: AiPatternSize;
    customPrompt: string;
    model: AiModel;
  }) => void;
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
  const locale = useLocale();
  const [mode, setMode] = useState<"style" | "prompt">("style");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [keyword, setKeyword] = useState("");
  const [size, setSize] = useState<AiPatternSize>("small");
  const [model, setModel] = useState<AiModel>(AI_DEFAULT_MODEL);
  const [prompt, setPrompt] = useState("");

  const { data, isError, isFetching, refetch } = useQuery<AiStyleOption[]>({
    queryKey: ["ai", "styles"],
    queryFn: ({ signal }) => fetchAiStyles(signal),
    enabled: authenticated,
    // 服务端清单可热更新，每次打开面板重新读取。
    gcTime: 0,
    retry: false,
  });

  const builtins = STYLE_OPTIONS.map(({ value, icon, labelKey, descKey }) => ({
    value, icon, label: t(labelKey), description: t(descKey),
  }));
  const styles: AiStyleOption[] = data?.map((item: AiStyleOption) => {
    if (locale !== "en") return item;
    const builtin = builtins.find((opt) => opt.value === item.value);
    if (builtin) return builtin;
    const key = STYLE_TRANSLATIONS.find(
      ([value, label]) => value === item.value && label === item.label
    )?.[2];
    return key ? { ...item, label: t(key), description: t(`${key}Desc`) } : item;
  }) ?? builtins;

  const searchable = styles.length > 8;
  const search = searchable ? keyword.trim().toLowerCase() : "";
  const filtered = search
    ? styles.filter((item) => (item.label + item.description).toLowerCase().includes(search))
    : styles;
  const selected = styles.find((item) => item.value === selectedId) ?? styles[0];
  const selectedModel = AI_MODEL_OPTIONS.find((opt) => opt.value === model) ?? AI_MODEL_OPTIONS[0];
  const isPromptMode = mode === "prompt";
  const visibleSelection = filtered.includes(selected);
  const quotaBlocked = typeof remaining === "number" && remaining <= 0;
  const canGenerate = !generating && authenticated && !quotaBlocked &&
    (isPromptMode ? !!prompt.trim() : visibleSelection && !isFetching);

  const generateLabel = isPromptMode
    ? t("generate")
    : visibleSelection
      ? t("generateStyle", { name: selected.label })
      : t("chooseStyle");

  return (
    <div className="flex flex-col items-center gap-3 sm:gap-4">
      <div className="w-full max-w-lg space-y-3 sm:space-y-4">
        <div className="flex flex-wrap items-center justify-center gap-2 text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-full border-[3px] border-primary-light bg-primary/15 text-primary-strong">
            <WandIcon className="h-5 w-5" />
          </span>
          <h2 className="font-heading text-lg font-bold text-text-primary">{t("title")}</h2>
          {authenticated && typeof remaining === "number" && (
            <p
              className={`rounded-full border-2 px-3 py-1.5 text-center text-xs font-semibold ${
                quotaBlocked
                  ? "border-coral bg-coral/20 text-primary-strong"
                  : "border-clay-border bg-surface text-text-secondary shadow-inset"
              }`}
            >
              {quotaBlocked ? t("noQuota") : t("remaining", { count: remaining })}
            </p>
          )}
        </div>
        {!authenticated && (
          <div className="rounded-2xl border-[3px] border-clay-border bg-surface p-4 text-center shadow-inset">
            <p className="text-sm text-text-secondary">{t("signInHint")}</p>
            <Button className="mt-3" onClick={onSignIn}>
              {tc("signIn")}
            </Button>
          </div>
        )}

        <div role="group" aria-label={t("modeLabel")} className="flex gap-1 rounded-2xl bg-gray-100 p-1 shadow-inset">
          {(["style", "prompt"] as const).map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={mode === key}
              disabled={generating}
              onClick={() => setMode(key)}
              className={`min-h-11 flex-1 rounded-xl px-2 text-sm font-bold ${
                mode === key ? "bg-surface text-primary-strong shadow-sm" : "text-text-secondary"
              }`}
            >
              {key === "style" ? t("styleLabel") : t("promptMode")}
            </button>
          ))}
        </div>

        {isPromptMode ? (
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-semibold text-text-primary">{t("promptLabel")}</span>
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              maxLength={500}
              rows={4}
              disabled={generating}
              placeholder={t("promptPlaceholder")}
              className="rounded-2xl border-[3px] border-clay-border bg-surface px-4 py-3 text-base text-text-primary shadow-inset outline-none transition-colors focus:border-primary disabled:opacity-60"
            />
            <span className="text-xs text-text-secondary">{t("promptHint")}</span>
          </label>
        ) : (
          <fieldset disabled={generating} className="min-w-0 disabled:opacity-60">
            <legend className="sr-only">{t("styleLabel")}</legend>
            {searchable && (
              <input
                type="search"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder={t("searchStyles")}
                aria-label={t("searchStyles")}
                className="mb-2 min-h-11 w-full rounded-2xl border-2 border-clay-border bg-surface px-3 text-base"
              />
            )}
            {isFetching && <p role="status" className="mb-2 text-sm text-text-secondary">{t("loadingStyles")}</p>}
            {isError && !isFetching && (
              <button
                type="button"
                onClick={() => void refetch()}
                className="min-h-11 text-sm font-semibold text-primary-strong underline"
              >
                {t("retryStyles")}
              </button>
            )}
            <div
              className={`divide-y divide-clay-border overflow-y-auto rounded-2xl border-2 border-clay-border bg-surface shadow-card ${
                searchable ? "max-h-[32dvh]" : "max-h-[38dvh]"
              }`}
            >
              {filtered.map((opt) => {
                const active = selected.value === opt.value;
                const Icon = STYLE_ICONS.get(opt.icon ?? "") ?? Sparkles;
                return (
                  <label
                    key={opt.value}
                    className={`flex min-h-14 cursor-pointer items-center gap-3 px-3 py-2 has-focus-visible:ring-2 has-focus-visible:ring-inset has-focus-visible:ring-primary-strong ${
                      active ? "bg-primary/15" : "hover:bg-gray-50"
                    }`}
                  >
                    <input
                      type="radio"
                      name="ai-style"
                      value={opt.value}
                      checked={active}
                      onChange={() => setSelectedId(opt.value)}
                      className="sr-only"
                    />
                    <Icon aria-hidden className="size-5 shrink-0 text-primary-strong" />
                    <span className="min-w-0 flex-1 wrap-anywhere">
                      <span className="block text-sm font-bold">{opt.label}</span>
                      <span className="block text-xs text-text-secondary">{opt.description}</span>
                    </span>
                    <span
                      aria-hidden
                      className={`flex size-5 shrink-0 items-center justify-center rounded-full border-2 ${
                        active ? "border-primary-strong bg-primary-strong text-white" : "border-clay-border-strong"
                      }`}
                    >
                      {active && <Check className="size-3.5" strokeWidth={3} />}
                    </span>
                  </label>
                );
              })}
              {!filtered.length && (
                <p role="status" className="p-4 text-center text-sm text-text-secondary">{t("noMatches")}</p>
              )}
            </div>
          </fieldset>
        )}

        {/* Model */}
        <div>
          <div className="mb-2 flex items-center gap-2">
            <label htmlFor="ai-model" className="text-sm font-semibold text-text-primary">
              {t("modelLabel")}
            </label>
            {selectedModel.isDefault && (
              <span className="rounded-full border-2 border-clay-border bg-surface px-2 py-0.5 text-xs font-semibold text-text-secondary">
                {t("modelDefaultBadge")}
              </span>
            )}
          </div>
          <div className="relative">
            <select
              id="ai-model"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              disabled={generating}
              className="min-h-11 w-full appearance-none rounded-2xl border-[3px] border-clay-border bg-surface px-4 pr-11 text-sm font-semibold text-text-primary shadow-inset outline-none transition-colors focus:border-primary disabled:opacity-60"
            >
              {AI_MODEL_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(opt.labelKey)}
                  {opt.isDefault ? ` · ${t("modelDefaultBadge")}` : ""}
                </option>
              ))}
            </select>
            <ChevronDown
              aria-hidden
              className="pointer-events-none absolute top-1/2 right-4 size-5 -translate-y-1/2 text-text-secondary"
            />
          </div>
          <p className="mt-2 text-xs text-text-secondary">{t(selectedModel.descKey)}</p>
        </div>

        {/* Sizes */}
        <div>
          <p className="mb-2 text-sm font-semibold text-text-primary">{t("sizeLabel")}</p>
          <div className="flex gap-2">
            {SIZE_OPTIONS.map((opt) => {
              const active = size === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={active}
                  disabled={generating}
                  onClick={() => setSize(opt.value)}
                  className={`min-h-11 flex-1 rounded-2xl border-[3px] px-1 py-1.5 text-center transition-[transform,box-shadow,background-color] duration-150 disabled:opacity-60 ${
                    active
                      ? "border-primary-light bg-primary text-primary-ink shadow-button"
                      : "border-clay-border bg-surface text-text-secondary shadow-button-secondary active:translate-y-1 active:shadow-button-secondary-pressed"
                  }`}
                >
                  <span className="block text-sm font-bold">{t(opt.labelKey)}</span>
                  <span className="block text-xs">{t("approxGrid", { count: opt.defaultGrid })}</span>
                </button>
              );
            })}
          </div>
          <p className="mt-2 text-xs text-text-secondary">{t("sizeHint")}</p>
        </div>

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

      <div className="flex w-full max-w-lg justify-center gap-3">
        <Button variant="secondary" onClick={onBack} disabled={generating}>
          {tc("back")}
        </Button>
        <Button
          className="min-w-0 flex-1"
          onClick={() => onGenerate({
            style: isPromptMode ? "base" : selected.value,
            size,
            customPrompt: isPromptMode ? prompt.trim() : "",
            model: selectedModel.value,
          })}
          disabled={!canGenerate}
        >
          <span className="truncate">
            {generating ? t("generating") : generateLabel}
          </span>
        </Button>
      </div>
    </div>
  );
}
