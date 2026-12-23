/**
 * 梯度剖面网格检测器（移植 SpriteGrid / PixelSnapper 方法）
 *
 * 背景：现有 ACF+runlengths 仲裁在"大片均匀区域 + 软渐变"的 AI 生成图上失效——
 * 均匀区贡献低相关但抬高噪声底，使 top1/top2 边距跌破 AC_MARGIN_MIN。而剖面求和法
 * 对整轴 Σ|Δchannel|：均匀区贡献 0、只抬噪声底，内容区的周期性格线峰不受破坏。
 *
 * 算法（与 cloudfunctions/aiStylize/lattice.js 的 detectLattice 保持同算法，注释互指）：
 *  1. 行/列方向各通道梯度取最大者，对正交轴求和 → 剖面；
 *  2. 高斯平滑 → findPeaks（高度 ≥ 剖面范围 5%，最小间距 3）；
 *  3. 峰间隔容差带均值（±25%）→ 亚像素格尺寸；置信 = 间距一致性 + 峰覆盖率；
 *  4. 相位 = 能量最大化偏移（格线位置）；
 *  5. 门控：置信 ≥0.6、格数 [8,200]、格纵横比 0.5–2.0。
 *
 * 仅作为 detectGrid 主仲裁返回非 high 时的兜底（见 pixelFixer/index.ts），
 * 不改变现有"自然渐变/不规则马赛克 → 非 high"的不误报契约。
 */

import { findPeaks, gaussianFilter1d } from "./num";

export interface LatticeResult {
  cols: number;
  rows: number;
  /** 垂直格线偏移（列方向，调用方坐标系像素） */
  phaseX: number;
  /** 水平格线偏移（行方向，调用方坐标系像素） */
  phaseY: number;
  /** 格宽（像素） */
  spacingX: number;
  /** 格高（像素） */
  spacingY: number;
  /** 0..1，取两轴较低者 */
  confidence: number;
}

const MIN_GRID = 8;
const MAX_GRID = 200;
/** 置信门槛（SpriteGrid 0.4 收紧到"high"档） */
const CONF_HIGH = 0.6;
/** 格纵横比合法范围（防把非方格的纹理当格） */
const ASPECT_MIN = 0.5;
const ASPECT_MAX = 2.0;
/** 峰高度门槛 = 剖面范围比例 */
const PEAK_PROMINENCE = 0.05;
const MIN_PEAKS = 3;
const MIN_SPACING = 3;
/** 间距一致性容差（±25%） */
const SPACING_TOL = 0.25;
/** 置信合成：间距一致性权重 / 峰覆盖率权重 */
const AGREE_W = 0.7;
const COVER_W = 0.3;
/** 峰/剖面均值最低信噪比：真格线峰远高于背景，纯噪声剖面峰≈均值 */
const SNR_MIN = 1.5;
/** 峰间隔一致性最低值（±25% 容差内的间距占比）：真网格 ≥0.64，随机矩形脉冲 ≤0.52 */
const AGREE_MIN = 0.6;

/**
 * 行/列方向梯度剖面：col[x] = Σ_y max(|Δr|,|Δg|,|Δb|)（水平差分，指示垂直格线）；
 * row[y] = Σ_x max(|Δr|,|Δg|,|Δb|)（垂直差分，指示水平格线）。
 * 取各通道最大差分保留色相边缘（纯亮度会漏掉同亮度异色相边）。
 */
export function gradientProfiles(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
): { col: Float64Array; row: Float64Array } {
  const col = new Float64Array(w);
  const row = new Float64Array(h);
  for (let y = 0; y < h; y++) {
    const iy = y * w * 4;
    for (let x = 1; x < w; x++) {
      const i = iy + x * 4;
      const j = i - 4;
      const dr = Math.abs(rgba[i] - rgba[j]);
      const dg = Math.abs(rgba[i + 1] - rgba[j + 1]);
      const db = Math.abs(rgba[i + 2] - rgba[j + 2]);
      const m = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;
      col[x] += m;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 1; y < h; y++) {
      const i = (y * w + x) * 4;
      const j = i - w * 4;
      const dr = Math.abs(rgba[i] - rgba[j]);
      const dg = Math.abs(rgba[i + 1] - rgba[j + 1]);
      const db = Math.abs(rgba[i + 2] - rgba[j + 2]);
      const m = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;
      row[y] += m;
    }
  }
  return { col, row };
}

