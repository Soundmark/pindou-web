/**
 * 小型 radix-2 实数 FFT（rfft / irfft）
 *
 * 用于 autocorr 的带状 ACF/cepstrum 和 channels 的 Welch 频谱。
 * 仅支持长度为 2 的幂的输入（调用方自行 pad）。
 */

/** 原地迭代 radix-2 复数 FFT。inverse=true 时做逆变换（含归一化）。 */
export function fftComplex(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  if (n <= 1) return;
  // 位反转重排
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (2 * Math.PI) / len * (inverse ? 1 : -1);
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const aRe = re[i + j];
        const aIm = im[i + j];
        const bRe = re[i + j + half];
        const bIm = im[i + j + half];
        const vRe = bRe * wRe - bIm * wIm;
        const vIm = bRe * wIm + bIm * wRe;
        re[i + j] = aRe + vRe;
        im[i + j] = aIm + vIm;
        re[i + j + half] = aRe - vRe;
        im[i + j + half] = aIm - vIm;
        const nwRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nwRe;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

export interface ComplexSpectrum {
  re: Float64Array;
  im: Float64Array;
  /** 谱长度（n/2+1） */
  len: number;
}

/**
 * 实数序列的 rfft。n 必须为 2 的幂。返回前 n/2+1 个频点。
 */
export function rfft(arr: Float64Array): ComplexSpectrum {
  const n = arr.length;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  re.set(arr);
  fftComplex(re, im, false);
  const half = n >> 1;
  const outRe = new Float64Array(half + 1);
  const outIm = new Float64Array(half + 1);
  outRe[0] = re[0];
  outIm[0] = 0;
  for (let k = 1; k < half; k++) {
    outRe[k] = re[k];
    outIm[k] = im[k];
  }
  outRe[half] = re[half];
  outIm[half] = 0;
  return { re: outRe, im: outIm, len: half + 1 };
}

/**
 * 实数、共轭对称谱的 irfft。spec 为长度 n/2+1 的实数数组（如功率谱），
 * n 为 2 的幂。返回长度为 n 的实数序列。
 */
export function irfft(spec: Float64Array, n: number): Float64Array {
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const half = n >> 1;
  re[0] = spec[0];
  for (let k = 1; k < half; k++) {
    re[k] = spec[k];
    re[n - k] = spec[k];
  }
  re[half] = spec[half];
  fftComplex(re, im, true);
  return re;
}
