/**
 * 检测编排（移植自 pixel-art-fixer python/pixelfixer/core.py 完整版）
 *
 * 1. 快速路径：autocorr + runlengths 共识（校准过，触发即正确）。
 * 2. 三方共识：加 selfsim，3 票一致 → fast。
 * 3. 完整仲裁：fusion 融合曲线 + varcontrast 方差对比 + reconsearch 蒸馏性，
 *    逐轴候选打分（fused + 0.2·vc + 0.25·agree + 0.6·recon），
 *    纵横比守卫 + refine_step_acf + local_count。
 */

import { detectAutocorr, refineStepAcf, localCount, trainQuality } from "./autocorr";
import { detectRunlengths } from "./runlengths";
import { detectSelfsim } from "./selfsim";
import { buildEvidence, ladder, channelMatrix, fusedCurve, ACTIVE_CHANNELS } from "./fusion";
import { CellVarContrast } from "./varcontrast";
import { prep as reconPrep, AxisData, sGrid, coarseCurves, trendFn, score as reconScore } from "./reconsearch";
import { interp1d } from "./num";
import { promoteFundamental, refineCount } from "./promote";

export interface DetectResult {
  step_x: number;
  step_y: number;
  cols: number;
  rows: number;
  phase_x: number;
  phase_y: number;
  consensus: string;
  confidence: "high" | "medium" | "low";
}

const AGREE_TOL = 0.02;
const AGREE_BONUS = 0.25;
const VC_W = 0.2;
const SMALLEST_QUALIFIED = 0.78;

// 单检测器自信快速路径的阈值（scripts/detectGridRegression.ts 共享同一组数值）
export const AC_MARGIN_MIN = 2.0; // ac 候选 top1/top2 边距下限（两轴同时满足）
export const AC_TRAINQ_MIN = 0.03; // ac ACF 峰列训练质量下限（两轴同时满足）
export const RL_SCORE_MIN = 0.3; // rl 两轴梳高下限（与快速共识门槛一致）
export const FUSED_SUPPORT_MIN = 0.3; // fused 曲线在 rl 步长处的支持下限

function sizeClose(a: { cols: number; rows: number }, b: { cols: number; rows: number }): boolean {
  const tolC = Math.max(1, Math.round(0.01 * b.cols));
  const tolR = Math.max(1, Math.round(0.01 * b.rows));
  return Math.abs(a.cols - b.cols) <= tolC && Math.abs(a.rows - b.rows) <= tolR;
}