/** 能量最大化相位：找偏移使 Σ profile[offset + k·spacing] 最大。 */
function phaseOffset(profile: Float64Array, spacing: number): number {
  const s = Math.max(1, Math.round(spacing));
  let best = 0;
  let bestE = -Infinity;
  for (let o = 0; o < s; o++) {
    let e = 0;
    for (let k = o; k < profile.length; k += s) e += profile[k];
    if (e > bestE) {
      bestE = e;
      best = o;
    }
  }
  return best;
}

/**
 * 单轴分析：找格间距、相位、置信。
 * 返回 null 表示该轴无有效周期结构。
 */
function analyzeAxis(profile: Float64Array): { spacing: number; phase: number; confidence: number } | null {
  const n = profile.length;
  if (n < 8) return null;
  let minV = profile[0];
  let maxV = profile[0];
  let sumV = 0;
  for (let i = 0; i < n; i++) {
    if (profile[i] < minV) minV = profile[i];
    if (profile[i] > maxV) maxV = profile[i];
    sumV += profile[i];
  }
  const range = maxV - minV;
  if (range <= 0) return null;
  const peaksRes = findPeaks(profile, minV + PEAK_PROMINENCE * range, MIN_SPACING);
  const peaks = peaksRes.peaks;
  if (peaks.length < MIN_PEAKS) return null;
  // 信噪比门控：峰均值 / 剖面均值 ≥ 1.5 才算"有清晰格线"。
  // 纯噪声/自然渐变剖面里峰高≈均值（SNR≈1），真格线的峰显著高于背景。
  const peakMean = peaksRes.peakHeights.reduce((a, b) => a + b, 0) / peaksRes.peakHeights.length;
  const profileMean = sumV / n;
  if (peakMean / Math.max(1e-9, profileMean) < SNR_MIN) return null;

  // 峰间隔（±25% 容差）；格距取该容差带内的**间隔均值**（见下）
  const dists: number[] = [];
  for (let i = 1; i < peaks.length; i++) {
    const d = peaks[i] - peaks[i - 1];
    if (d >= MIN_SPACING) dists.push(d);
  }
  if (dists.length < MIN_PEAKS - 1) return null;
  let best = 0;
  let bestAgree = 0;
  for (const d of dists) {
    let agree = 0;
    for (const q of dists) {
      if (Math.abs(q - d) <= SPACING_TOL * d) agree++;
    }
    if (agree > bestAgree) {
      bestAgree = agree;
      best = d;
    }
  }
  const agreement = bestAgree / dists.length;
  if (agreement < AGREE_MIN) return null;
  // 格距取「容差带内的间隔均值」，不能直接用整数众数 best：
  // 真格距几乎从不整除图片尺寸（AI 图实测 512/53 = 9.660），峰位只能落在整数像素上
  // → 峰间距在 9/10 之间交替；而 ±25% 容差又让 9 与 10 互相"一致"（|9−10| ≤ 0.25×9），
  // 众数因此退化成"第一个间隔"，`round(extent / 9)` 把 53 格算成 57 格
  // （实测 53×54 的 AI 格线图 → 57×51，图纸纵横比偏 14%）。均值把 1px 量化噪声
  // 平掉、还原亚像素格距；真格距恰为整数时均值 = 原值，行为不变。
  let spacing = best;
  {
    let sum = 0;
    let cnt = 0;
    for (const q of dists) {
      if (Math.abs(q - best) <= SPACING_TOL * best) {
        sum += q;
        cnt++;
      }
    }
    if (cnt > 0) spacing = sum / cnt;
  }
  // 峰覆盖率：找到的峰数 / 期望峰数（间距为 spacing 时的理论峰数）
  const coverage = peaks.length / Math.max(1, n / spacing);
  const confidence = AGREE_W * agreement + COVER_W * Math.min(1, coverage);
  if (confidence < CONF_HIGH) return null;
  return { spacing, phase: phaseOffset(profile, spacing), confidence };
}

