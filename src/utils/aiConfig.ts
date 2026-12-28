/**
 * 风格列表由 /api/ai 的 styles 动作下发；模型由用户选择，提示词和参考图由服务端选择。
 * 基础选项、尺寸和轮询节奏与 pindou/src/pages/index/types.ts、aiStylize.ts 对齐。
 */
export type AiStyleType = string;

export type AiPatternSize = "small" | "medium" | "large";

/** 生图模型 ID：APIMart 与 BO 模型共用同一选择框，原样传给服务端路由。 */
export type AiModel = string;

export interface AiModelOption {
  value: AiModel;
  labelKey: string;
  descKey: string;
  /** 默认模型，与服务端 DEFAULT_AI_MODEL 保持一致 */
  isDefault?: boolean;
}

/**
 * 模型清单与服务端约定对齐：
 * - APIMart：gpt-image-2.6-ext（默认）/ gpt-image-2.5-flare / gpt-image-2.5-sunburst
 * - BO：gpt-image-2.6-sunburst（服务端路由到 BO edits 接口）
 */
export const AI_MODEL_OPTIONS: AiModelOption[] = [
  {
    value: "gpt-image-2.6-ext",
    labelKey: "modelGpt26Ext",
    descKey: "modelGpt26ExtDesc",
    isDefault: true,
  },
  {
    value: "gpt-image-2.6-sunburst",
    labelKey: "modelBo26Sunburst",
    descKey: "modelBo26SunburstDesc",
  },
  {
    value: "gpt-image-2.5-flare",
    labelKey: "modelGpt25Flare",
    descKey: "modelGpt25FlareDesc",
  },
  {
    value: "gpt-image-2.5-sunburst",
    labelKey: "modelGpt25Sunburst",
    descKey: "modelGpt25SunburstDesc",
  },
];

export const AI_DEFAULT_MODEL: AiModel = AI_MODEL_OPTIONS[0].value;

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

/**
 * 轮询节奏：每 8s 一次，最多 45 次（最长 360s）。
 * BO 模型 submit 本身可能阻塞 40–90s，需要比原来 240s 更长的余量。
 */
export const AI_POLL_INTERVAL_MS = 8000;
export const AI_MAX_POLL_ATTEMPTS = 45;
