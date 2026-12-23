/**
 * 数值助手：从 numpy/scipy 移植的 1D 数组操作
 *
 * 覆盖 pixelFixer 各检测器需要的基础原语：
 *  interp1d / percentile / median / findPeaks / gaussianFilter1d /
 *  maximumFilter1d / medianFilter1d / boxFilterRows / medianBlur3x3 /
 *  parabolicPeak / eighSymmetric（Jacobi，reconsearch PCA 用）
 */

/** np.interp：分段线性插值，x 超出范围时夹取端点（xp 需递增）。 */
export function interp1d(xp: ArrayLike<number>, yp: ArrayLike<number>, x: number): number {
  const n = xp.length;
  if (n === 0) return NaN;
  if (x <= xp[0]) return yp[0];
  if (x >= xp[n - 1]) return yp[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xp[mid] <= x) lo = mid;
    else hi = mid;
  }
  const x0 = xp[lo];
  const x1 = xp[hi];
  const f = (x - x0) / (x1 - x0 || 1e-12);
  return yp[lo] * (1 - f) + yp[hi] * f;
}

/** numpy.percentile（线性插值法）。q 0..100。 */
export function percentile(arr: ArrayLike<number>, q: number): number {
  const n = arr.length;
  if (n === 0) return NaN;
  const sorted = Array.from(arr).sort((a, b) => a - b);
  const pos = (q / 100) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const f = pos - lo;
  if (lo === hi) return sorted[lo];
  return sorted[lo] * (1 - f) + sorted[hi] * f;
}

export function median(arr: ArrayLike<number>): number {
  const n = arr.length;
  if (n === 0) return NaN;
  const sorted = Array.from(arr).sort((a, b) => a - b);
  const mid = n >> 1;
  return n % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

/** 布尔向量到索引数组 */
function whereBool(mask: boolean[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < mask.length; i++) if (mask[i]) out.push(i);
  return out;
}

export interface FindPeaksResult {
  peaks: number[];
  peakHeights: number[];
}

/**
 * 近似 scipy.signal.find_peaks（1D），支持 height 阈值与最小间距 distance。
 * 平台区取中间下标；distance 冲突时保留较高峰。
 */
export function findPeaks(x: ArrayLike<number>, height?: number, distance = 1): FindPeaksResult {
  const n = x.length;
  const isPeak: boolean[] = new Array(n).fill(false);
  // 平台处理：值 >= 邻居，且非平台内全部相等时的冗余点
  for (let i = 0; i < n; i++) {
    const v = x[i];
    const left = i > 0 ? x[i - 1] : -Infinity;
    const right = i < n - 1 ? x[i + 1] : -Infinity;
    // scipy 风格：至少一边严格小；两边相等（平台）记作候选，稍后去重
    if (v >= left && v >= right && (v > left || v > right)) isPeak[i] = true;
  }
  // 平台去重：连续相等段只保留中间下标（近似 scipy）
  for (let i = 0; i < n; i++) {
    if (!isPeak[i]) continue;
    let j = i;
    while (j + 1 < n && isPeak[j + 1] && x[j + 1] === x[i]) j++;
    if (j > i) {
      // 该段 [i..j] 全相等：只保留中间
      for (let k = i; k <= j; k++) isPeak[k] = false;
      isPeak[(i + j) >> 1] = true;
    }
    i = j;
  }
  let peaks = whereBool(isPeak);
  if (height !== undefined) {
    peaks = peaks.filter((p) => x[p] >= height);
  }
  // distance 去重：按值降序，保留最高，删除窗口内其他
  if (distance > 1) {
    peaks.sort((a, b) => x[b] - x[a]);
    const kept: number[] = [];
    for (const p of peaks) {
      if (kept.some((q) => Math.abs(q - p) < distance)) continue;
      kept.push(p);
    }
    peaks = kept.sort((a, b) => a - b);
  }
  return { peaks, peakHeights: peaks.map((p) => x[p]) };
}

/** reflect 边界索引（scipy 'reflect'，不重复边缘值） */
function reflectIndex(j: number, n: number): number {
  if (n <= 1) return 0;
  const period = 2 * (n - 1);
  let k = ((j % period) + period) % period;
  if (k >= n) k = period - k;
  return k;
}

/** nearest 边界索引（夹取） */
function nearestIndex(j: number, n: number): number {
  return Math.max(0, Math.min(n - 1, j));
}

/** 1D 高斯滤波（scipy.ndimage.gaussian_filter1d，默认 truncate=4、reflect 边界） */
export function gaussianFilter1d(x: ArrayLike<number>, sigma: number): Float64Array {
  const n = x.length;
  if (n === 0) return new Float64Array(0);
  if (sigma <= 0) return Float64Array.from(x);
  const radius = Math.ceil(4 * sigma);
  const kw = 2 * radius + 1;
  const kernel = new Float64Array(kw);
  let sum = 0;
  for (let i = 0; i < kw; i++) {
    const t = i - radius;
    const w = Math.exp(-0.5 * (t / sigma) ** 2);
    kernel[i] = w;
    sum += w;
  }
  for (let i = 0; i < kw; i++) kernel[i] /= sum;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let acc = 0;
    for (let k = 0; k < kw; k++) {
      const idx = reflectIndex(i + (k - radius), n);
      acc += kernel[k] * x[idx];
    }
    out[i] = acc;
  }
  return out;
}