/**
 * 检测潜在像素网格（梯度剖面法）。
 *
 * @param rgba 平坦 RGBA（建议 ≤512 最长边；格数对缩放不变，相位为调用方坐标系像素）
 * @param w 宽
 * @param h 高
 * @returns 通过门控时返回格数/相位/置信，否则 null
 */
export function detectLattice(rgba: Uint8ClampedArray, w: number, h: number): LatticeResult | null {
  const { col, row } = gradientProfiles(rgba, w, h);
  const vx = analyzeAxis(gaussianFilter1d(col, 1.0));
  const hy = analyzeAxis(gaussianFilter1d(row, 1.0));
  if (!vx || !hy) return null;

  let spacingX = vx.spacing;
  let spacingY = hy.spacing;
  // 跨轴调和（PixelSnapper）：两轴间距比 >1.8 时取较小者统一（防单轴被噪声细分）
  const ratio = Math.max(spacingX, spacingY) / Math.min(spacingX, spacingY);
  if (ratio > 1.8) {
    const s = Math.min(spacingX, spacingY);
    spacingX = s;
    spacingY = s;
  }

  const cols = Math.max(1, Math.round(w / spacingX));
  const rows = Math.max(1, Math.round(h / spacingY));
  if (cols < MIN_GRID || cols > MAX_GRID || rows < MIN_GRID || rows > MAX_GRID) return null;
  // 格纵横比守卫（防把非方格纹理当格）
  const cellAspect = spacingX / spacingY;
  if (cellAspect < ASPECT_MIN || cellAspect > ASPECT_MAX) return null;

  return {
    cols,
    rows,
    phaseX: vx.phase,
    phaseY: hy.phase,
    spacingX,
    spacingY,
    confidence: Math.min(vx.confidence, hy.confidence),
  };
}

// ============================================================================
// 亚像素格距拟合（fitLattice）
//
// 为什么需要：detectLattice / detectGrid 报的 step 都是 `extent / 整数格数`
// ——步长被量化到整数格数上。AI 出的图格距几乎从不整除图片尺寸（实测
// a.jpg/c.jpg/d.png 的 extent/pitch 小数部分普遍 0.3~0.5），用 extent/格数
// 反推的步长与真实格距的差会沿轴线性累积（c.jpg x 轴最后一列偏 14.7px≈半格），
// 边缘格子就取到邻居颜色。
//
// 做法：在梯度剖面上直接拟合"梳状栅格"（comb）——对候选格距 p 与相位 o，
// 求 Σ_k profile[o + k·p] 的最大值。剖面在均匀区贡献 0（与 detectLattice 同源），
// 所以对软渐变 AI 图同样有效。拟合出的格距是亚像素的，配合 snapCuts 逐线吸附。
// ============================================================================

/** 单轴栅格拟合结果 */
export interface AxisLatticeFit {
  /** 格距（像素，亚像素精度） */
  step: number;
  /** 相位：第一条格线位置，∈ (−step/2, step/2]（负数表示格线落在区域左端外） */
  phase: number;
  /** 支持度 = 栅格线上的平均剖面值 / 剖面均值（≥1.5 才算有清晰格线，同 SNR_MIN） */
  support: number;
}

