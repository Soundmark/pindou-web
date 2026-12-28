"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useAuth, useSession } from "@/providers/AuthProvider";
import { useRouter } from "@/i18n/navigation";
import { ImageUploader } from "@/components/upload/ImageUploader";
import { CropPreview } from "@/components/upload/CropPreview";
import { GridConfig } from "@/components/upload/GridConfig";
import { PatternEditor } from "@/components/editor/PatternEditor";
import { ModeSelector, type CreateMode } from "@/components/create/ModeSelector";
import { AiGeneratePanel } from "@/components/create/AiGeneratePanel";
import { ColorLegend } from "@/components/pattern/ColorLegend";
import { PublishForm, type PublishPayload } from "@/components/upload/PublishForm";
import { SaveDraftDialog } from "@/components/upload/SaveDraftDialog";
import { Button } from "@/components/ui/Button";
import { useCreateDiagram, useDiagram, useMyDiagram, useSaveMyDiagram } from "@/services/diagramService";
import { aiStylize, aiErrorCode, type AiModel, type AiPatternSize, type AiStyleType } from "@/services/aiService";
import {
  buildPatternZip,
  cellsToPixels,
  loadPatternFromZip,
  pixelsToCells,
} from "@/utils/patternZip";
import { fetchPatternZip } from "@/utils/patternFetch";
import { dataUrlToBlob, downloadPatternPng } from "@/utils/imageExport";
import { ApiError } from "@/lib/api-client";
import { convertImageToGrid, loadImageData } from "@/utils/imageToGrid";
import { computeAiGrid, convertAiResultToPixels } from "@/utils/aiPatternConvert";
import { countBeads, countColors, createEmptyGrid } from "@/utils/pixelGrid";
import { uploadPatternBlobs } from "@/utils/patternUpload";
import { useFullscreenMode } from "@/hooks/useFullscreenMode";
import { CollapseIcon } from "@/components/editor/icons";

type Step = "mode" | "upload" | "crop" | "configure" | "ai" | "editor";
type UnderlayStartMode = "empty" | "converted";

const DRAFT_KEY = "pindou:create-draft";

interface DraftPayload {
  pixels: number[][];
  gridWidth: number;
  gridHeight: number;
}

const MODE_STEPS: Record<CreateMode, Step[]> = {
  convert: ["mode", "upload", "crop", "configure", "editor"],
  underlay: ["mode", "upload", "crop", "configure", "editor"],
  blank: ["mode", "configure", "editor"],
  ai: ["mode", "upload", "crop", "ai", "editor"],
};

const AI_STAGE_KEYS = [
  "uploading",
  "generating",
  "polling",
  "loading_lut",
  "aligning_known_grid",
  "detecting_grid",
  "packing_fallback",
  "mapping_colors",
  "cleaning",
] as const;

type AiStageKey = (typeof AI_STAGE_KEYS)[number];

function isAiStageKey(key: string): key is AiStageKey {
  return (AI_STAGE_KEYS as readonly string[]).includes(key);
}

