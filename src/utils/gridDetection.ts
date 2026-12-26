/**
 * 像素网格检测的纯数学段（无任何 canvas/Taro/DOM 依赖，纯 typed-array 计算），
 * 主线程直接调用（PhotoRecognition 的 detectResultImageGrid / fitLatticeForImage）：
 * canvas 读图后跑 runGridDetection / runFitLattice，输出与云函数检测一致（同一数据路径）。
 *
 * 曾试过挪进微信 Worker 以解冻 rAF 动效：大消息被静默丢弃、≤256KB 分块传输也救不了，
 * 已放弃并回退（2026-10）。检测期间的动效已改为纯 CSS 动画（渲染层合成器驱动，
 * src/components/ImageCropper/index.less），主线程阻塞不再冻结动效。
 *
 * ⚠️ 改这里 = 改检测行为：回归跑 `npm run regress:detect` / `npm run regress:align`。
 */
import {
  contentBBox,
  detectGrid,
  refineGridCount,
  fitLattice,
  gradientProfiles,
  anchorRefineCuts,
  bestPhase,
  twoStagePack,
  type BBox,
} from "./pixelFixer";
import { squarePitch } from "./pixelFixer/knownGrid";

// 已知目标格数的提取路径（docs/pixel-scene-craft-plan.md §二）统一从这里接入
export {
  squarePitch,
  KNOWN_GRID_EXACT_ENABLED,
  KNOWN_GRID_APPROX_ENABLED,
  tryExactGrid,
  extractOffsetGrid,
  extractLatticeGrid,
  extractTwoStageBaseline,
  analyzeKnownGrid,
  uniformCuts,
} from "./pixelFixer/knownGrid";
export type {
  KnownGridMethod,
  KnownGridMetrics,
  KnownGridResult,
  KnownGridOptions,
  KnownGridAnalysis,
  DetectedCandidate,
} from "./pixelFixer/knownGrid";

export interface DetectGridResult {
  cols: number;
  rows: number;
  confidence: "high" | "medium" | "low";
  /** 内容边界框（全图坐标，像素）；未裁剪时 null */
  bbox: BBox | null;
  /** 真实格线（全图坐标，长度 cols+1 / rows+1；拟合失败退化为区域均分） */
  cutsX: number[];
  cutsY: number[];
  /** 每格像素尺寸（全图坐标） */
  stepX: number;
  stepY: number;
}

/** 格数来自内容区，必须同时核对内容框比例和实际拟合的格距。 */
export function hasSquareGrid(det: DetectGridResult, width: number, height: number): boolean {
  return squarePitch((det.bbox?.width ?? width) / det.cols, (det.bbox?.height ?? height) / det.rows)
    && squarePitch(det.stepX, det.stepY);
}

/**
 * AI 提示词格数对应整张画布。内容框过窄/过宽时保留原有留白，不能按两轴分别拉伸。
 * 画布与目标比例也不同时，把短轴格线对称延伸到图外，无采样的格子由 twoStagePack 留空。
 */
export function fitAiCanvas(
  data: Uint8ClampedArray, w: number, h: number, cols: number, rows: number,
) {
  const box = contentBBox(data, w, h);
  if (squarePitch((box?.width ?? w) / cols, (box?.height ?? h) / rows)) return null;
  return packAiCanvas(data, w, h, cols, rows);
}

export function packAiCanvas(
  data: Uint8ClampedArray, w: number, h: number, cols: number, rows: number,
) {
  const pitch = Math.max(w / cols, h / rows);
  const centered = (extent: number, count: number) =>
    Array.from({ length: count + 1 }, (_, k) => extent / 2 + (k - count / 2) * pitch);
  // 只有整幅图的双轴都支持目标格数时才吸附到实际格线，避免单轴吸附改变局部比例。
  const fit = squarePitch(w / cols, h / rows) ? fitLattice(data, w, h, cols, rows) : null;
  const aligned = fit && fit.supportX >= 1.3 && fit.supportY >= 1.3 && squarePitch(fit.stepX, fit.stepY) ? fit : null;
  const cutsX = aligned?.cutsX ?? centered(w, cols);
  const cutsY = aligned?.cutsY ?? centered(h, rows);
  return {
    region: { x: 0, y: 0, width: w, height: h },
    cutsX, cutsY,
    rgba: twoStagePackGrid(data, w, h, cols, rows, { cutsX, cutsY }),
    method: "twostage" as const,
    lossless: false,
  };
}

export interface FitLatticeResult {
  cols: number;
  rows: number;
  cutsX: number[];
  cutsY: number[];
  stepX: number;
  stepY: number;
}

export interface PackGridOptions {
  /** 真实格线（长度 gridWidth+1 / gridHeight+1）；给了就跳过 bestPhase（无需再猜相位） */
  cutsX?: number[];
  cutsY?: number[];
}

/**
 * 提取的「打包」段：bestPhase（未对齐时估相位）+ twoStagePack 按每格真实矩形切格
 * 采样，输出即 cols×rows 的正方形珠子的 RGBA 网格。patternExtractor 主线程调用
 * （~250-350ms 同步块；转换流动效已改 CSS 渲染层动画，不受影响），
 * 逐格 LUT 查色与合并在其后进行。
 */
