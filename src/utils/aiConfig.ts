/**
 * AI 生图配置（单一事实来源）。
 *
 * 与参考仓库 `D:\github\pindou` 的定义逐项对齐：
 *   - 风格/尺寸选项：`src/pages/index/types.ts` 的 `STYLE_OPTIONS` / `SIZE_OPTIONS`
 *   - 尺寸预算与短边下限：`src/components/PhotoRecognition/index.tsx` 的 `AI_SIZE_BUDGET` / `AI_GRID_MIN`
 *   - 模型与轮询节奏：`src/utils/aiStylize.ts` 的 `POLL_INTERVAL` / `MAX_ATTEMPTS`，以及服务端 `DEFAULT_AI_MODEL`
 *   - 源图上传前缀：`src/utils/aiStylize.ts` 的 `ai-style/source`
 *
 * 注意：提示词与 apiKey 只在服务端（pindou/server 或云函数），前端只传风格/尺寸/网格/描述/模型标识。
 */

export type AiStyleType =
  | "human"
  | "human_chibi"
  | "animal"
  | "object"
  | "landscape"
  | "base";

export type AiPatternSize = "small" | "medium" | "large";

export type AiLoadStage = "uploading" | "generating" | "polling";

export interface AiStyleOption {
  value: AiStyleType;
  /** next-intl `ai` 命名空间下的标签键 */
  labelKey: string;
  /** next-intl `ai` 命名空间下的描述键 */
  descKey: string;
}

export interface AiSizeOption {
  value: AiPatternSize;
  labelKey: string;
  descKey: string;
  /** 最长边网格预算 */
  defaultGrid: number;
}

/** 与 pindou 的 STYLE_OPTIONS 顺序一致；默认选第一项（human） */
export const STYLE_OPTIONS: AiStyleOption[] = [
  { value: "human", labelKey: "styleHuman", descKey: "styleHumanDesc" },
  { value: "human_chibi", labelKey: "styleChibi", descKey: "styleChibiDesc" },
  { value: "animal", labelKey: "styleAnimal", descKey: "styleAnimalDesc" },
  { value: "object", labelKey: "styleObject", descKey: "styleObjectDesc" },
  { value: "landscape", labelKey: "styleLandscape", descKey: "styleLandscapeDesc" },
  { value: "base", labelKey: "styleBase", descKey: "styleBaseDesc" },
];

/** 与 pindou 的 SIZE_OPTIONS 一致（小 24 / 中 50 / 大 75） */
export const SIZE_OPTIONS: AiSizeOption[] = [
  { value: "small", labelKey: "sizeSmall", descKey: "sizeSmallDesc", defaultGrid: 24 },
  { value: "medium", labelKey: "sizeMedium", descKey: "sizeMediumDesc", defaultGrid: 50 },
  { value: "large", labelKey: "sizeLarge", descKey: "sizeLargeDesc", defaultGrid: 75 },
];

/** AI 尺寸信息预算（最长边格数）；按选项数组派生，避免多处硬编码 */
export const AI_SIZE_BUDGET: Record<AiPatternSize, number> = {
  small: SIZE_OPTIONS[0].defaultGrid,
  medium: SIZE_OPTIONS[1].defaultGrid,
  large: SIZE_OPTIONS[2].defaultGrid,
};

/** 短边下限：过窄的网格会让 AI 与提取都失效 */
export const AI_GRID_MIN = 8;

/** 默认模型（服务端缺省 gpt-image-2；与 pindou 一致不开放选择） */
export const DEFAULT_AI_MODEL = "gpt-image-2";

/** 源图上传到 OSS 的前缀（与服务端 AI 缓存清理/签名路径一致） */
export const AI_SOURCE_PREFIX = "ai-style/source";

/** 轮询节奏：每 8s 一次，最多 30 次（最长 240s） */
export const AI_POLL_INTERVAL_MS = 8000;
export const AI_MAX_POLL_ATTEMPTS = 30;