/** 1D 滑动窗口最大值（scipy.ndimage.maximum_filter1d，reflect 边界），单调队列 O(n) */
export function maximumFilter1d(x: ArrayLike<number>, size: number): Float64Array {
  const n = x.length;
  const out = new Float64Array(n);
  const half = size >> 1;
  // 对每个输出位置，窗口 [i-half, i+half] 反射展开，取 max（小数组直接用暴力，n 一般 ≤ extent）
  for (let i = 0; i < n; i++) {
    let m = -Infinity;
    for (let d = -half; d <= half; d++) {
      const v = x[reflectIndex(i + d, n)];
      if (v > m) m = v;
    }
    out[i] = m;
  }
  return out;
}

/** 1D 中值滤波（scipy.ndimage.median_filter 1D，边界 mode: 'nearest'|'reflect'） */
export function medianFilter1d(
  x: ArrayLike<number>,
  size: number,
  mode: "nearest" | "reflect" = "nearest",
): Float64Array {
  const n = x.length;
  const out = new Float64Array(n);
  const half = size >> 1;
  const idxFn = mode === "nearest" ? nearestIndex : reflectIndex;
  const win: number[] = [];
  for (let i = 0; i < n; i++) {
    win.length = 0;
    for (let d = -half; d <= half; d++) win.push(x[idxFn(i + d, n)]);
    win.sort((a, b) => a - b);
    out[i] = win[win.length >> 1];
  }
  return out;
}

/**
 * 沿行方向的盒式平均（cv2.boxFilter，kernel=(1, coh)，BORDER_REPLICATE）。
 * 对 (rows, cols) 矩阵，沿 axis0 每列取 coh 行的滑动均值，边界复制。
 */
export function boxFilterRows(data: ArrayLike<number>, rows: number, cols: number, coh: number): Float64Array {
  const out = new Float64Array(rows * cols);
  const half = coh >> 1;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let sum = 0;
      for (let d = -half; d <= half; d++) {
        const rr = nearestIndex(r + d, rows);
        sum += data[rr * cols + c];
      }
      out[r * cols + c] = sum / coh;
    }
  }
  return out;
}

/**
 * 3×3 中值滤波（cv2.medianBlur(img, 3)），复制边界。
 * src 为平坦数组，每像素 channels 个通道；逐通道处理。
 */
export function medianBlur3x3(
  src: ArrayLike<number>,
  rows: number,
  cols: number,
  channels: number,
): Float64Array {
  const out = new Float64Array(rows * cols * channels);
  const win: number[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      for (let ch = 0; ch < channels; ch++) {
        win.length = 0;
        for (let dr = -1; dr <= 1; dr++) {
          const rr = nearestIndex(r + dr, rows);
          for (let dc = -1; dc <= 1; dc++) {
            const cc = nearestIndex(c + dc, cols);
            win.push(src[(rr * cols + cc) * channels + ch]);
          }
        }
        win.sort((a, b) => a - b);
        out[(r * cols + c) * channels + ch] = win[4];
      }
    }
  }
  return out;
}

/** 抛物线亚像素峰值偏移（返回相对 x 轴的插值位置） */
export function parabolicPeak(xArr: ArrayLike<number>, yArr: ArrayLike<number>, i: number): number {
  if (i > 0 && i < xArr.length - 1) {
    const y0 = yArr[i - 1];
    const y1 = yArr[i];
    const y2 = yArr[i + 1];
    const denom = y0 - 2 * y1 + y2;
    if (Math.abs(denom) > 1e-12) {
      const off = Math.max(-1, Math.min(1, 0.5 * (y0 - y2) / denom));
      return xArr[i] + off * (xArr[1] - xArr[0]);
    }
  }
  return xArr[i];
}

/** 对称矩阵 Jacobi 特征分解（reconsearch PCA 用，返回特征值与特征向量列） */
export function eighSymmetric(
  a: Float64Array,
  n: number,
  maxSweeps = 100,
): { values: Float64Array; vectors: Float64Array } {
  // a 为上三角存储（对称），就地拷贝为完整矩阵
  const aMat = new Float64Array(n * n);
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) aMat[i * n + j] = a[Math.max(i, j) * (Math.max(i, j) + 1) / 2 + Math.min(i, j)];
  const v = new Float64Array(n * n);
  for (let i = 0; i < n; i++) v[i * n + i] = 1;

  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++)
      for (let q = p + 1; q < n; q++) off += aMat[p * n + q] ** 2;
    if (off < 1e-24) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = aMat[p * n + q];
        if (Math.abs(apq) < 1e-15) continue;
        const app = aMat[p * n + p];
        const aqq = aMat[q * n + q];
        const tau = (aqq - app) / (2 * apq);
        const t = Math.sign(tau) / (Math.abs(tau) + Math.sqrt(1 + tau * tau));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = aMat[k * n + p];
          const akq = aMat[k * n + q];
          aMat[k * n + p] = c * akp - s * akq;
          aMat[k * n + q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = aMat[p * n + k];
          const aqk = aMat[q * n + k];
          aMat[p * n + k] = c * apk - s * aqk;
          aMat[q * n + k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = v[k * n + p];
          const vkq = v[k * n + q];
          v[k * n + p] = c * vkp - s * vkq;
          v[k * n + q] = s * vkp + c * vkq;
        }
      }
    }
  }
  const values = new Float64Array(n);
  for (let i = 0; i < n; i++) values[i] = aMat[i * n + i];
  return { values, vectors: v };
}

/** argmax（返回第一个最大下标） */
export function argmax(arr: ArrayLike<number>): number {
  let best = 0;
  let bv = arr[0];
  for (let i = 1; i < arr.length; i++) {
    if (arr[i] > bv) {
      bv = arr[i];
      best = i;
    }
  }
  return best;
}
