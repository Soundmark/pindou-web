/**
 * 基频提升（fundamental promotion）：拒绝亚周期（约数）网格锁定。
 *
 * 背景：检测管线没有任何"基频优先于约数周期"的保护——autocorr 亚谐波抑制只防
 * 倍数不防约数；selfsim 有主动除数下探；仲裁在合格候选中取最小 step；单检测器
 * 快速路径门槛对约数近乎无效。结果：一个"肉眼一格"的格子可被识别成 3×3 个小格
 * （P/3 锁定），最终渲染出 9 个同色小格。
 *
 * 证据函数：**边界强度对比**（boundary strength ratio）。
 * 若把步长从 s 提升到 m·s，对比两种边界的平均色差强度（|ΔR|+|ΔG|+|ΔB|）：
 *  - m·s 的格子边缘边界（每 m·s 处）；
 *  - m·s 大格内部的细边界（s, 2s, ..., (m-1)·s 处，即亚结构/纹理）。
 * 若"格子边缘 ≫ 内部纹理"（比值 ≥ k≈1.4），说明 m·s 是一个真实更粗的格、
 * 内部只是细微纹理 → 提升 ✓（对齐均匀格被误锁 P/3 时内部≈0，比值巨大同样提升）。
 * 若两者相当（真亚结构 / 棋盘 2P / 相邻异色平色格），比值 ≈ 1 → 不提升 ✓。
 * 提升条件：max(边界强度) ≥ minBoundary（绝对下限，防无结构区域），且
 * 边界强度 ≥ k × 内部纹理强度。从 m=6 向下取最大合格倍数
 * （约束 2 ≤ m·s ≤ min(24, 最长边/4)）。
 *
 * 零外部依赖（无 Taro/React），可在回归脚本的独立 tsconfig 下编译。
 */

export interface PromoteOptions {
  /** 边界强度 / 内部纹理强度比值下限（默认 1.4）：真实粗格边缘显著强于内部纹理才提升 */
  strengthRatio?: number;
  /** 提升后 m·s 格子边缘的平均色差强度下限（默认 30） */
  minBoundary?: number;
  /** 允许的最小步长（默认 2，与各检测器 MIN_STEP 一致） */
  minStep?: number;
  /** 允许的最大步长（默认 min(64, 最长边/3)。可大于各检测器扫描上限 MAX_STEP=24，
   *  因为提升是验证"m·s 是否为真实更粗格"，无需检测器先扫到该步长） */
  maxStep?: number;
  /** 尝试的最大倍数（默认 6） */
  maxMultiple?: number;
}

/** 边界平均色差强度：step s 的所有格子边界线两侧平均 |ΔR|+|ΔG|+|ΔB|。axis: 0=x，1=y。
 *  边界位置 b 两侧取相邻列/行（floor(b)-1 与 floor(b)），整数与分数步长都适用。 */
export function boundaryStrength(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  s: number,
  axis: 0 | 1,
): number {
  if (!(s >= 1)) return 0;
  const extent = axis === 0 ? w : h;
  const count = Math.max(0, Math.floor(extent / s) - 1);
  if (count === 0) return 0;
  let tot = 0, n = 0;
  for (let k = 1; k <= count; k++) {
    const b = k * s;
    if (axis === 0) {
      const x0 = Math.max(0, Math.floor(b) - 1);
      const x1 = Math.min(w - 1, Math.floor(b));
      if (x1 <= x0) continue;
      for (let y = 0; y < h; y++) {
        const i0 = (y * w + x0) * 4, i1 = (y * w + x1) * 4;
        if (rgba[i0 + 3] < 128 || rgba[i1 + 3] < 128) continue;
        tot += Math.abs(rgba[i0] - rgba[i1]) + Math.abs(rgba[i0 + 1] - rgba[i1 + 1]) + Math.abs(rgba[i0 + 2] - rgba[i1 + 2]);
        n++;
      }
    } else {
      const y0 = Math.max(0, Math.floor(b) - 1);
      const y1 = Math.min(h - 1, Math.floor(b));
      if (y1 <= y0) continue;
      for (let x = 0; x < w; x++) {
        const i0 = (y0 * w + x) * 4, i1 = (y1 * w + x) * 4;
        if (rgba[i0 + 3] < 128 || rgba[i1 + 3] < 128) continue;
        tot += Math.abs(rgba[i0] - rgba[i1]) + Math.abs(rgba[i0 + 1] - rgba[i1 + 1]) + Math.abs(rgba[i0 + 2] - rgba[i1 + 2]);
        n++;
      }
    }
  }
  return n > 0 ? tot / n : 0;
}

/** 内部最强纹理强度：step m·s 的大格内部细边界（s, 2s, ..., (m-1)·s）中
 *  最强的单条边界强度（逐条求均值后取 max）。
 *  用 max 而非均值：若内部某条细边界恰是真格边界（如 2P 大格内的 P 边界），
 *  它的强度与粗格边缘相当，必须据此拒绝提升，不能被弱纹理位置稀释。 */
