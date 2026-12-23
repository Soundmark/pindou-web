/**
 * 纸面网格估计器（paperGrid）——AI「格线纸像素画」的亚像素格数兜底
 *
 * 针对的失效场景（见 detect.ts / lattice.ts 的兜底链路）：
 * AI 生成的像素画常整幅铺一层**细波浪格线**当底纸，线的对比度极低（实测
 * 253 vs 238，约 6%），且 AI 渲染的"像素块"内部还有软渐变。这类图上：
 *  - 轴梯度剖面峰被碎峰（软渐变 + 波浪线）淹没，lattice 的 SNR 门
 *    （峰均值/剖面均值）会以极小差距失手——实测本图 y 轴 1.483 vs 阈值 1.5；
 *  - arbitration 的 localCount / refineCount 计数被噪声带走（实测 78×59，
 *    真值 ≈78×63，整幅竖向压扁 7%）。
 *
 * 观察：格线虽弱，却**整幅周期**存在。把它按"浅色 + 低饱和"掩膜挑出来，逐行/
 * 逐列取均值，弱信号会被大量像素平均显著提纯（本图纸面占 34% 像素，
 * 去趋势后剖面标准差 ≈2.8/2.1，而单像素噪声 ~10）。于是改用 ACF 的
 * **第一个局部极大**定基频——**不能取最大峰**：倍频处 ACF 同样高，
 * 实测"谐波梳打分取最大"会把 4× 倍频选成最优（y 轴 27.56 而非 6.96），
 * 而"取第一个局部极大"在本图与 a.jpg 上都直接命中真值。
 *
 * 精度：在**全分辨率**上跑比在 ≤512 降采样副本上跑明显更准（本图全分辨率
 * 78.15→78 / 63.16→63，512 副本 77.44→77 / 63.96→64）。降采样会混叠掉
 * 弱格线、并让 lag 量化变粗，所以调用方应尽量传全分辨率内容区
 * （与 refineGridCount / fitLattice 的既有取向一致）。
 *
 * 门控（**两轴全部满足**才返回，否则 null，调用方退回原逻辑）：
 *  1. 纸面覆盖率 ≥ COVER_MIN（两轴）——无浅色低饱和区域的照片/密集画作直接弃权；
 *  2. 首个 ACF 局部极大 ≥ ACF_PEAK_MIN（两轴）——无周期结构直接弃权；
 *  3. 格数 ∈ [MIN_COUNT, MAX_COUNT]，格纵横比 ∈ [ASPECT_MIN, ASPECT_MAX]。
 *
 * 误报防护：本模块**只给格数**，格线仍由调用方的 fitLattice 按真实格距拟合；
 * 且**绝不可单独提升为 high**——它在 a.jpg（真值 45×61）上曾给出高分的错解，
 * 只能与既有门控并列使用（见 pixelFixer/index.ts 的兜底顺序）。
 */

import { parabolicPeak } from "./num";

export interface PaperGridResult {
  cols: number;
  rows: number;
  /** 亚像素格距（调用方坐标系像素） */
  stepX: number;
  stepY: number;
  /** 格线相位（列方向 / 行方向偏移，调用方坐标系像素） */
  phaseX: number;
  phaseY: number;
  /** 首个 ACF 局部极大的高度（0..1），作为可信度参考 */
  peakX: number;
  peakY: number;
}

/** 首个 ACF 局部极大的下限。真格线：本图 0.55/0.57、a.jpg 0.65/0.62；负例（不规则马赛克）≤0.12 */
const ACF_PEAK_MIN = 0.25;
/** 纸面覆盖率下限：该轴有足够纸面像素参与平均的行/列占比 */
const COVER_MIN = 0.5;
/** 单行/单列纸面像素数下限（占正交轴长度的比例），低于则视为该行/列无纸面 */
const ROW_PAPER_MIN = 0.2;
/** 去趋势窗口 = max(DETREND_MIN, extent × DETREND_RATIO) */
const DETREND_MIN = 16;
const DETREND_RATIO = 0.04;
/** ACF 最大 lag 上限（长 lag 采样点太少，且格数门控已限制到 MAX_COUNT） */
const ACF_MAX_LAG = 400;
/** 参与最小二乘的谐波峰下限 */
const HARM_MIN = 0.08;
/** 谐波搜索上限 = p0 × HARM_MAX_MUL */
const HARM_MAX_MUL = 8.5;
/** 谐波归属容差（|lag − k·p0| ≤ 容差 × p0） */
const HARM_TOL = 0.35;
/** 最小谐波数：少于 3 个就不足以精修，退回 p0 */
const HARM_MIN_COUNT = 3;
/**
 * 整数格数精修的邻域半径。格数是整数，而最小二乘得到的 pitch 会有零点几
 * 分之一的偏置（实测 a.jpg：23.478 vs 真 24.0 → 46 而非 45），在邻域内
 * 按 ACF 谐波能量择优可以拉回。**必须是局部邻域**：放宽会跳回倍频
 * （1358/39 与 1358/78 的谐波项都落在格线上，能量同样高，见文件头）。
 */