export default function CreatePage() {
  const t = useTranslations("create");
  const tAi = useTranslations("ai");
  const tEditor = useTranslations("editor");
  const [step, setStep] = useState<Step>("mode");
  const [mode, setMode] = useState<CreateMode | null>(null);
  const [underlayStartMode, setUnderlayStartMode] = useState<UnderlayStartMode>("empty");
  const [imageUrl, setImageUrl] = useState("");
  const [croppedImageDataUrl, setCroppedImageDataUrl] = useState("");
  const [gridWidth, setGridWidth] = useState(32);
  const [gridHeight, setGridHeight] = useState(32);

  const [pixels, setPixels] = useState<number[][]>([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [highlightedColor, setHighlightedColor] = useState<number | null>(null);

  const [publishOpen, setPublishOpen] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [draftMessage, setDraftMessage] = useState<string | null>(null);

  // 草稿保存（同一草稿再次保存走 update）
  const [draftId, setDraftId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [saveDraftError, setSaveDraftError] = useState<string | null>(null);

  // AI 生成状态
  const [aiGenerating, setAiGenerating] = useState(false);
  const [aiStageKey, setAiStageKey] = useState<AiStageKey>("uploading");
  const [aiError, setAiError] = useState<string | null>(null);
  const [cropSize, setCropSize] = useState<{ w: number; h: number }>({ w: 32, h: 32 });

  const { status } = useSession();
  const { user, refresh: refreshAuth } = useAuth();
  const router = useRouter();
  const createDiagram = useCreateDiagram();
  const saveMyDiagram = useSaveMyDiagram();

  // `/create?load=<id>[&source=my]`：把已有图纸 / 草稿（ZIP）载入编辑器继续编辑
  const [loadId, setLoadId] = useState("");
  const [loadFromMy, setLoadFromMy] = useState(false);
  const { data: loadedDiagram } = useDiagram(loadFromMy ? "" : loadId);
  const { data: loadedMyDiagram } = useMyDiagram(loadFromMy ? loadId : "");
  const loadApplied = useRef(false);

  useEffect(() => {
    const source = loadFromMy ? loadedMyDiagram : loadedDiagram;
    if (!loadId || !source?.data || loadApplied.current) return;
    loadApplied.current = true;
    const diagram = source.data;
    void (async () => {
      if (!diagram.zipUrl) return;
      try {
        const buffer = await fetchPatternZip(diagram.fileID, diagram.zipUrl);
        const pattern = await loadPatternFromZip(buffer);
        setGridWidth(pattern.width);
        setGridHeight(pattern.height);
        setPixels(cellsToPixels(pattern.cells, pattern.width, pattern.height));
        setMode("blank");
        if (loadFromMy) {
          setDraftId(diagram._id);
          setDraftTitle(diagram.name);
        }
        setStep("editor");
      } catch {
        // 解析失败保持当前状态，用户可重新上传
      }
    })();
  }, [loadId, loadFromMy, loadedDiagram, loadedMyDiagram]);

  // 一次性初始化：?load= 优先；否则恢复登录跳转前暂存的图案。
  // 放进微任务里，避免在 effect 同步阶段连续 setState 触发级联渲染。
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const id = params.get("load");
    const source = params.get("source");
    queueMicrotask(() => {
      if (id) {
        setLoadFromMy(source === "my");
        setLoadId(id);
        return;
      }
      try {
        const raw = window.sessionStorage.getItem(DRAFT_KEY);
        if (!raw) return;
        window.sessionStorage.removeItem(DRAFT_KEY);
        const draft = JSON.parse(raw) as DraftPayload;
        if (!Array.isArray(draft?.pixels) || draft.pixels.length === 0) return;
        setPixels(draft.pixels);
        setGridWidth(draft.gridWidth);
        setGridHeight(draft.gridHeight);
        setMode("blank");
        setStep("editor");
      } catch {
        // 草稿损坏或存储不可用：静默忽略
      }
    });
  }, []);
  const {
    active: isFullscreen,
    toggle: toggleFullscreen,
    exit: exitFullscreen,
  } = useFullscreenMode();

  const colorCount = useMemo(() => countColors(pixels), [pixels]);
  const beadTotal = useMemo(() => countBeads(pixels), [pixels]);

  const handleSelectMode = (next: CreateMode) => {
    setMode(next);
    setDraftId(null);
    setDraftTitle("");
    setAiError(null);
    setStep(next === "blank" ? "configure" : "upload");
  };

  const handleImage = (_file: File, url: string) => {
    setImageUrl(url);
    setStep("crop");
  };

  const handleCrop = (imageData: ImageData, w: number, h: number) => {
    // 裁剪结果转 dataURL，后续生成与底图都用它
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d")!;
    ctx.putImageData(imageData, 0, 0);
    setCroppedImageDataUrl(canvas.toDataURL("image/png"));
    setCropSize({ w, h });
    setGridWidth(Math.min(32, w));
    setGridHeight(Math.min(32, h));
    setStep(mode === "ai" ? "ai" : "configure");
  };

  const handleGenerate = (width: number, height: number) => {
    setGridWidth(width);
    setGridHeight(height);
    setPixels(createEmptyGrid(width, height));
    setStep("editor");

    const needsConvert =
      mode !== "blank" && (mode === "convert" || underlayStartMode === "converted");
    if (!needsConvert) return;
    setIsProcessing(true);
    loadImageData(croppedImageDataUrl || imageUrl)
      .then((imageData) => convertImageToGrid(imageData, width, height))
      .then((grid) => setPixels(grid))
      .catch(() => {
        // 转换失败保持空网格，编辑器仍可用
      })
      .finally(() => setIsProcessing(false));
  };

  const aiErrorText = (e: unknown): string => {
    const code = aiErrorCode(e);
    if (code === "NO_QUOTA") return tAi("errors.noQuota");
    if (code === "AI_NOT_CONFIGURED") return tAi("errors.notConfigured");
    if (code === "BUSY") return tAi("errors.busy");
    if (code === "unauthorized") return t("errors.unauthorized");
    if (code === "ai_timeout") return tAi("errors.timeout");
    if (code === "network_error" || code === "upload_failed") return t("errors.uploadFailed");
    return tAi("errors.failed");
  };

  const handleAiGenerate = async (opts: {
    style: AiStyleType;
    size: AiPatternSize;
    customPrompt: string;
    model: AiModel;
  }) => {
    if (aiGenerating || status !== "authenticated") return;
    if (typeof user?.remaining === "number" && user.remaining <= 0) {
      setAiError(tAi("errors.noQuota"));
      return;
    }

    setAiGenerating(true);
    setAiError(null);
    setAiStageKey("uploading");
    let objectUrl = "";
    try {
      const source = await dataUrlToBlob(croppedImageDataUrl);
      const target = computeAiGrid(cropSize.w, cropSize.h, opts.size);

      const result = await aiStylize(
        {
          source,
          styleType: opts.style,
          size: opts.size,
          gridWidth: target.cols,
          gridHeight: target.rows,
          customPrompt: opts.customPrompt,
          model: opts.model,
        },
        {
          onStatus: (stage) => setAiStageKey(stage),
        }
      );

      // 结果图是签名 URL：先 fetch 成 Blob，再转本地 object URL 供 canvas 解码与检测
      const imgRes = await fetch(result.resultURL);
      if (!imgRes.ok) throw new Error("ai_failed");
      const resultBlob = await imgRes.blob();
      objectUrl = URL.createObjectURL(resultBlob);

      const converted = await convertAiResultToPixels(objectUrl, {
        styleType: opts.style,
        promptCols: result.promptWidth,
        promptRows: result.promptHeight,
        customPrompt: opts.customPrompt,
        targetCols: target.cols,
        targetRows: target.rows,
        onProgress: (stage) => {
          setAiStageKey(isAiStageKey(stage) ? stage : "cleaning");
        },
      });

      setGridWidth(converted.cols);
      setGridHeight(converted.rows);
      setPixels(converted.pixels);
      setHighlightedColor(null);
      setDraftId(null);
      setDraftTitle("");
      setStep("editor");
      void refreshAuth();
    } catch (e) {
      setAiError(aiErrorText(e));
    } finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setAiGenerating(false);
    }
  };

  const aiStageText = (key: AiStageKey): string => {
    if (key === "uploading") return tAi("stageUploading");
    if (key === "generating") return tAi("stageGenerating");
    if (key === "polling") return tAi("stagePolling");
    return tAi("stageConverting");
  };

  const handlePixelsChange = useCallback((next: number[][]) => setPixels(next), []);

  const handleExportZip = async () => {
    if (pixels.length === 0 || isProcessing) return;
    const blob = await buildPatternZip(pixelsToCells(pixels), gridWidth, gridHeight, "MARD");
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `pattern-${Date.now()}.pindou.zip`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportPng = async () => {
    if (pixels.length === 0 || isProcessing) return;
    await downloadPatternPng(pixels, undefined, "MARD");
  };

  const handleReset = () => {
    exitFullscreen(); // 防御：重置时若处于全屏先退出
    setStep("mode");
    setMode(null);
    setUnderlayStartMode("empty");
    setImageUrl("");
    setCroppedImageDataUrl("");
    setPixels([]);
    setIsProcessing(false);
    setHighlightedColor(null);
    setPublishOpen(false);
    setPublishError(null);
    setDraftMessage(null);
    setDraftId(null);
    setDraftTitle("");
    setCropSize({ w: 32, h: 32 });
    setAiGenerating(false);
    setAiError(null);
  };

  /** 未登录时把图案暂存到 sessionStorage，登录回来（returnTo=/create）再恢复 */
  const stashDraftAndLogin = () => {
    try {
      const payload: DraftPayload = { pixels, gridWidth, gridHeight };
      window.sessionStorage.setItem(DRAFT_KEY, JSON.stringify(payload));
    } catch {
      // 超出配额/隐私模式：只能放弃暂存
    }
    router.push(`/login?returnTo=${encodeURIComponent("/create")}`);
  };

  const handlePublishClick = () => {
    if (status === "authenticated") {
      setPublishOpen(true);
      return;
    }
    stashDraftAndLogin();
  };

  /**
   * 上传 ZIP + 缩略图到 OSS，再调 publish / saveMy。
   * 服务端不存像素，图纸内容全在 pattern.json 里。
   */
  const uploadPattern = () => uploadPatternBlobs(pixels, gridWidth, gridHeight);

  const errorText = (e: unknown, fallback: string) => {
    if (e instanceof ApiError) {
      if (e.code === "content_risky") return t("errors.contentRisky");
      if (e.code === "image_risky") return t("errors.imageRisky");
      if (e.code === "unauthorized") return t("errors.unauthorized");
      if (e.code === "network_error" || e.code === "upload_failed") return t("errors.uploadFailed");
    }
    if (e instanceof Error && e.message === "upload_failed") return t("errors.uploadFailed");
    return fallback;
  };

  const handlePublish = async (payload: PublishPayload) => {
    if (pixels.length === 0 || isProcessing) return;
    setPublishing(true);
    setPublishError(null);
    try {
      const { zip, thumbnail } = await uploadPattern();
      const res = await createDiagram.mutateAsync({
        fileID: zip.key,
        thumbnailFileID: thumbnail.key,
        title: payload.name,
        width: gridWidth,
        height: gridHeight,
        cellCount: beadTotal,
        colorCount,
        colorSystem: "MARD",
        tags: payload.tags,
      });
      setPublishOpen(false);
      router.push(`/patterns/${res.id}`);
    } catch (e) {
      setPublishError(errorText(e, t("publishFailed")));
    } finally {
      setPublishing(false);
    }
  };

  /** 保存到「我的图案」：已有 draftId 时走更新，不重复新建 */
  const saveDraft = async (name: string): Promise<{ ok: boolean; error: string | null }> => {
    if (pixels.length === 0 || isProcessing) return { ok: false, error: null };
    setPublishing(true);
    setSaveDraftError(null);
    try {
      const { zip, thumbnail } = await uploadPattern();
      const res = await saveMyDiagram.mutateAsync({
        _id: draftId ?? undefined,
        fileID: zip.key,
        thumbnailFileID: thumbnail.key,
        title: name,
        width: gridWidth,
        height: gridHeight,
        cellCount: beadTotal,
        colorCount,
        colorSystem: "MARD",
      });
      const wasUpdate = Boolean(draftId);
      setDraftId(res.id);
      setDraftTitle(name);
      setDraftMessage(wasUpdate ? t("draftUpdated") : t("draftSaved"));
      setTimeout(() => setDraftMessage(null), 2500);
      return { ok: true, error: null };
    } catch (e) {
      const message = errorText(e, t("saveFailed"));
      setSaveDraftError(message);
      return { ok: false, error: message };
    } finally {
      setPublishing(false);
    }
  };

  const handleSaveDialogSubmit = async (name: string) => {
    setSavingDraft(true);
    const result = await saveDraft(name);
    setSavingDraft(false);
    if (result.ok) setSaveDialogOpen(false);
  };

  const handleOpenSaveDialog = () => {
    if (status !== "authenticated") {
      stashDraftAndLogin();
      return;
    }
    setSaveDraftError(null);
    setSaveDialogOpen(true);
  };

  /** PublishForm 内的「保存草稿」：复用同一保存函数（带 draftId 更新） */
  const handleSaveDraftFromPublish = async (payload: PublishPayload) => {
    const result = await saveDraft(payload.name);
    if (result.ok) setPublishOpen(false);
    else setPublishError(result.error || t("saveFailed"));
  };

  // 小屏常需滚动到页尾确认裁剪，下一步从标题和进度开始。
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [step]);

  const showSteps = step !== "mode" && mode !== null;
  const steps = mode ? MODE_STEPS[mode] : [];
  const remaining = typeof user?.remaining === "number" ? user.remaining : null;

  return (
    <div className="mx-auto max-w-2xl px-4 py-4 sm:py-8">
      <h1 className={`mb-4 text-center text-xl font-bold text-text-primary sm:mb-8 sm:text-2xl ${
        step === "ai" ? "max-sm:sr-only" : ""
      }`}>
        {t("title")}
      </h1>

      {/* Step Indicator（按模式派生；方式选择步不显示） */}
      {showSteps && (
        <div className="mb-5 flex items-start justify-center sm:mb-8 sm:gap-2 sm:whitespace-nowrap">
          {steps.map((s, i) => (
            <div
              key={s}
              aria-current={step === s ? "step" : undefined}
              className="relative flex flex-1 flex-col items-center gap-1 sm:flex-none sm:flex-row sm:gap-2"
            >
              <div
                className={`relative z-10 flex size-8 items-center justify-center rounded-full border-[3px] font-heading sm:size-11 text-sm font-semibold ${
                  step === s
                    ? "border-primary-light bg-primary text-primary-ink shadow-button"
                    : steps.indexOf(step) > i
                    ? "border-primary-light bg-primary-light text-primary-ink"
                    : "border-clay-border bg-surface text-gray-400"
                }`}
              >
                {i + 1}
              </div>
              <span
                className={`text-center text-xs sm:text-sm ${
                  step === s ? "font-semibold text-primary-strong" : "text-text-secondary"
                }`}
              >
                {t(`steps.${s}`)}
              </span>
              {i < steps.length - 1 && (
                <div className="absolute top-4 left-1/2 h-[3px] w-full rounded-full bg-clay-border sm:static sm:w-10" />
              )}
            </div>
          ))}
        </div>
      )}

      {/* Step Content */}
      {step === "mode" && <ModeSelector onSelectMode={handleSelectMode} />}

      {step === "upload" && (
        <>
          <ImageUploader onImage={handleImage} />
          <div className="mt-6 flex justify-center">
            <Button variant="secondary" onClick={handleReset}>
              {t("back")}
            </Button>
          </div>
        </>
      )}

      {step === "crop" && imageUrl && (
        <CropPreview
          imageUrl={imageUrl}
          onCrop={handleCrop}
          onBack={() => setStep("upload")}
        />
      )}

      {step === "ai" && (
        <AiGeneratePanel
          generating={aiGenerating}
          stageText={aiStageText(aiStageKey)}
          errorText={aiError}
          remaining={remaining}
          authenticated={status === "authenticated"}
          onBack={() => setStep("crop")}
          onSignIn={() => {
            try {
              window.sessionStorage.setItem(
                DRAFT_KEY,
                JSON.stringify({ pixels, gridWidth, gridHeight })
              );
            } catch {
              // ignore
            }
            router.push(`/login?returnTo=${encodeURIComponent("/create")}`);
          }}
          onGenerate={(opts) => void handleAiGenerate(opts)}
        />
      )}

      {step === "configure" && (
        <GridConfig
          onGenerate={handleGenerate}
          onBack={() => setStep(mode === "blank" ? "mode" : "crop")}
          initialWidth={gridWidth}
          initialHeight={gridHeight}
          generateLabel={mode !== "convert" ? t("editorCta") : undefined}
          startModeSlot={
            mode === "underlay" ? (
              <div>
                <p className="mb-2 block text-sm font-medium text-text-primary">
                  {t("startModeLabel")}
                </p>
                <div className="flex gap-2">
                  {(
                    [
                      { key: "empty" as const, label: t("startModeEmpty") },
                      { key: "converted" as const, label: t("startModeConverted") },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      aria-pressed={underlayStartMode === opt.key}
                      onClick={() => setUnderlayStartMode(opt.key)}
                      className={`min-h-11 flex-1 rounded-full border-[3px] px-4 text-sm font-semibold transition-colors ${
                        underlayStartMode === opt.key
                          ? "border-primary-light bg-primary text-primary-ink shadow-button"
                          : "border-clay-border bg-surface text-text-secondary shadow-button-secondary"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            ) : undefined
          }
        />
      )}

      {step === "editor" && (
        <div
          className={
            isFullscreen
              ? "fixed inset-0 z-60 flex flex-col bg-background animate-fade-in"
              : "flex flex-col items-center gap-6"
          }
        >
          {isFullscreen && (
            <div className="flex h-14 shrink-0 items-center justify-between gap-3 border-b-[3px] border-clay-border bg-background px-4">
              <h2 className="truncate text-lg font-semibold text-text-primary">
                {t("title")}
              </h2>
              <button
                type="button"
                onClick={exitFullscreen}
                aria-label={tEditor("fullscreenExit")}
                title={tEditor("fullscreenExit")}
                className="flex h-11 w-11 clay-press shrink-0 items-center justify-center rounded-full border-[3px] border-clay-border bg-surface text-text-secondary shadow-button-secondary active:shadow-button-secondary-pressed"
              >
                <CollapseIcon className="h-5 w-5" />
              </button>
            </div>
          )}
          <PatternEditor
            pixels={pixels}
            gridWidth={gridWidth}
            gridHeight={gridHeight}
            underlayDataUrl={
              mode === "convert" || mode === "underlay" ? croppedImageDataUrl || null : null
            }
            highlightedColorId={highlightedColor}
            isProcessing={isProcessing}
            onPixelsChange={handlePixelsChange}
            fullscreen={isFullscreen}
            onToggleFullscreen={toggleFullscreen}
          />
          <ColorLegend
            pixels={pixels}
            highlightedColorId={highlightedColor}
            onHighlightColor={setHighlightedColor}
            orientation={isFullscreen ? "strip" : "wrap"}
          />
          <div className={isFullscreen ? "hidden" : "flex flex-wrap items-center justify-center gap-4"}>
            <div className="rounded-full border-[3px] border-primary-light bg-primary/15 px-5 py-2.5 text-sm font-semibold text-primary-strong">
              {t("paintedCount", { painted: beadTotal, total: gridWidth * gridHeight })}
            </div>
            <div className="rounded-full border-[3px] border-green-candy bg-green-candy/25 px-5 py-2.5 text-sm font-semibold text-gray-700">
              {t("colorCount", { count: colorCount })}
            </div>
          </div>
          <div className={isFullscreen ? "hidden" : "flex flex-wrap justify-center gap-3"}>
            <Button onClick={handlePublishClick} disabled={publishing || isProcessing}>
              {status === "authenticated" ? t("publish") : t("signInToPublish")}
            </Button>
            <Button
              variant="secondary"
              onClick={handleOpenSaveDialog}
              disabled={publishing || isProcessing}
            >
              {publishing ? t("savingDraft") : draftId ? t("updateDraft") : t("saveDraft")}
            </Button>
            <Button variant="secondary" onClick={handleExportPng} disabled={isProcessing}>
              {t("exportPng")}
            </Button>
            <Button variant="secondary" onClick={handleExportZip} disabled={isProcessing}>
              {t("exportZip")}
            </Button>
            <Button variant="ghost" onClick={handleReset}>
              {t("startOver")}
            </Button>
          </div>
          {draftMessage && (
            <p
              role="status"
              className="rounded-full border-[3px] border-green-candy bg-green-candy/25 px-5 py-2 text-sm font-semibold text-gray-700"
            >
              {draftMessage}
            </p>
          )}
          <PublishForm
            open={publishOpen}
            submitting={publishing}
            error={publishError}
            onClose={() => setPublishOpen(false)}
            onSubmit={handlePublish}
            onSaveDraft={status === "authenticated" ? handleSaveDraftFromPublish : undefined}
          />
          <SaveDraftDialog
            open={saveDialogOpen}
            initialName={draftTitle}
            submitting={savingDraft || publishing}
            error={saveDraftError}
            updating={Boolean(draftId)}
            onClose={() => setSaveDialogOpen(false)}
            onSubmit={(name) => void handleSaveDialogSubmit(name)}
          />
        </div>
      )}
    </div>
  );
}