function interiorStrength(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  s: number,
  m: number,
  axis: 0 | 1,
): number {
  if (!(s >= 1) || m <= 1) return 0;
  const extent = axis === 0 ? w : h;
  const cellSpan = m * s;
  const cellCount = Math.max(0, Math.floor(extent / cellSpan));
  if (cellCount === 0) return 0;
  let max = 0;
  for (let c = 0; c < cellCount; c++) {
    for (let k = 1; k < m; k++) {
      const b = c * cellSpan + k * s;
      if (b < 1 || b >= extent - 1) continue;
      let tot = 0, n = 0;
      if (axis === 0) {
        const x0 = Math.max(0, Math.floor(b) - 1);
        const x1 = Math.min(w - 1, Math.ceil(b));
        if (x1 <= x0) continue;
        for (let y = 0; y < h; y++) {
          const i0 = (y * w + x0) * 4, i1 = (y * w + x1) * 4;
          if (rgba[i0 + 3] < 128 || rgba[i1 + 3] < 128) continue;
          tot += Math.abs(rgba[i0] - rgba[i1]) + Math.abs(rgba[i0 + 1] - rgba[i1 + 1]) + Math.abs(rgba[i0 + 2] - rgba[i1 + 2]);
          n++;
        }
      } else {
        const y0 = Math.max(0, Math.floor(b) - 1);
        const y1 = Math.min(h - 1, Math.ceil(b));
        if (y1 <= y0) continue;
        for (let x = 0; x < w; x++) {
          const i0 = (y0 * w + x) * 4, i1 = (y1 * w + x) * 4;
          if (rgba[i0 + 3] < 128 || rgba[i1 + 3] < 128) continue;
          tot += Math.abs(rgba[i0] - rgba[i1]) + Math.abs(rgba[i0 + 1] - rgba[i1 + 1]) + Math.abs(rgba[i0 + 2] - rgba[i1 + 2]);
          n++;
        }
      }
      if (n > 0 && tot / n > max) max = tot / n;
    }
  }
  return max;
}

/**
 * 计数空间细化（仅全分辨率检测启用）：格数必为整数。软边缘图（平滑放大的
 * 像素画）在不同解码器下会让某轴步长漂移（如 3px/16 格 → 3.69px/13 格）。
 * 在检出格数 ±20% 的整数候选中，取步长 = extent/候选数，按该轴边界强度择优；
 * 平票保持原值。注意：大图检测会降采样（步长为分数），此时证据噪声大，
 * 不应启用——由调用方（detectGrid）传 fullRes 标记控制。
 */
export function refineCount(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  step: number,
  axis: 0 | 1,
  opts?: { windowRatio?: number; minStep?: number; maxStep?: number },
): number {
  if (!Number.isFinite(step) || step < 1) return Math.max(1, Math.round(step));
  const extent = axis === 0 ? w : h;
  const windowRatio = opts?.windowRatio ?? 0.2;
  const minStep = opts?.minStep ?? 2;
  const maxStep = opts?.maxStep ?? Math.min(24, Math.max(w, h) / 4);
  const c0 = Math.max(1, Math.round(extent / step));
  const window = Math.max(2, Math.round(c0 * windowRatio));
  let best = c0;
  let bestScore = boundaryStrength(rgba, w, h, extent / c0, axis);
  for (let cand = c0 - window; cand <= c0 + window; cand++) {
    if (cand < 1) continue;
    const s = extent / cand;
    if (s < minStep || s > maxStep) continue;
    const score = boundaryStrength(rgba, w, h, s, axis);
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  return best;
}

function promoteAxis(rgba: Uint8ClampedArray, w: number, h: number, s: number, opts: Required<PromoteOptions>): number {
  if (!Number.isFinite(s) || s < opts.minStep) return s;

  let out = s;
  for (let m = opts.maxMultiple; m >= 2; m--) {
    const ms = m * s;
    if (ms > opts.maxStep) continue;
    const bx = boundaryStrength(rgba, w, h, ms, 0);
    const by = boundaryStrength(rgba, w, h, ms, 1);
    const ix = interiorStrength(rgba, w, h, s, m, 0);
    const iy = interiorStrength(rgba, w, h, s, m, 1);
    // 粗格边缘需足够强（真实边界），且显著强于内部亚结构纹理（比值 ≥ strengthRatio）
    if (
      Math.max(bx, by) >= opts.minBoundary &&
      Math.max(bx, by) >= opts.strengthRatio * Math.max(ix, iy)
    ) {
      out = ms;
      break;
    }
  }
  return out;
}

/**
 * 基频提升：若 m·s（m=6..2）的格子边缘强度 ≥ k × 内部亚结构强度且 ≥ minBoundary，
 * 则提升到最大合格 m·s。返回提升后的 (sx, sy)；无证据时不改变。
 */
export function promoteFundamental(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  sx: number,
  sy: number,
  opts?: PromoteOptions,
): { sx: number; sy: number } {
  const merged: Required<PromoteOptions> = {
    strengthRatio: opts?.strengthRatio ?? 1.4,
    minBoundary: opts?.minBoundary ?? 30,
    minStep: opts?.minStep ?? 2,
    maxStep: opts?.maxStep ?? Math.min(64, Math.max(w, h) / 3),
    maxMultiple: opts?.maxMultiple ?? 6,
  };
  return {
    sx: promoteAxis(rgba, w, h, sx, merged),
    sy: promoteAxis(rgba, w, h, sy, merged),
  };
}