export interface FitLatticeOptions {
  /** 格距搜索半径（占 extent/count 的比例，默认 0.03） */
  searchRatio?: number;
  /** 支持度下限（默认 1.5） */
  minSupport?: number;
  /** 局部吸附窗口（占格距比例，默认 0.25） */
  snapWindow?: number;
  /** 关闭局部吸附（只做全局拟合） */
  noSnap?: boolean;
  /**
   * 预计算的原始梯度剖面（gradientProfiles 的输出）。调用方对同一区域做多次
   * 拟合（如 refineGridCount 的 ±2 候选扫）时共享一份，省掉每次全分辨率重算
   * ——这是端到端耗时的大头之一。传原始未平滑剖面，高斯平滑仍在内部做，
   * 与自算路径数值一致。
   */
  profiles?: { col: Float64Array; row: Float64Array };
}

export interface LatticeFit {
  /** 区域局部坐标的一维分割：长度 count+1，[0]=0、[count]=extent，内部为格线 */
  cutsX: number[];
  cutsY: number[];
  /** 拟合格距（拟合失败时 = extent/count） */
  stepX: number;
  stepY: number;
  /** 支持度（0 = 该轴拟合失败，cuts 退化为均匀分割） */
  supportX: number;
  supportY: number;
}

/** 格距搜索半径 / 支持度下限 / 相位扫描步长 / 精修步长 */
const FIT_SEARCH_RATIO = 0.03;
/**
 * 支持度下限（栅格线平均剖面值 / 剖面均值）。
 * 实测真实 AI 图（a.jpg/a.png/b.png/c.jpg/d.png）在正确格数下为 1.56~5.55，
 * 自然渐变/无网格合成图 ≈1.0 → 取 1.3 留出余量（低于它调用方回退 extent/count）。
 */
const FIT_MIN_SUPPORT = 1.3;
const FIT_PHASE_COARSE = 0.25;
const FIT_PHASE_FINE = 0.05;
/** 局部吸附：窗口占格距比例 / 吸附下限 / 与相邻格线的最小间距（占格距） / 最大位移 */
const SNAP_WINDOW = 0.25;
const SNAP_MIN_GAP = 0.5;
const SNAP_MAX_SHIFT = 0.25;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

/** 线性插值取样（越界取端点值） */
function sampleLinear(profile: Float64Array, x: number): number {
  const n = profile.length;
  if (x <= 0) return profile[0];
  if (x >= n - 1) return profile[n - 1];
  const i = Math.floor(x);
  const f = x - i;
  return profile[i] * (1 - f) + profile[i + 1] * f;
}

/**
 * 单轴格距+相位拟合（comb 能量最大）。
 *
 * 候选格距扫 [1−ratio, 1+ratio]×(extent/count)；每个候选先以 0.25px 粗扫相位、
 * 再以 0.05px 精修，取栅格线平均剖面值最大者。返回 null 表示该轴无清晰格线
 * （自然渐变/无网格图），调用方应回退 `extent/count`。
 */
export function fitAxisLattice(
  profile: Float64Array,
  count: number,
  opts?: { searchRatio?: number; minSupport?: number },
): AxisLatticeFit | null {
  const n = profile.length;
  if (!(count >= 2) || n < 8) return null;
  const p0 = n / count;
  if (!(p0 >= 2)) return null;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += profile[i];
  const mean = sum / n;
  if (!(mean > 0)) return null;

  const searchRatio = opts?.searchRatio ?? FIT_SEARCH_RATIO;
  const minSupport = opts?.minSupport ?? FIT_MIN_SUPPORT;
  const scan = p0 / 2048;

  const combEnergy = (p: number, o: number): number => {
    const kMax = Math.floor((n - 1) / p);
    if (kMax < 1) return 0;
    let e = 0;
    for (let k = 0; k <= kMax; k++) e += sampleLinear(profile, o + k * p);
    return e / (kMax + 1); // 栅格线上的平均剖面值（与格数无关，跨候选格距可比）
  };

  let best: AxisLatticeFit | null = null;
  let bestEnergy = -Infinity;
  for (let p = p0 * (1 - searchRatio); p <= p0 * (1 + searchRatio) + 1e-9; p += scan) {
    let oBest = 0;
    let eBest = -Infinity;
    for (let o = 0; o < p; o += FIT_PHASE_COARSE) {
      const e = combEnergy(p, o);
      if (e > eBest) {
        eBest = e;
        oBest = o;
      }
    }
    for (let o = oBest - FIT_PHASE_COARSE; o <= oBest + FIT_PHASE_COARSE + 1e-9; o += FIT_PHASE_FINE) {
      const e = combEnergy(p, o);
      if (e > eBest) {
        eBest = e;
        oBest = o;
      }
    }
    if (eBest > bestEnergy) {
      bestEnergy = eBest;
      let phase = oBest % p;
      if (phase > p / 2) phase -= p; // 归一到 (−p/2, p/2]，便于调用方吸附到区域左端
      best = { step: p, phase, support: eBest / mean };
    }
  }
  if (!best || best.support < minSupport) return null;
  return best;
}

