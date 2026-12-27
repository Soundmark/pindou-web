/**
 * 像素级 k-means 量化（移植自 pixel-art-fixer python/pixelfixer/quantize.py）
 *
 * 与 pindou 既有的 quantizeColors（对去重后颜色表聚类）不同：
 * 这里是对"每个像素"做聚类，产出逐像素标签，供 two_stage_pack 的
 * Stage-1 结构投票使用。k-means++ 初始化 + Lloyd 迭代（最多 12 轮）。
 */

/** 确定性伪随机数（mulberry32），种子固定保证可复现 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface KMeansResult {
  /** 逐像素标签 (w*h) Int32Array，取值 0..K-1 */
  labels: Int32Array;
  /** 聚类中心 (K*3) Float32Array，坐标系由 space 决定（rgb 模式 = RGB 0..255；oklab 模式 = Oklab 坐标）。下游 twoStagePack 只读 labels，不读 centers */
  centers: Float32Array;
  /** 实际聚类数 */
  k: number;
}

/**
 * sRGB(8bit) → Oklab 的 15-bit 查找表（5bit/通道 = 32768 项）。
 * 逐像素 cbrt 太贵（2048² 图 1200 万次），量化到 5bit/通道后每像素 3 次查表；
 * 引入的色度误差 ≤ 每通道 4/255，对聚类结构无影响。
 */
let OKLAB_LUT: Float32Array | null = null;
function oklabLut(): Float32Array {
  if (OKLAB_LUT) return OKLAB_LUT;
  const lut = new Float32Array(32768 * 3);
  const linear = new Float32Array(256);
  for (let c = 0; c < 256; c++) {
    const v = c / 255;
    linear[c] = v > 0.04045 ? Math.pow((v + 0.055) / 1.055, 2.4) : v / 12.92;
  }
  for (let r5 = 0; r5 < 32; r5++) {
    for (let g5 = 0; g5 < 32; g5++) {
      for (let b5 = 0; b5 < 32; b5++) {
        const r = linear[(r5 << 3) | 4];
        const g = linear[(g5 << 3) | 4];
        const b = linear[(b5 << 3) | 4];
        const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
        const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
        const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
        const l_ = Math.cbrt(l);
        const m_ = Math.cbrt(m);
        const s_ = Math.cbrt(s);
        const o = ((r5 << 10) | (g5 << 5) | b5) * 3;
        lut[o] = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
        lut[o + 1] = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
        lut[o + 2] = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;
      }
    }
  }
  OKLAB_LUT = lut;
  return lut;
}

/** 8bit RGB → Oklab（LUT 查表，取 5bit/通道量化键） */
function oklabOf(lut: Float32Array, r: number, g: number, b: number, out: Float32Array, o: number): void {
  const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
  out[o] = lut[key * 3];
  out[o + 1] = lut[key * 3 + 1];
  out[o + 2] = lut[key * 3 + 2];
}

/**
 * 对 RGBA 像素做 k-means 量化。
 *
 * @param rgba 平坦 RGBA 像素数据
 * @param w 图片宽
 * @param h 图片高
 * @param k 目标聚类数
 * @param sampleMax 参与聚类的最多采样点数（越大越准，越慢）
 * @param seed 随机种子（决定采样与初始化，固定可复现）
 * @param space 聚类色彩空间：默认 "rgb"；"oklab" 为感知空间，
 *        距离² = ΔL² + (2Δa)² + (2Δb)²（chroma ×2，防止大明度差淹没小色相差，
 *        借鉴 pixel-pusher PALETTE_CHROMA_WEIGHT）。twoStagePack 结构投票用 oklab。
 */
