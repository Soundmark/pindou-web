/**
 * 风格列表由 /api/ai 的 styles 动作下发，模型、提示词和参考图由服务端选择。
 * 基础选项、尺寸和轮询节奏与 pindou/src/pages/index/types.ts、aiStylize.ts 对齐。
 */
export type AiStyleType = string;

export type AiPatternSize = "small" | "medium" | "large";

export type AiLoadStage = "uploading" | "generating" | "polling";

export interface AiStyleOption {
  value: AiStyleType;
  label: string;
  description: string;
  icon?: string;
}

export interface AiSizeOption {
  value: AiPatternSize;
  labelKey: string;
  descKey: string;
  /** 最长边网格预算 */
  defaultGrid: number;
}

/** 旧服务端或网络异常时的基础列表，也用于英文界面的本地化。 */
export const STYLE_OPTIONS = [
  { value: "human", icon: "person", labelKey: "styleHuman", descKey: "styleHumanDesc" },
  { value: "human_chibi", icon: "bear", labelKey: "styleChibi", descKey: "styleChibiDesc" },
  { value: "animal", icon: "paw", labelKey: "styleAnimal", descKey: "styleAnimalDesc" },
  { value: "object", icon: "brick", labelKey: "styleObject", descKey: "styleObjectDesc" },
  { value: "landscape", icon: "mountain", labelKey: "styleLandscape", descKey: "styleLandscapeDesc" },
  { value: "base", icon: "sparkle", labelKey: "styleBase", descKey: "styleBaseDesc" },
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

/** 源图上传到 OSS 的前缀（与服务端 AI 缓存清理/签名路径一致） */
export const AI_SOURCE_PREFIX = "ai-style/source";

/** 轮询节奏：每 8s 一次，最多 30 次（最长 240s） */
export const AI_POLL_INTERVAL_MS = 8000;
export const AI_MAX_POLL_ATTEMPTS = 30;