/**
 * 逐条格线局部吸附：在 ±window·step 内把切割线钉到最强梯度峰上。
 *
 * 抗误吸附（内容边缘比格线更抢眼时不能把线拽走）：
 *  - 显著性门控：候选峰高 ≥ 1.5×剖面均值，或 ≥ 0.5×各格线位置峰高的中位数；
 *  - 位移序列做 median-5（去掉孤立尖峰）+ box-3（平滑），只放行"渐变漂移"；
 *  - 位移夹到 ±25% 格距，并保证相邻格线间距 ≥ 50% 格距。
 * 首尾两条（区域两端）不吸附。
 */
export function snapCuts(
  profile: Float64Array,
  cuts: number[],
  opts?: { window?: number; minSupport?: number },
): number[] {
  const count = cuts.length - 1;
  if (count < 2 || profile.length < 8) return cuts;
  const step = (cuts[count] - cuts[0]) / count;
  if (!(step > 0)) return cuts;

  const n = profile.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += profile[i];
  const mean = sum / n;
  const minSupport = opts?.minSupport ?? FIT_MIN_SUPPORT;

  const win = Math.max(1, Math.round((opts?.window ?? SNAP_WINDOW) * step));
  const at = (x: number): number => profile[Math.max(0, Math.min(n - 1, Math.round(x)))];

  const onLine: number[] = [];
  for (let k = 1; k < count; k++) onLine.push(at(cuts[k]));
  const medianOnLine = median(onLine);

  const delta: number[] = [];
  for (let k = 1; k < count; k++) {
    const c = cuts[k];
    const lo = Math.max(0, Math.round(c) - win);
    const hi = Math.min(n - 1, Math.round(c) + win);
    let q = lo;
    let v = -Infinity;
    for (let i = lo; i <= hi; i++) {
      if (profile[i] > v) {
        v = profile[i];
        q = i;
      }
    }
    const trustworthy = mean <= 0 || v >= minSupport * mean || v >= 0.5 * medianOnLine;
    delta.push(trustworthy ? q - c : 0);
  }

  // median-5 去孤立尖峰 → box-3 平滑（线性渐变在两步下都保持不变）
  const median5 = delta.map((_, i) => {
    const from = Math.max(0, i - 2);
    const to = Math.min(delta.length - 1, i + 2);
    return median(delta.slice(from, to + 1));
  });
  const smooth = median5.map((_, i) => {
    const from = Math.max(0, i - 1);
    const to = Math.min(median5.length - 1, i + 1);
    let acc = 0;
    for (let j = from; j <= to; j++) acc += median5[j];
    return acc / (to - from + 1);
  });

  const cap = SNAP_MAX_SHIFT * step;
  const minGap = SNAP_MIN_GAP * step;
  const out = [...cuts];
  for (let k = 1; k < count; k++) {
    const shift = Math.max(-cap, Math.min(cap, smooth[k - 1]));
    const lo = out[k - 1] + minGap;
    const hi = k === count - 1 ? cuts[count] : cuts[k + 1] - minGap;
    out[k] = Math.max(lo, Math.min(hi, cuts[k] + shift));
  }
  return out;
}