export function kmeansQuantize(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  k: number,
  sampleMax = 60000,
  seed = 42,
  space: "rgb" | "oklab" = "rgb",
): KMeansResult {
  const n = w * h;
  const rgb = rgba; // RGBA 平坦

  // 1. 采样（不放回）至多 sampleMax 个像素作为聚类样本
  const rng = mulberry32(seed);
  const sampleCount = Math.min(n, sampleMax);
  const sampleIdx = new Int32Array(sampleCount);
  if (sampleCount === n) {
    for (let i = 0; i < n; i++) sampleIdx[i] = i;
  } else {
    // 把全图分成互不相交的区间，每段随机取一个像素。仅需 sampleCount 个下标，
    // 不用按原图大小分配洗牌表，也不会把越界读到的 undefined 写成像素 0。
    for (let i = 0; i < sampleCount; i++) {
      const start = Math.floor(i * n / sampleCount);
      const end = Math.floor((i + 1) * n / sampleCount);
      sampleIdx[i] = start + Math.floor(rng() * (end - start));
    }
  }

  // 2. 去重样本颜色，得到有效聚类数 k_eff
  const uniqMap = new Map<number, number>(); // key -> 颜色索引
  const uniqColors: number[] = [];
  for (let s = 0; s < sampleCount; s++) {
    const i = sampleIdx[s] * 4;
    const key = (rgb[i] << 16) | (rgb[i + 1] << 8) | rgb[i + 2];
    if (!uniqMap.has(key)) {
      uniqMap.set(key, uniqColors.length);
      uniqColors.push(rgb[i], rgb[i + 1], rgb[i + 2]);
    }
  }
  const kEff = Math.min(k, uniqColors.length / 3);
  const labels = new Int32Array(n);
  const centers = new Float32Array(k * 3);

  if (kEff <= 1) {
    // 单一（或无）颜色：全部像素贴到唯一中心
    if (uniqColors.length > 0) {
      if (space === "oklab") {
        const lut0 = oklabLut();
        const tmp = new Float32Array(3);
        oklabOf(lut0, uniqColors[0], uniqColors[1], uniqColors[2], tmp, 0);
        centers[0] = tmp[0];
        centers[1] = tmp[1];
        centers[2] = tmp[2];
      } else {
        centers[0] = uniqColors[0];
        centers[1] = uniqColors[1];
        centers[2] = uniqColors[2];
      }
    }
    return { labels, centers, k: Math.max(1, Math.floor(kEff)) };
  }

  const kk = Math.floor(kEff);
  const sampleRgb = new Float32Array(sampleCount * 3);
  for (let s = 0; s < sampleCount; s++) {
    const i = sampleIdx[s] * 4;
    sampleRgb[s * 3] = rgb[i];
    sampleRgb[s * 3 + 1] = rgb[i + 1];
    sampleRgb[s * 3 + 2] = rgb[i + 2];
  }
  // oklab 模式：样本原地转为 Oklab 坐标（LUT 查表），此后采样/Lloyd 全在 Lab 空间
  const lut = space === "oklab" ? oklabLut() : null;
  if (lut) {
    const tmp = new Float32Array(3);
    for (let s = 0; s < sampleCount; s++) {
      oklabOf(lut, sampleRgb[s * 3], sampleRgb[s * 3 + 1], sampleRgb[s * 3 + 2], tmp, 0);
      sampleRgb[s * 3] = tmp[0];
      sampleRgb[s * 3 + 1] = tmp[1];
      sampleRgb[s * 3 + 2] = tmp[2];
    }
  }
  // 距离²：oklab 用 chroma×2 加权（ΔL² + 4Δa² + 4Δb²）
  const weighted = space === "oklab";
  const dist2Of = (dr: number, dg: number, db: number): number =>
    weighted ? dr * dr + 4 * dg * dg + 4 * db * db : dr * dr + dg * dg + db * db;

  // 3. k-means++ 初始化质心
  const assign = new Int32Array(sampleCount);
  const dist2 = new Float64Array(sampleCount);
  const firstIdx = Math.floor(rng() * sampleCount);
  centers[0] = sampleRgb[firstIdx * 3];
  centers[1] = sampleRgb[firstIdx * 3 + 1];
  centers[2] = sampleRgb[firstIdx * 3 + 2];
  for (let c = 1; c < kk; c++) {
    let dSum = 0;
    for (let s = 0; s < sampleCount; s++) {
      const sr = sampleRgb[s * 3] - centers[(c - 1) * 3];
      const sg = sampleRgb[s * 3 + 1] - centers[(c - 1) * 3 + 1];
      const sb = sampleRgb[s * 3 + 2] - centers[(c - 1) * 3 + 2];
      const d = dist2Of(sr, sg, sb);
      dist2[s] = c === 1 ? d : Math.min(dist2[s], d);
      dSum += dist2[s];
    }
    let target = rng() * dSum;
    let pick = sampleCount - 1;
    for (let s = 0; s < sampleCount; s++) {
      target -= dist2[s];
      if (target <= 0) {
        pick = s;
        break;
      }
    }
    centers[c * 3] = sampleRgb[pick * 3];
    centers[c * 3 + 1] = sampleRgb[pick * 3 + 1];
    centers[c * 3 + 2] = sampleRgb[pick * 3 + 2];
  }

  // RGB 用 0..255，Oklab 的亮度用 0..1，收敛阈值随量纲缩放。
  const epsilon = weighted ? 0.5 / 255 : 0.5;
  const sums = new Float64Array(kk * 3);
  const counts = new Float64Array(kk);
  const maxIter = 12;
  for (let iter = 0; iter < maxIter; iter++) {
    // 指派
    for (let s = 0; s < sampleCount; s++) {
      const sr = sampleRgb[s * 3];
      const sg = sampleRgb[s * 3 + 1];
      const sb = sampleRgb[s * 3 + 2];
      let best = 0;
      let bestD = Infinity;
      for (let c = 0; c < kk; c++) {
        const dr = sr - centers[c * 3];
        const dg = sg - centers[c * 3 + 1];
        const db = sb - centers[c * 3 + 2];
        const d = dist2Of(dr, dg, db);
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      assign[s] = best;
    }
    // 重算质心
    sums.fill(0);
    counts.fill(0);
    for (let s = 0; s < sampleCount; s++) {
      const c = assign[s];
      sums[c * 3] += sampleRgb[s * 3];
      sums[c * 3 + 1] += sampleRgb[s * 3 + 1];
      sums[c * 3 + 2] += sampleRgb[s * 3 + 2];
      counts[c]++;
    }
    let changed = false;
    for (let c = 0; c < kk; c++) {
      if (counts[c] < 1e-9) continue;
      const nc = sums[c * 3] / counts[c];
      const ng = sums[c * 3 + 1] / counts[c];
      const nb = sums[c * 3 + 2] / counts[c];
      if (
        Math.abs(nc - centers[c * 3]) > epsilon ||
        Math.abs(ng - centers[c * 3 + 1]) > epsilon ||
        Math.abs(nb - centers[c * 3 + 2]) > epsilon
      ) {
        changed = true;
        centers[c * 3] = nc;
        centers[c * 3 + 1] = ng;
        centers[c * 3 + 2] = nb;
      }
    }
    if (!changed) break;
  }

  // 5. 全图逐像素近邻指派（oklab 模式：像素先过 LUT 转 Lab 坐标再算 chroma 加权距离）
  const chunk = 1 << 20;
  const assignTmp = space === "oklab" ? new Float32Array(3) : null;
  for (let off = 0; off < n; off += chunk) {
    const end = Math.min(n, off + chunk);
    for (let i = off; i < end; i++) {
      const base = i * 4;
      const r = assignTmp ? (oklabOf(lut!, rgb[base], rgb[base + 1], rgb[base + 2], assignTmp, 0), assignTmp[0]) : rgb[base];
      const g = assignTmp ? assignTmp[1] : rgb[base + 1];
      const b = assignTmp ? assignTmp[2] : rgb[base + 2];
      let best = 0;
      let bestD = Infinity;
      for (let c = 0; c < kk; c++) {
        const dr = r - centers[c * 3];
        const dg = g - centers[c * 3 + 1];
        const db = b - centers[c * 3 + 2];
        const d = dist2Of(dr, dg, db);
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      labels[i] = best;
    }
  }

  return { labels, centers, k: kk };
}