const COMB_SPAN = 1;

const MIN_COUNT = 8;
const MAX_COUNT = 200;
/** 格纵横比合法范围（防把非方格纹理当格，与 lattice.ts 同值） */
const ASPECT_MIN = 0.5;
const ASPECT_MAX = 2.0;
/** 内容区裁剪：非空白像素的外接矩形（阈值与 bbox.ts 一致："白 ≈ 透明背景"） */
const BLANK_THRESH = 248;
/** 内容覆盖超过此比例视为无边距可裁，用整幅 */
const MIN_COVER_RATIO = 0.95;

export interface GridRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * 内容区（非空白像素外接矩形）——与 bbox.ts 的 contentBBox 同判定，
 * 但**总是**返回一个区域（无边距可裁时返回整幅），因为纸面法的格数 = 内容区宽度/格距，
 * 边距会被数成格子（与 bbox.ts 文件头描述的问题同源）。
 * 内置而不是交给调用方：客户端会先裁 bbox、云函数不裁，两端各自为政会出现
 * "服务端检出、客户端检不出"的分歧，所以统一在这里收口。
 */
export function contentRegion(rgba: Uint8ClampedArray, w: number, h: number): GridRegion {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  let content = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (rgba[i + 3] < 128) continue;
      if (rgba[i] >= BLANK_THRESH && rgba[i + 1] >= BLANK_THRESH && rgba[i + 2] >= BLANK_THRESH) continue;
      content++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (content === 0 || maxX < 0) return { x: 0, y: 0, w, h };
  const rw = maxX - minX + 1;
  const rh = maxY - minY + 1;
  if (rw * rh >= MIN_COVER_RATIO * w * h) return { x: 0, y: 0, w, h };
  return { x: minX, y: minY, w: rw, h: rh };
}

/** 纸面判定：浅色 + 低饱和（对比 bbox.ts 的"白 ≈ 透明背景"约定，这里放宽到 190 以容纳纸面阴影） */
function isPaper(rgba: Uint8ClampedArray, i: number): boolean {
  if (rgba[i + 3] < 128) return false;
  const r = rgba[i];
  const g = rgba[i + 1];
  const b = rgba[i + 2];
  const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
  const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
  return mn >= 190 && mx - mn <= 22;
}

/**
 * 纸面掩膜轴剖面：只累加**内容区**内纸面像素的亮度。
 * axis=0 → 逐列均值（指示垂直格线）；axis=1 → 逐行均值（指示水平格线）。
 * 返回 { profile, coverage }；profile 中无纸面的位置为 NaN。
 */
export function paperAxialProfile(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  axis: 0 | 1,
  region?: GridRegion,
): { profile: Float64Array; coverage: number } {
  const rg = region ?? { x: 0, y: 0, w, h };
  const n = axis === 0 ? rg.w : rg.h;
  const other = axis === 0 ? rg.h : rg.w;
  const sum = new Float64Array(n);
  const cnt = new Float64Array(n);
  for (let y = rg.y; y < rg.y + rg.h; y++) {
    const rowBase = y * w * 4;
    for (let x = rg.x; x < rg.x + rg.w; x++) {
      const i = rowBase + x * 4;
      if (!isPaper(rgba, i)) continue;
      const k = axis === 0 ? x - rg.x : y - rg.y;
      sum[k] += 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
      cnt[k]++;
    }
  }
  const need = other * ROW_PAPER_MIN;
  const profile = new Float64Array(n).fill(NaN);
  let covered = 0;
  for (let i = 0; i < n; i++) {
    if (cnt[i] > need) {
      profile[i] = sum[i] / cnt[i];
      covered++;
    }
  }
  return { profile, coverage: covered / n };
}