/**
 * 生成一轴的分割序列：区域两端固定，内部格线取自拟合格线集合，再做局部吸附。
 *
 * 格线集合 = `{ phase + k·格距 }` 落在 (0, extent) 内的全部格线（相位可能为负，
 * 表示第一条格线在区域左端之外）。格数由检测决定、必须恰好 count-1 条内部格线：
 *  - 多了（区域两端各带一个被切掉的部分格）：丢掉离区域端点更近的那条 —— 被切的
 *    部分格并入相邻的完整格，采样区间仍落在同一个真实格内；
 *  - 少了（相位/格距异常）：在最宽间隙的中点补虚拟格线，宁可切在格内也不改格数。
 * 拟合失败（fit 为 null）时退化为均匀分割（等价于旧的 extent/count 行为）。
 */
function cutSequence(
  profile: Float64Array,
  extent: number,
  count: number,
  fit: AxisLatticeFit | null,
  opts?: FitLatticeOptions,
): number[] {
  if (!fit || !(count >= 2)) {
    const cuts: number[] = [];
    for (let k = 0; k <= count; k++) cuts.push((extent * k) / count);
    return cuts;
  }
  const interior: number[] = [];
  const kMin = Math.floor((0.5 - fit.phase) / fit.step);
  const kMax = Math.ceil((extent - 0.5 - fit.phase) / fit.step);
  for (let k = kMin; k <= kMax; k++) {
    const line = fit.phase + k * fit.step;
    if (line > 0.5 && line < extent - 0.5) interior.push(line);
  }
  interior.sort((a, b) => a - b);
  while (interior.length > count - 1) {
    const leftSliver = interior[0];
    const rightSliver = extent - interior[interior.length - 1];
    if (leftSliver <= rightSliver) interior.shift();
    else interior.pop();
  }
  while (interior.length < count - 1) {
    // 补在最宽的间隙中点（防御分支：正常不会触发）
    let widestAt = 0;
    let widest = -1;
    const bounds = [0, ...interior, extent];
    for (let i = 0; i < bounds.length - 1; i++) {
      const gap = bounds[i + 1] - bounds[i];
      if (gap > widest) {
        widest = gap;
        widestAt = i;
      }
    }
    interior.splice(widestAt, 0, (bounds[widestAt] + bounds[widestAt + 1]) / 2);
  }
  const cuts = [0, ...interior, extent];
  if (opts?.noSnap) return cuts;
  return snapCuts(profile, cuts, { window: opts?.snapWindow });
}

/**
 * 平整度打分的积分图表（S1 = v=r+g+b、S2 = v²）。多次打分同一区域时
 * 建一次、处处 O(1)（refineGridCount 的 ±2 候选共享）。
 */
export interface FlatnessTables {
  S1: Float64Array;
  S2: Float64Array;
  stride: number;
  w: number;
  h: number;
}

export function buildFlatnessTables(rgba: Uint8ClampedArray, w: number, h: number): FlatnessTables {
  const stride = w + 1;
  const S1 = new Float64Array((h + 1) * stride);
  const S2 = new Float64Array((h + 1) * stride);
  for (let y = 0; y < h; y++) {
    const rowBase = y * w * 4;
    const bRow = (y + 1) * stride;
    const tRow = y * stride;
    for (let x = 0; x < w; x++) {
      const o = rowBase + x * 4;
      const v = rgba[o] + rgba[o + 1] + rgba[o + 2];
      const base = bRow + x + 1;
      S1[base] = v + S1[base - 1] + S1[tRow + x + 1] - S1[tRow + x];
      S2[base] = v * v + S2[base - 1] + S2[tRow + x + 1] - S2[tRow + x];
    }
  }
  return { S1, S2, stride, w, h };
}