function medianOf(nums: number[]): number {
  const s = [...nums].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function result(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  step_x: number,
  step_y: number,
  cols: number,
  rows: number,
  consensus: string,
  fullRes: boolean,
): DetectResult {
  // 出口统一后处理（顺序重要）：
  // 1) 基频提升：把亚周期（如 P/3）步长提升回基频（证据见 promote.ts）；
  // 2) 计数细化（仅全分辨率检测）：格数必为整数，软边缘图解码微扰导致的
  //    步长漂移（如 3px/16 格 → 3.69px/13 格）按边界强度拉回最强整数格数。
  //    大图降采样后步长为分数，证据噪声大，不启用。
  const p = promoteFundamental(rgba, w, h, step_x, step_y);
  let outCols = Math.max(1, Math.round(w / p.sx));
  let outRows = Math.max(1, Math.round(h / p.sy));
  if (fullRes) {
    outCols = Math.max(1, refineCount(rgba, w, h, w / outCols, 0));
    outRows = Math.max(1, refineCount(rgba, w, h, h / outRows, 1));
  }
  let confidence: "high" | "medium" | "low" = "low";
  if (consensus.startsWith("fast:")) confidence = "high";
  else if (consensus === "arbitrated" || (consensus.startsWith("fastmode:") && consensus.includes("+"))) confidence = "medium";
  return { step_x: w / outCols, step_y: h / outRows, cols: outCols, rows: outRows, phase_x: 0, phase_y: 0, consensus, confidence };
}

/**
 * 完整检测入口（core.detect full 模式）。
 * 输入：RGBA 平坦像素 + 尺寸（建议缩放到最长边 ≤512，cols/rows 对缩放不变）。
 */
export function detectGridFull(rgba: Uint8ClampedArray, h: number, w: number, fullRes = false): DetectResult {
  const props: Record<string, { step_x: number; step_y: number; cols: number; rows: number; phase_x: number; phase_y: number }> = {};
  const ac = detectAutocorr(rgba, h, w);
  const rl = detectRunlengths(rgba, h, w);
  props["ac"] = ac;
  props["rl"] = rl;

  // 快速路径：ac+rl 尺寸一致且 runlengths 梳高 ≥0.30
  if (sizeClose(ac, rl) && Math.min(rl.score_x, rl.score_y) >= 0.3) {
    const cols = Math.round((ac.cols + rl.cols) / 2);
    const rows = Math.round((ac.rows + rl.rows) / 2);
    return result(rgba, w, h, w / cols, h / rows, cols, rows, "fast:ac+rl(S)", fullRes);
  }

  // 快速路径：ac 两轴高度自信（候选边距大 + ACF 峰列质量高）→ 直接采 ac。
  // 场景：rl 单轴被噪声/细格线打崩（如格线纸 AI 图），ac 仍能给出精确步长。
  {
    const acConfident = (est: { acSum: Float64Array; best: number; cands: [number, number][] }): boolean => {
      const sorted = [...est.cands].sort((a, b) => b[1] - a[1]);
      if (sorted.length < 2) return false;
      return sorted[0][1] / Math.max(sorted[1][1], 1e-9) >= AC_MARGIN_MIN && trainQuality(est.acSum, est.best) >= AC_TRAINQ_MIN;
    };
    if (acConfident(ac.estX) && acConfident(ac.estY)) {
      return result(rgba, w, h, w / ac.cols, h / ac.rows, ac.cols, ac.rows, "fast:ac", fullRes);
    }
  }

  // 三方共识：加 selfsim
  const ss = detectSelfsim(rgba, h, w);
  props["ss"] = ss;
  const names = Object.keys(props);
  {
    const agree = names.filter((n) => sizeClose(props[n], props[names[0]]));
    const r0 = props[names[0]].cols / Math.max(props[names[0]].rows, 1) / (w / h);
    if (agree.length >= 3 && Math.abs(Math.log(r0)) < 0.35) {
      const cols = Math.round(medianOf(agree.map((n) => props[n].cols)));
      const rows = Math.round(medianOf(agree.map((n) => props[n].rows)));
      return result(rgba, w, h, w / cols, h / rows, cols, rows, "fast:" + agree.join("+"), fullRes);
    }
  }

  // ---- 慢证据 ----
  const ev = buildEvidence(rgba, h, w, true);
  const vc = new CellVarContrast(rgba, h, w);
  const { zOf: vcZ, cands: vcCands } = vc.zChannel();
  const { ch: reconCh, C: reconC } = reconPrep(rgba, h, w);
  const recon = {} as Record<"x" | "y", { ad: AxisData; trend: (s: number) => number }>;
  for (const [axis, extent] of [
    ["x", w],
    ["y", h],
  ] as const) {
    const ad = new AxisData(reconCh, h, w, reconC, axis === "x" ? 0 : 1);
    const sList = sGrid(extent).filter((_, i) => i % 3 === 0);
    const { eb, er } = coarseCurves(ad, sList);
    recon[axis] = { ad, trend: trendFn(sList, eb) };
  }

  const steps = ladder();
  const logSteps = steps.map(Math.log);
  const curves = {} as Record<"x" | "y", Float64Array>;
  const fuProp: { step_x: number; step_y: number; cols: number; rows: number; phase_x: number; phase_y: number } = { step_x: 0, step_y: 0, cols: 1, rows: 1, phase_x: 0, phase_y: 0 };
  for (const axis of ["x", "y"] as const) {
    const mat = channelMatrix(ev, axis, steps, ACTIVE_CHANNELS);
    const c = fusedCurve(mat, steps.length);
    let m = 0;
    for (let i = 0; i < c.length; i++) if (c[i] > m) m = c[i];
    curves[axis] = m > 0 ? c.map((v) => v / m) : c;
    let best = 0;
    for (let i = 0; i < c.length; i++) if (c[i] > c[best]) best = i;
    const step = steps[best];
    if (axis === "x") fuProp.step_x = step;
    else fuProp.step_y = step;
  }
  fuProp.cols = Math.max(1, Math.round(w / fuProp.step_x));
  fuProp.rows = Math.max(1, Math.round(h / fuProp.step_y));
  props["fu"] = fuProp;

  // 快速路径：rl 双轴都强且 fused 曲线支持 rl 步长 → 采 rl。
  // 场景：ac 计数随缩放漂移 ±1-2 格（弱格线 AI 图），rl 对漂移鲁棒。
  if (Math.min(rl.score_x, rl.score_y) >= RL_SCORE_MIN) {
    const fusedAt = (axis: "x" | "y", s: number): number => {
      if (s < steps[0] || s > steps[steps.length - 1]) return 0;
      return interp1d(logSteps, Array.from(curves[axis]), Math.log(s));
    };
    if (fusedAt("x", rl.step_x) >= FUSED_SUPPORT_MIN && fusedAt("y", rl.step_y) >= FUSED_SUPPORT_MIN) {
      return result(rgba, w, h, w / rl.cols, h / rl.rows, rl.cols, rl.rows, "fast:rl", fullRes);
    }
  }

  // ---- stage 1：输出尺寸共识（超亚多数才短路）----
  const namesAll = Object.keys(props);
  const aspectOk = (n: string): boolean => {
    const r = props[n].cols / Math.max(props[n].rows, 1) / (w / h);
    return Math.abs(Math.log(r)) < 0.35;
  };
  let groups: { len: number; name: string; grp: string[] }[] = [];
  for (const n1 of namesAll) {
    const grp = namesAll.filter((n2) => sizeClose(props[n2], props[n1]));
    groups.push({ len: grp.length, name: n1, grp });
  }
  groups.sort((a, b) => b.len - a.len);
  groups = groups.filter((g) => aspectOk(g.name));
  if (groups.length && groups[0].len >= 3) {
    const grp = groups[0].grp;
    const cols = Math.round(medianOf(grp.map((n) => props[n].cols)));
    const rows = Math.round(medianOf(grp.map((n) => props[n].rows)));
    const base = grp.includes("ac") ? props["ac"] : props[grp[0]];
    return result(rgba, w, h, w / cols, h / rows, cols, rows, grp.join("+"), fullRes);
  }

  // ---- stage 2：逐轴仲裁 ----
  const candX = ac.estX.cands;
  const candY = ac.estY.cands;
  const acX = ac.estX.acSum;
  const acY = ac.estY.acSum;

  const acfWidth = (acArr: Float64Array): number => {
    const base = medianOf(Array.from(acArr.subarray(32, Math.min(96, acArr.length))));
    const c0 = Math.max(acArr[0] - base, 1e-9);
    for (let lag = 1; lag < Math.min(acArr.length, 64); lag++) {
      if (acArr[lag] - base < 0.3 * c0) return lag;
    }
    return 64;
  };
  const detailCapX = 8 * acfWidth(acX);
  const detailCapY = 8 * acfWidth(acY);

  const reconAt = (axis: "x" | "y", s: number): number => {
    const { ad, trend } = recon[axis];
    const extent = axis === "x" ? w : h;
    if (s < 2 || s > extent / 8) return 0;
    const [eb1, er1] = ad.evalS(s);
    return reconScore(eb1, er1, trend(s));
  };
  const fusedAt = (axis: "x" | "y", s: number): number => {
    if (s < steps[0] || s > steps[steps.length - 1]) return 0;
    return interp1d(logSteps, Array.from(curves[axis]), Math.log(s));
  };
  const vcAt = (s: number): number => Math.max(0, Math.min(vcZ(s) / 10, 1));

  const pickAxis = (axis: "x" | "y", acCands: [number, number][], extent: number): number => {
    const key = axis === "x" ? "step_x" : "step_y";
    const sources: Record<string, number> = {};
    for (const n of Object.keys(props)) sources[n] = props[n][key];
    const pool = [...Object.values(sources), ...acCands.slice(0, 5).map((c) => c[0])];
    const cands: number[] = [];
    const seen: number[] = [];
    for (const s of pool) {
      if (s <= 1.2 || s > extent / 3) continue;
      if (seen.some((s2) => Math.abs(Math.log(s / s2)) < 0.01)) continue;
      seen.push(s);
      cands.push(s);
    }
    if (cands.length === 0) return sources["ac"] ?? 4;
    const rn = new Map<number, number>();
    for (const s of cands) rn.set(s, reconAt(axis, s));
    const rmax = Math.max(...rn.values());
    const reconOk = rmax > 0.005;
    const cap = axis === "x" ? detailCapX : detailCapY;
    const scored: [number, number][] = [];
    for (const s of cands) {
      let agree = 0;
      for (const v of Object.values(sources)) {
        if (Math.abs(Math.log(Math.max(v, 1e-9) / s)) < AGREE_TOL) agree++;
      }
      let sc = fusedAt(axis, s) + VC_W * vcAt(s) + AGREE_BONUS * Math.max(0, agree - 1);
      if (reconOk) sc += 0.6 * (rn.get(s)! / rmax);
      if (s > cap) sc *= 0.35;
      scored.push([s, sc]);
    }
    let best = -Infinity;
    for (const [, sc] of scored) if (sc > best) best = sc;
    const qualified = scored.filter(([, sc]) => sc >= SMALLEST_QUALIFIED * best).map(([s]) => s);
    return Math.min(...qualified);
  };

  let sx = pickAxis("x", candX, w);
  let sy = pickAxis("y", candY, h);

  // 纵横比守卫：优先细步长（过细网格无损失，过粗毁细节）
  if (Math.abs(Math.log(sx / sy)) > 0.45) {
    const fine = sx < sy ? sx : sy;
    const fineAxis: "x" | "y" = sx < sy ? "x" : "y";
    if (fusedAt(fineAxis, fine) >= 0.35) sx = sy = fine;
  }
  if (Math.abs(Math.log(sx / sy)) > 0.45) {
    const both = (s: number): number => {
      const rx = reconAt("x", s);
      const ry = reconAt("y", s);
      const rTerm = Math.max(rx, ry) > 0.005 ? (0.5 * (rx + ry)) / Math.max(rx, ry, 1e-9) : 0;
      let v = rTerm + fusedAt("x", s) + fusedAt("y", s) + 2 * VC_W * vcAt(s);
      if (s > Math.min(detailCapX, detailCapY)) v *= 0.35;
      return v;
    };
    if (both(sx) >= both(sy)) sy = sx;
    else sx = sy;
  }

  sx = refineStepAcf(acX, sx);
  sy = refineStepAcf(acY, sy);
  if (Math.abs(Math.log(sx / sy)) < 0.08 && Math.abs(sx - sy) > 1e-6) {
    const s = (2 * sx * sy) / (sx + sy);
    sx = refineStepAcf(acX, s);
    sy = refineStepAcf(acY, s);
  }

  const nCols = localCount(ac.mapsX, 1, w, sx);
  const nRows = localCount(ac.mapsY, 0, h, sy);

  return result(rgba, w, h, w / nCols, h / nRows, Math.round(nCols), Math.round(nRows), "arbitrated", fullRes);
}

/**
 * 检测入口：full 模式（包含快速路径与完整仲裁）。
 */
export function detectGridFast(rgba: Uint8ClampedArray, h: number, w: number, opts?: { fullRes?: boolean }): DetectResult {
  return detectGridFull(rgba, h, w, opts?.fullRes ?? false);
}