/** 滑动均值去趋势（NaN 位保持 NaN）：慢变阴影/光照是低频，格线是高频，去掉低频才看得到周期 */
function detrend(p: Float64Array, win: number): Float64Array {
  const n = p.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (isNaN(p[i])) {
      out[i] = NaN;
      continue;
    }
    let s = 0;
    let c = 0;
    const lo = Math.max(0, i - win);
    const hi = Math.min(n - 1, i + win);
    for (let k = lo; k <= hi; k++) {
      if (!isNaN(p[k])) {
        s += p[k];
        c++;
      }
    }
    out[i] = p[i] - s / c;
  }
  return out;
}

/** 自相关（归一化，NaN 感知）。只用两侧都有值的重叠区，重叠太少的 lag 记 NaN。 */
function autocorrelation(p: Float64Array, maxLag: number): Float64Array {
  const n = p.length;
  let v0 = 0;
  let c0 = 0;
  for (let i = 0; i < n; i++) {
    if (!isNaN(p[i])) {
      v0 += p[i] * p[i];
      c0++;
    }
  }
  const out = new Float64Array(maxLag).fill(NaN);
  if (c0 === 0) return out;
  const m = v0 / c0;
  for (let lag = 1; lag < maxLag; lag++) {
    let s = 0;
    let c = 0;
    for (let i = 0; i + lag < n; i++) {
      if (!isNaN(p[i]) && !isNaN(p[i + lag])) {
        s += p[i] * p[i + lag];
        c++;
      }
    }
    if (c > n * 0.25) out[lag] = s / c / m;
  }
  return out;
}

const IDX: Float64Array = (() => {
  const a = new Float64Array(ACF_MAX_LAG);
  for (let i = 0; i < a.length; i++) a[i] = i;
  return a;
})();

/** 首个 ≥ thr 的 ACF 局部极大（亚像素位置）；找不到返回 null。取"第一个"而非"最大"，避免挑到倍频。 */
function firstAcfPeak(acf: Float64Array, loLag: number, hiLag: number, thr: number): { lag: number; value: number } | null {
  const lo = Math.max(2, Math.ceil(loLag));
  const hi = Math.min(acf.length - 2, Math.floor(hiLag));
  for (let lag = lo; lag <= hi; lag++) {
    const v = acf[lag];
    if (isNaN(v)) continue;
    if (v >= acf[lag - 1] && v > acf[lag + 1] && v >= thr) {
      return { lag: parabolicPeak(IDX, acf, lag), value: v };
    }
  }
  return null;
}

/**
 * 多谐波最小二乘精修格距：峰位应落在 k·pitch 上，用过原点最小二乘
 * pitch = Σk·lag_k / Σk² 求斜率。比单看第一个 lag 准得多
 * （单 lag 的抛物线插值受降采样/噪声影响，实测本图 x 轴 17.53 vs 真 17.38）。
 * 谐波数不足 3 时退回 p0。
 */
function refinePitchByHarmonics(acf: Float64Array, p0: number): { pitch: number; harmonics: number } {
  const byOrder = new Map<number, number>();
  const lo = Math.max(2, Math.floor(p0 * 0.8));
  const hi = Math.min(acf.length - 2, Math.ceil(p0 * HARM_MAX_MUL));
  for (let lag = lo; lag <= hi; lag++) {
    const v = acf[lag];
    if (isNaN(v) || v < HARM_MIN) continue;
    if (!(v >= acf[lag - 1] && v > acf[lag + 1])) continue;
    const pos = parabolicPeak(IDX, acf, lag);
    const k = Math.round(pos / p0);
    if (k < 1 || Math.abs(pos - k * p0) > HARM_TOL * p0) continue;
    if (!byOrder.has(k)) byOrder.set(k, pos);
  }
  if (byOrder.size < HARM_MIN_COUNT) return { pitch: p0, harmonics: byOrder.size };
  let skl = 0;
  let skk = 0;
  for (const [k, pos] of byOrder) {
    skl += k * pos;
    skk += k * k;
  }
  return { pitch: skl / skk, harmonics: byOrder.size };
}