export function twoStagePackGrid(
  data: Uint8ClampedArray,
  cropWidth: number,
  cropHeight: number,
  gridWidth: number,
  gridHeight: number,
  opts?: PackGridOptions
): Uint8ClampedArray {
  const cutsX = opts?.cutsX?.length === gridWidth + 1 ? opts.cutsX : undefined;
  const cutsY = opts?.cutsY?.length === gridHeight + 1 ? opts.cutsY : undefined;
  const aligned = cutsX !== undefined && cutsY !== undefined;
  // 未按真实格距对齐时才估相位（AI 格子若整体偏移，相位 0 会切在格边界上 → 混色）
  const { phaseX, phaseY } = aligned
    ? { phaseX: 0, phaseY: 0 }
    : bestPhase(data, cropWidth, cropHeight, gridWidth, gridHeight);
  return twoStagePack(data, cropWidth, cropHeight, gridWidth, gridHeight, 0, phaseX, phaseY, {
    cutsX,
    cutsY,
  });
}

/** 区域均分格线（长度 count+1）：拟合失败时的退化路径，等价于旧的 extent/count 步长 */
function uniformCuts(extent: number, count: number): number[] {
  const out: number[] = [];
  for (let k = 0; k <= count; k++) out.push((extent * k) / count);
  return out;
}

/**
 * AI 像素画：检测结果图的像素网格尺寸 + 真实格线（尽力而为）
 * cols/rows 对缩放不变；失败或超范围返回低置信，由调用方回退手动配置。
 *
 * 读取路径与云函数检测对齐（保证两端结果一致）：
 *   canvas 以 READ_MAX(2048) 读取——典型 AI 图 1024~2048px → scale≥1，canvas 零缩放拿原生像素；
 *   降到 512 由 JS 盒式平均完成（downscaleToMaxDim，与云函数 boxDownscale 同算法）。
 *   旧路径在 canvas 里用最近邻直接缩到 512：非整数缩放比的 aliasing 扰乱格子周期剖面，
 *   是"云函数能检出、小程序检不出"差异的根源。
 *
 * 格数由 detectGrid 决定，格线由 fitLattice 在**读取分辨率的 bbox 区域**上按真实格距拟合
 * ——AI 图的格距几乎不整除图片尺寸（实测 extent/pitch 小数部分 0.3~0.5），用 extent/格数
 * 反推的步长会沿轴线性累积偏差（c.jpg x 轴末列偏 14.7px≈半格），边缘格子取到邻居颜色。
 * 区域与格数同源（都是 bbox 内容区），两者不会打架。
 *
 * @param fullData 全图读取数据（读取分辨率 dw×dh）
 * @param dw/dh    读取分辨率（= 全图像素 × scale，四舍五入）
 * @param scale    全图 px → 读取数据 px 的缩放（<1 表示读取时被缩小）
 * @returns 全图坐标的检测结果
 */
