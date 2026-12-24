import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/Button";
import { CollapseIcon, ExpandIcon, EyeIcon, EyeOffIcon, FitIcon } from "@/components/editor/icons";

const ZOOM_STEP = 1.25;
const CIRCLE_BTN =
  "flex h-11 w-11 shrink-0 clay-press items-center justify-center rounded-full border-[3px] border-clay-border bg-surface text-text-secondary shadow-button-secondary active:shadow-button-secondary-pressed";
const CIRCLE_BTN_ACTIVE =
  "flex h-11 w-11 shrink-0 clay-press items-center justify-center rounded-full border-[3px] border-primary-light bg-primary text-primary-ink shadow-button active:shadow-button-pressed";

interface PatternViewControlsProps {
  percent: number;
  zoomBy: (factor: number) => void;
  handleFit: () => void;
  showLabels: boolean;
  onToggleLabels: () => void;
  fullscreen: boolean;
  onToggleFullscreen?: () => void;
  isRail?: boolean;
}

export function PatternViewControls({
  percent,
  zoomBy,
  handleFit,
  showLabels,
  onToggleLabels,
  fullscreen,
  onToggleFullscreen,
  isRail = false,
}: PatternViewControlsProps) {
  const t = useTranslations("editor");
  return (
    <div
      className={
        isRail
          ? "flex shrink-0 flex-wrap items-center justify-center gap-1 min-[350px]:gap-2 lg:order-first lg:w-14 lg:flex-col lg:flex-nowrap lg:self-start lg:rounded-3xl lg:border-[3px] lg:border-clay-border lg:bg-card-bg lg:p-1.5 lg:shadow-card"
          : "flex shrink-0 flex-wrap items-center justify-center gap-1 min-[350px]:gap-2"
      }
    >
      <button
        type="button"
        onClick={() => zoomBy(1 / ZOOM_STEP)}
        aria-label={t("zoomOut")}
        title={t("zoomOut")}
        className={`${CIRCLE_BTN} text-lg`}
      >
        −
      </button>
      <span
        className={
          isRail
            ? "w-12 text-center text-sm tabular-nums text-text-secondary lg:w-full lg:text-xs"
            : "w-12 text-center text-sm tabular-nums text-text-secondary"
        }
      >
        {percent}%
      </span>
      <button
        type="button"
        onClick={() => zoomBy(ZOOM_STEP)}
        aria-label={t("zoomIn")}
        title={t("zoomIn")}
        className={`${CIRCLE_BTN} text-lg`}
      >
        +
      </button>
      <button
        type="button"
        onClick={handleFit}
        aria-label={t("fit")}
        title={t("fit")}
        className={isRail ? CIRCLE_BTN : `${CIRCLE_BTN} sm:hidden`}
      >
        <FitIcon className="h-5 w-5" />
      </button>
      {!isRail && (
        <Button variant="ghost" size="md" className="max-sm:hidden" onClick={handleFit}>
          {t("fit")}
        </Button>
      )}
      <button
        type="button"
        onClick={onToggleLabels}
        aria-label={showLabels ? t("hideLabels") : t("showLabels")}
        title={showLabels ? t("hideLabels") : t("showLabels")}
        aria-pressed={showLabels}
        className={showLabels ? CIRCLE_BTN_ACTIVE : CIRCLE_BTN}
      >
        {showLabels ? <EyeIcon className="h-5 w-5" /> : <EyeOffIcon className="h-5 w-5" />}
      </button>
      {onToggleFullscreen && (
        <button
          type="button"
          onClick={onToggleFullscreen}
          aria-label={fullscreen ? t("fullscreenExit") : t("fullscreen")}
          title={fullscreen ? t("fullscreenExit") : t("fullscreen")}
          className={CIRCLE_BTN}
        >
          {fullscreen ? <CollapseIcon className="h-5 w-5" /> : <ExpandIcon className="h-5 w-5" />}
        </button>
      )}
    </div>
  );
}