/** ACF 在 "格数为 count" 的谐波位置上的平均能量（越高说明该整数格数越是真周期） */
function combEnergy(acf: Float64Array, count: number, extent: number): number {
  const pitch = extent / count;
  let s = 0;
  let c = 0;
  for (let k = 1; k * pitch < Math.min(acf.length - 2, extent * 0.75); k++) {
    const pos = k * pitch;
    const i = Math.floor(pos);
    if (i + 1 >= acf.length) break;
    const f = pos - i;
    const v = acf[i] * (1 - f) + acf[i + 1] * f;
    if (isNaN(v)) continue;
    s += v;
    c++;
    if (c >= 10) break;
  }
  return c >= 3 ? s / c : -Infinity;
}

/** 能量最大化相位：找偏移使 Σ|去趋势剖面| 在 offset + k·spacing 上取最大（取绝对值，免受格线亮/暗极性影响） */
function energyPhase(det: Float64Array, spacing: number): number {
  const s = Math.max(1, Math.round(spacing));
  let best = 0;
  let bestE = -Infinity;
  for (let o = 0; o < s; o++) {
    let e = 0;
    for (let k = o; k < det.length; k += s) {
      if (!isNaN(det[k])) e += Math.abs(det[k]);
    }
    if (e > bestE) {
      bestE = e;
      best = o;
    }
  }
  return best;
}

function estimateAxis(rgba: Uint8ClampedArray, w: number, h: number, axis: 0 | 1, rg: GridRegion): {
  count: number;
  step: number;
  phase: number;
  peak: number;
} | null {
  const extent = axis === 0 ? rg.w : rg.h;
  const { profile, coverage } = paperAxialProfile(rgba, w, h, axis, rg);
  if (coverage < COVER_MIN) return null;
  const det = detrend(profile, Math.max(DETREND_MIN, Math.round(extent * DETREND_RATIO)));
  const acf = autocorrelation(det, Math.min(extent - 2, ACF_MAX_LAG));
  const loPitch = Math.max(3, extent / MAX_COUNT);
  const hiPitch = extent / MIN_COUNT;
  const fp = firstAcfPeak(acf, loPitch, hiPitch, ACF_PEAK_MIN);
  if (!fp) return null;
  const { pitch } = refinePitchByHarmonics(acf, fp.lag);
  let count = Math.round(extent / pitch);
  // 整数格数在 ±COMB_SPAN 内按谐波能量择优（严格更优才改，平票保持原值）
  let bestE = combEnergy(acf, count, extent);
  for (let d = -COMB_SPAN; d <= COMB_SPAN; d++) {
    const cand = count + d;
    if (cand < MIN_COUNT || cand > MAX_COUNT) continue;
    const e = combEnergy(acf, cand, extent);
    if (e > bestE) {
      bestE = e;
      count = cand;
    }
  }
  if (count < MIN_COUNT || count > MAX_COUNT) return null;
  return { count, step: extent / count, phase: energyPhase(det, extent / count), peak: fp.value };
}

/**
 * 估计整幅图的格数（仅识别格数，不做格线拟合）。
 * 内部先裁到内容区（见 contentRegion），再在**全分辨率**上估计——精度明显优于
 * ≤512 副本（实测同一张图全分辨率 78×63、512 副本 77×63）。
 * 返回 null 表示证据不足（调用方退回原逻辑），不是"检测失败"。
 */
export function estimatePaperGrid(rgba: Uint8ClampedArray, w: number, h: number): PaperGridResult | null {
  if (w < MIN_COUNT * 2 || h < MIN_COUNT * 2) return null;
  const rg = contentRegion(rgba, w, h);
  if (rg.w < MIN_COUNT * 2 || rg.h < MIN_COUNT * 2) return null;
  const ax = estimateAxis(rgba, w, h, 0, rg);
  const ay = estimateAxis(rgba, w, h, 1, rg);
  if (!ax || !ay) return null;
  // 格纵横比守卫：两轴格距差太多说明有一轴锁错了周期（如锁到 2× 倍频）
  const aspect = ax.step / ay.step;
  if (aspect < ASPECT_MIN || aspect > ASPECT_MAX) return null;
  return {
    cols: ax.count,
    rows: ay.count,
    stepX: ax.step,
    stepY: ay.step,
    phaseX: ax.phase,
    phaseY: ay.phase,
    peakX: ax.peak,
    peakY: ay.peak,
  };
}