export function runGridDetection(
  fullData: Uint8ClampedArray,
  dw: number,
  dh: number,
  scale: number
): DetectGridResult {
  // 内容边界框：把空白边距（透明/近纯白）从检测范围剔除，否则 cols = 整图宽/step
  // 会把边距也数成格子（渲染为白格）。bbox 在读取分辨率副本上算，映射回全图坐标返回。
  const bb = contentBBox(fullData, dw, dh);
  const box = bb ?? { x: 0, y: 0, width: dw, height: dh };
  const cw = box.width;
  const ch = box.height;

  // 内容裁剪后的副本（读取分辨率；也是格距拟合的输入 —— 全分辨率剖面）
  const cropped = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const srcY = box.y + y;
    cropped.set(fullData.subarray((srcY * dw + box.x) * 4, (srcY * dw + box.x + cw) * 4), y * cw * 4);
  }

  // JS 盒式平均降到 512 检测副本（与云函数同数据路径；保留 alpha）
  // ⚠️ 必须把全分辨率 cropped 交给 detectGrid 让它自己降采样：detectGrid 用
  // 「缩放比是否 ≥1」判断是否为全分辨率并决定是否启用出口的 refineCount。
  // 若这里先降采样到 512 再传入，detectGrid 会把 512 副本误当全分辨率，在
  // ≤512 数据上按 boundaryStrength 选整数格数——实测 1254² 的 29×28 图被选成
  // 35×28（±20% 窗口内边界采样更密反而得分更高）。全分辨率 refine 在下方
  // refineGridCount(refineCount 的全分辨率版) 里做。
  const det = detectGrid(cropped, cw, ch, {
    fullResData: { data: cropped, w: cw, h: ch },
  });

  const toImage = (cuts: number[], origin: number): number[] => cuts.map((v) => (origin + v) / scale);

  // ≤64 小图默认"每像素 = 一格"（AI 按目标尺寸输出的 1px 格小图检测器无效，S_MIN≈2px）。
  // 但若检测器实际给出了清晰网格（如 48×48 图是 16×16 的 3px 格，返回 high），
  // 必须优先采用检测结果，否则会把 3px 格误当 3×3=9 个 1px 格（"1 格识别成 9 格"）。
  if (cw <= 64 && ch <= 64 && !(det.confidence === "high" && det.cols >= 8 && det.rows >= 8)) {
    return {
      cols: cw,
      rows: ch,
      confidence: "high",
      bbox: bb ? { x: box.x / scale, y: box.y / scale, width: cw / scale, height: ch / scale } : null,
      cutsX: toImage(uniformCuts(cw, cw), box.x),
      cutsY: toImage(uniformCuts(ch, ch), box.y),
      stepX: 1 / scale,
      stepY: 1 / scale,
    };
  }

  // 格数微调（±2，按格内平整度在**全分辨率**上打分）：检测格数偶尔差 1~2 格，
  // 残差会全落在最末一格/行（那一格吞掉几列源像素）；直转流程下用户看不到也改不了，
  // 所以在这里兜住。≤512 副本会把该信号平均掉，必须用全分辨率区域。
  // 剖面只算一次，refineGridCount 的 ±2 候选与随后的 fitLattice 共享
  // （全分辨率 gradientProfiles 每次重算是端到端耗时的大头，见 refineGridCount 注释）。
  const profiles = gradientProfiles(cropped, cw, ch);
  const cnt =
    det.cols >= 2 && det.rows >= 2
      ? refineGridCount(cropped, cw, ch, det.cols, det.rows, { profiles })
      : { cols: det.cols, rows: det.rows };

  // 真实格距拟合（亚像素 pitch + 相位 + 逐线吸附）；支持度不足时退化为区域均分
  const fit =
    cnt.cols >= 2 && cnt.rows >= 2
      ? fitLattice(cropped, cw, ch, cnt.cols, cnt.rows, { profiles })
      : null;

  // corner-anchor 锚定精修（P2-7）：双轴拟合都过支持度门（fitLattice 的
  // FIT_MIN_SUPPORT=1.3）时单次执行——绝不进 refineGridCount 的候选循环
  // （主线程预算：精修本体 ≈ 证据图 + 积分表两次 O(w·h) + 每线窗口搜索）。
  let cutsX = fit ? fit.cutsX : uniformCuts(cw, cnt.cols);
  let cutsY = fit ? fit.cutsY : uniformCuts(ch, cnt.rows);
  if (fit && fit.supportX >= 1.3 && fit.supportY >= 1.3) {
    const refined = anchorRefineCuts(cropped, cw, ch, cnt.cols, cnt.rows, fit.cutsX, fit.cutsY);
    cutsX = refined.cutsX;
    cutsY = refined.cutsY;
  }

  return {
    cols: cnt.cols,
    rows: cnt.rows,
    confidence: det.confidence,
    bbox: bb ? { x: box.x / scale, y: box.y / scale, width: cw / scale, height: ch / scale } : null,
    cutsX: toImage(cutsX, box.x),
    cutsY: toImage(cutsY, box.y),
    stepX: (fit ? fit.stepX : cw / cnt.cols) / scale,
    stepY: (fit ? fit.stepY : ch / cnt.rows) / scale,
  };
}

/**
 * 按指定格数拟合真实格线（全图坐标）——用于 AI 第 2 轮：格数来自服务端
 * （在整幅结果图上检出），所以拟合区域也用整幅图，保证格数与区域同源。
 * 顺带做格数微调（±2，按格内平整度）：服务端格数同样会差 1~2 格。
 * 拟合失败返回 null，调用方退回"整图 + extent/格数"。
 *
 * @param data 整幅图读取数据（读取分辨率 w×h）
 * @param cols/rows 服务端给出的格数（读取分辨率下不变）
 * @param scale 全图 px → 读取数据 px 的缩放
 */
export function runFitLattice(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number,
  scale: number
): FitLatticeResult | null {
  // 格数微调在全分辨率上打分（≤512 副本会把"末格被合并"的信号平均掉），再按微调后的格数拟合
  const profiles = gradientProfiles(data, w, h);
  const cnt =
    cols >= 2 && rows >= 2
      ? refineGridCount(data, w, h, cols, rows, { profiles })
      : { cols, rows };
  const fit = fitLattice(data, w, h, cnt.cols, cnt.rows, { profiles });
  if (!fit) return null;
  // corner-anchor 锚定精修（P2-7）：双轴 support 达标时单次执行（同 runGridDetection）
  let refCutsX = fit.cutsX;
  let refCutsY = fit.cutsY;
  if (fit.supportX >= 1.3 && fit.supportY >= 1.3) {
    const refined = anchorRefineCuts(data, w, h, cnt.cols, cnt.rows, fit.cutsX, fit.cutsY);
    refCutsX = refined.cutsX;
    refCutsY = refined.cutsY;
  }
  const inv = 1 / scale;
  return {
    cols: cnt.cols,
    rows: cnt.rows,
    cutsX: refCutsX.map((v) => v * inv),
    cutsY: refCutsY.map((v) => v * inv),
    stepX: fit.stepX * inv,
    stepY: fit.stepY * inv,
  };
}