/**
 * 格内平整度：每格取中间 70% 区域（躲开格线附近的过渡像素），求该区域
 * v = R+G+B 的 RMS 偏差（√方差）。切割正确时每格是平色 → 低；切偏时格内跨
 * 边界混色 → 高。它是"格线与真实格边界是否吻合"的无真值判据，用于格数微调打分。
 *
 * 实现为积分图（S1/S2）：tables 缺省时内部建表（单次调用够用）；refineGridCount
 * 这类多候选打分应先 buildFlatnessTables 建一次再传入，每格打分 O(1) ——
 * 旧版 MAD 要对每个候选格数把全图像素重扫两遍（±2 微调 = 10 个候选 × 2 遍
 * 全分辨率扫描）。RMS 与 MAD 同为散布度量，相对决策不变。
 */
export function cellFlatness(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  cutsX: number[],
  cutsY: number[],
  tables?: FlatnessTables,
): number {
  let S1: Float64Array;
  let S2: Float64Array;
  let stride: number;
  if (tables && tables.w === w && tables.h === h) {
    S1 = tables.S1;
    S2 = tables.S2;
    stride = tables.stride;
  } else {
    const built = buildFlatnessTables(rgba, w, h);
    S1 = built.S1;
    S2 = built.S2;
    stride = built.stride;
  }
  let acc = 0;
  let cells = 0;
  for (let r = 0; r < cutsY.length - 1; r++) {
    const y0 = cutsY[r];
    const y1 = cutsY[r + 1];
    const my = (y1 - y0) * 0.15;
    const ya = Math.max(0, Math.ceil(y0 + my));
    const yb = Math.min(h - 1, Math.floor(y1 - my));
    if (yb <= ya) continue;
    for (let c = 0; c < cutsX.length - 1; c++) {
      const x0 = cutsX[c];
      const x1 = cutsX[c + 1];
      const mx = (x1 - x0) * 0.15;
      const xa = Math.max(0, Math.ceil(x0 + mx));
      const xb = Math.min(w - 1, Math.floor(x1 - mx));
      if (xb <= xa) continue;
      // 子矩形 [xa..xb] × [ya..yb]（含端点）的 S1/S2 与面积
      const area = (xb - xa + 1) * (yb - ya + 1);
      const bb = (yb + 1) * stride + (xb + 1);
      const bl = (yb + 1) * stride + xa;
      const tr = ya * stride + (xb + 1);
      const tl = ya * stride + xa;
      const s1 = S1[bb] - S1[bl] - S1[tr] + S1[tl];
      const s2 = S2[bb] - S2[bl] - S2[tr] + S2[tl];
      const mean = s1 / area;
      const variance = Math.max(0, s2 / area - mean * mean);
      acc += Math.sqrt(variance);
      cells++;
    }
  }
  return cells > 0 ? acc / cells : Infinity;
}

export interface RefineCountOptions {
  /** 微调半径（±格数，默认 2） */
  maxDelta?: number;
  /** 采纳门槛：候选分数须 ≤ 检测格数分数 × 该值（默认 0.85，即至少改善 15%） */
  minGain?: number;
  /** 格距搜索半径（默认 0.08）：格数与真实格距不一致时也要能测到真实格距，
   *  所以这里比生产拟合（0.03）放宽；否则候选格数全被窗口夹住，无从比较 */
  searchRatio?: number;
  /** 预计算梯度剖面（透传给每次 fitLattice；同 refineGridCount 多候选共享，见 FitLatticeOptions.profiles） */
  profiles?: { col: Float64Array; row: Float64Array };
}

/**
 * 格数微调：检测格数偶尔差 1~2 格（与真实格距反推的格数不一致），此时残差会
 * 全落在最末一格/行——那一格被合并了几列源像素（实测 b.png y 轴 43→42 可把
 * 格内平整度从 11.7 降到 2.0）。这里在 ±maxDelta 内按"格内平整度"择优：
 *  - 只采纳改善 ≥15% 的候选（平分/微小差异保持检测值，避免无谓改动）；
 *  - 多个候选同样好时取**离检测格数最近**的；
 *  - 检测格数自身拟合失败（格线不清）时不改 —— 退回 extent/格数均分更安全。
 * 半径限定在 ±2，不会跨到亚周期（真格 1/3 那种）上去。
 *
 * ⚠️ 必须在**全分辨率**区域上打分：≤512 检测副本会把"末格被合并"的色散平均掉
 * （实测 b.png y 轴 43 格：全分辨率 6.33 vs 41 格 2.28；512 副本只有 2.47 vs 2.28，
 * 信号不足以触发采纳）。判据对"格数偏少导致末格吞掉几列"最敏感；对"格数多 1"这种
 * 只把某格一分为二的情形不敏感（切点仍落在真实格内，属可接受的轻微多余行/列）。
 *
 * @param rgba 全分辨率内容区域
 * @param cols/rows 检测格数
 * @returns 微调后的格数（未采纳任何候选时原样返回）
 */
export function refineGridCount(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number,
  opts?: RefineCountOptions,
): { cols: number; rows: number } {
  const maxDelta = opts?.maxDelta ?? 2;
  const minGain = opts?.minGain ?? 0.85;
  const searchRatio = opts?.searchRatio ?? 0.08;
  // 检测格数自身都拟合不出清晰格线 → 不微调（走 extent/格数 均分兜底更安全）
  if (!fitLattice(rgba, w, h, cols, rows, { searchRatio, profiles: opts?.profiles })) return { cols, rows };

  // 平整度积分表建一次，全部候选共享（每候选 O(格数) 打分）
  const flatnessTables = buildFlatnessTables(rgba, w, h);

  const refine = (axis: "x" | "y"): number => {
    const base = axis === "x" ? cols : rows;
    const candidates: { count: number; score: number }[] = [];
    for (let d = -maxDelta; d <= maxDelta; d++) {
      const n = base + d;
      if (n < 2 || n > 400) continue;
      const c = axis === "x" ? n : cols;
      const r = axis === "y" ? n : rows;
      const fit = fitLattice(rgba, w, h, c, r, { searchRatio, profiles: opts?.profiles });
      candidates.push({
        count: n,
        score: fit ? cellFlatness(rgba, w, h, fit.cutsX, fit.cutsY, flatnessTables) : Infinity,
      });
    }
    const baseScore = candidates.find((v) => v.count === base)?.score ?? Infinity;
    if (!(baseScore < Infinity)) return base;
    const threshold = baseScore * minGain;
    // 达标候选里取离检测格数最近的（同样好时不做无谓改动）；一个都没达标就保持检测值
    let chosen = base;
    let bestDist = Infinity;
    for (const v of candidates) {
      if (!(v.score < Infinity) || v.score > threshold) continue;
      const dist = Math.abs(v.count - base);
      if (dist < bestDist) {
        bestDist = dist;
        chosen = v.count;
      }
    }
    return chosen;
  };

  return { cols: refine("x"), rows: refine("y") };
}

/**
 * 亚像素格距拟合入口：给定格数，返回每轴的分割线（区域局部坐标）。
 *
 * 输入建议为**全分辨率**的内容区域（bbox 裁掉空白边距后的 RGBA），
 * 这样格距与分割线直接就在"将被采样的像素"坐标系里，无需缩放换算。
 * 两轴都拟合失败才返回 null；单轴失败时该轴退化为均匀分割（support=0）。
 */
export function fitLattice(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number,
  opts?: FitLatticeOptions,
): LatticeFit | null {
  const { col, row } = opts?.profiles ?? gradientProfiles(rgba, w, h);
  const profX = gaussianFilter1d(col, 1.0);
  const profY = gaussianFilter1d(row, 1.0);
  const fx = cols >= 2 ? fitAxisLattice(profX, cols, opts) : null;
  const fy = rows >= 2 ? fitAxisLattice(profY, rows, opts) : null;
  if (!fx && !fy) return null;
  return {
    cutsX: cutSequence(profX, w, cols, fx, opts),
    cutsY: cutSequence(profY, h, rows, fy, opts),
    stepX: fx ? fx.step : w / cols,
    stepY: fy ? fy.step : h / rows,
    supportX: fx ? fx.support : 0,
    supportY: fy ? fy.support : 0,
  };
}

