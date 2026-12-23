/**
 * 空间去杂色：对已出图的珠子网格做逐格清理
 *
 * 背景：AI 图生图输出的"纯色"区域实为软渐变 + 交界过渡，逐格采样后会出现两类杂色：
 * 1. 区域内部散落着 ΔE 相邻的"近似色"格子（看着发脏、不纯净）；
 * 2. 格子采到两个色块的过渡像素，冒出一个本不存在的第三色。
 *
 * 已有的 mergeSimilarBeadResults(ΔE<3) / mergeLowFreqBeadColors(ΔE<4) 是**全局色级**合并，
 * 没有空间信息；flattenSmoothBackground 虽然按区域处理，但只覆盖"与图像边界连通、
 * 距锚 ΔE<12.5"的背景渐变，主体内部完全够不着。这里补的正是这一段。
 *
 * 三个基础 pass（均为确定性、格级重映射，不改 cells 长度/坐标/擦除格）：
 * - Pass blend：交界的混色格吸附到相邻两个色块中格数更多的一侧
 *   （用"中间色性" ΔE(C,A)+ΔE(C,B)-ΔE(A,B) ≤ 阈值 判定，故黑描边夹在红/蓝之间不会被吃）；
 * - Pass scatter：小尺寸散点连通块（≤3 格）的近似色并回环上的主导色
 *   （用连通块尺寸 / 环主导度 / 局部占比 三重门槛，保住 1 格宽描边、独立色块、棋盘格）；
 * - Pass ramp：A-A-B-C-C 渐变缝吸附 —— 行/列上连续同色 run 的三元组，B 为 A↔C 的
 *   感知中间色（excess 判据同 blend）、≤rampMaxRun 格且两侧翼 ≥rampMinFlank 格时，
 *   把 B 吸附到较近端点。专打 AI 图的抗锯齿渐变列/行（借鉴 pixel-pusher ramp.rs）；
 *   刻意渐变条带（每级 >2 格）、棋盘（无侧翼）、黑描边（excess 超限）都不动；
 * - Pass region：整块近似色区域并入相邻的更大近似色区域（默认关闭）
 *   （判据 = ΔE 极小 + 面积悬殊 + 边界/面积比高，即"薄带状交织"；10×10 独立色块的
 *   边界/面积比只有 ~0.4，会被挡住）；归并后再跑一遍放宽主导度的散点收尾，
 *   把"色号别处仍在用、只有局部几个点是噪声"的漏网小点补掉。收尾这一遍单独放宽到
 *   块 ≤12 / ΔE ≤20：AI 出图里成片 4~12 格的"第二主色"斑块（猫脸/耳朵上的蓝灰点）
 *   常规 scatter 的 ≤3 格放不过，而爪印（ΔE 20.8）、胡须、眼环仍在阈值外。
 *
 * 强度档（options.strength，对应 UI 的「去杂色」）：off / light / standard / strong。
 * region 色号级归并是最激进的（整条色号会被并掉），只在 strong 默认开；standard 只跑
 * blend / scatter / 收尾 sweep，并开启**细节保护**——否决三类「刻意的形状」：
 * 1 格宽的细线（无 2×2 实心块）、连成一条的色带/明暗层（色号连贯度高）、
 * 附近没有同类小散点的孤立图案。保护只否决合并、不新增合并。
 */

import { type BeadColor, getColorDistance } from "@/utils/beadColors";
import type { DenoiseStrength, PatternCell } from "@/types/bead";

/** 橡皮擦格哨兵：与 patternExtractor / FullScreenViewer 一致 */
const ERASED_ID = "__ERASED__";

export interface SpatialDenoiseOptions {
  /**
   * 强度档（UI 的「去杂色」选项）：
   * - off      整段跳过；
   * - light    只跑 blend + 常规 scatter（≤3 格散点）；
   * - standard 再加收尾 sweep（块 ≤12）吃掉成片小噪点，并开启细节保护（默认）；
   * - strong   再加色号级 region 归并，且关闭细节保护（2026-11-01 之前的线上行为）。
   * 细粒度参数（passes / regionLocalSweep / detailGuard）优先级高于 strength。
   */
  strength?: DenoiseStrength;

  /** 总开关，false 直接原样返回 */
  enabled?: boolean;

  /** Pass blend：相邻两色至少相差多少 ΔE 才算"两个色块"（默认 10） */
  blendMinSeparation?: number;
  /** Pass blend：混色格到两侧主色的最大 ΔE（默认 20） */
  blendMaxDeltaE?: number;
  /** Pass blend：中间色性容差 ΔE(C,A)+ΔE(C,B)-ΔE(A,B) 上限（默认 5） */
  blendExcessMax?: number;
  /** Pass blend：该色格数 / (A+B) 格数 的上限，超过视为独立区域而非混色缝（默认 0.25） */
  blendShareMax?: number;

  /** Pass scatter：可被清理的散点连通块最大尺寸（默认 3） */
  maxScatterClusterSize?: number;
  /** Pass scatter：环上主导色占比下限（默认 0.7） */
  ringDominance?: number;
  /** Pass scatter：散点色与主导色的最大 ΔE（默认 12） */
  scatterMaxDeltaE?: number;
  /** Pass scatter：散点色在局部 7×7 窗口内占比上限（默认 0.4，棋盘格为 0.5） */
  localShareMax?: number;
  /** Pass scatter：主导色连通块最小尺寸，确保身处真实区域内（默认 8） */
  minRegionSize?: number;

  /** Pass region：可与相邻区域归并的最大 ΔE（默认 16） */
  regionMaxDeltaE?: number;
  /** Pass region：小块格数 / 大块总格数 的上限（默认 0.35，面积悬殊才并） */
  regionSizeRatioMax?: number;
  /** Pass region：两色共享边数下限（默认 6，避免几乎不相邻的色对被并） */
  regionMinSharedEdges?: number;

  /** Pass ramp：渐变缝 B 段的最大格数（默认 2；更宽的条带视为刻意渐变） */
  rampMaxRun?: number;
  /** Pass ramp：两侧翼 run 的最小格数（默认 2；无侧翼的棋盘/孤立点不构成缝） */
  rampMinFlank?: number;
  /** Pass ramp：中间色性 ΔE(B,A)+ΔE(B,C)−ΔE(A,C) 上限（默认 5，同 blend） */
  rampExcessMax?: number;
  /** Pass ramp：t = ΔE(A,B)/ΔE(A,C) 的下限（默认 0.12；贴端点的窄距色不是缝） */
  rampTMin?: number;
  /** Pass ramp：t 的上限（默认 0.88） */
  rampTMax?: number;
  /** Pass ramp：B 到吸附端点的最大 ΔE（默认 20，同 blendMaxDeltaE） */
  rampMaxDeltaE?: number;
  /** Pass region 收尾：归并后跑一遍放宽主导度的散点吸收（默认 true；见 regionLocalSweepMaxCluster） */
  regionLocalSweep?: boolean;
  /** Pass region 收尾：散点环主导度下限（默认 0.6；常规 scatter 是 0.7） */
  regionLocalSweepDominance?: number;
  /** Pass region 收尾：可吸收的连通块最大尺寸（默认 12；常规 scatter 是 3） */
  regionLocalSweepMaxCluster?: number;
  /** Pass region 收尾：散点色到主导色的最大 ΔE（默认 20；爪印 #CECDD5↔#89858C 是 20.8） */
  regionLocalSweepMaxDeltaE?: number;

  /**
   * 细节保护（默认随 strength：standard 全开 / strong 全关 / 未给 strength 时全关，
   * 保证既有调用与回归用例行为不变）。三条判据都只**否决合并**，不新增合并。
   */
  detailGuard?: {
    /** A 细线：块内没有任何 2×2 实心块 → 1 格宽的线（睫毛/发丝/描边），不吸收 */
    thinLine?: boolean;
    /** B 连贯度：该色号最大连通块占比高 → 是有意的色带/明暗层，不并 */
    coherence?: boolean;
    /** C 局部噪声支持：邻域没有同伙小散点 → 孤立图案，不吸收 */
    noiseSupport?: boolean;
  };
  /** 判据 B：coherence 达到该值且 ΔE 超过 floor 时不并（默认 0.7） */
  coherenceMax?: number;
  /** 判据 B：ΔE 不超过该值视为同色抖动，不受连贯度否决（默认 6） */
  coherenceDeltaEFloor?: number;
  /** 判据 C：邻域内至少这么多格同类小散点才允许吸收（默认 2） */
  noiseSupportMin?: number;
  /** 判据 C：邻域半径，单位格（默认 5 → 11×11） */
  noiseSupportRadius?: number;
  /** 判据 C：小散点与候选色的最大 ΔE（默认 12） */
  noiseSupportMaxDeltaE?: number;

  /** 两个 pass 的迭代轮数上限（默认 2） */
  maxIterations?: number;
  /** 冻结色：既不作源也不作目标（默认空） */
  excludedIds?: string[];
  /** 细粒度开关，便于定位是哪一路误伤（不传时 region 跟随 strength，未给 strength 则关闭；ramp 跟随 blend） */
  passes?: { blend?: boolean; scatter?: boolean; region?: boolean; ramp?: boolean };
}

export interface SpatialDenoiseResult {
  /** 清理后的格子（不改长度、坐标、擦除格；无变化时返回原引用） */
  cells: PatternCell[];
  /** 被完全消除的色号 → 最终色号，仅用于日志 */
  mergeMap: Map<string, string>;
  /** 被改色的格子数 */
  changedCount: number;
  /** 被完全消除的色种数（剩余 0 格） */
  mergedColorCount: number;
}

/** 8 邻域偏移（blend 用） */
const OFFSETS_8: ReadonlyArray<readonly [number, number]> = [
  [-1, -1], [0, -1], [1, -1],
  [-1, 0], [1, 0],
  [-1, 1], [0, 1], [1, 1],
];

/** 4 邻域偏移（连通块 / 环统计用） */
const OFFSETS_4: ReadonlyArray<readonly [number, number]> = [
  [0, -1], [-1, 0], [1, 0], [0, 1],
];

const NOOP = (
  cells: PatternCell[]
): SpatialDenoiseResult => ({
  cells,
  mergeMap: new Map<string, string>(),
  changedCount: 0,
  mergedColorCount: 0,
});

/**
 * 对珠子网格做空间去杂色。
 *
 * 不修改入参；坐标空洞（稀疏 cells）与 `__ERASED__` 一律视为墙：不作源、不作目标、
 * 不参与邻居统计，也不计入任何阈值分母。
 */
export function denoisePatternCells(
  cells: PatternCell[],
  options?: SpatialDenoiseOptions
): SpatialDenoiseResult {
  if (!(options?.enabled ?? true) || cells.length === 0) return NOOP(cells);
  const strength = options?.strength;
  if (strength === "off") return NOOP(cells);
  const excluded = new Set(options?.excludedIds ?? []);
  const strengthHasSweep = strength === "standard" || strength === "strong";
  const doBlend = options?.passes?.blend ?? true;
  const doScatter = options?.passes?.scatter ?? true;
  // 色号级归并是最激进的一步（整片色号会被并掉，刻意的明暗层挡不住），
  // 只有「强力」档默认开；未给 strength 时也仍默认关闭，保持既有调用方的行为。
  const doRegion = options?.passes?.region ?? strength === "strong";
  // 收尾散点（块 ≤12 / ΔE ≤20）比归并安全得多：它只吃小块，且过细节保护。
  // 标准档就靠它清理「第二主色」小斑块。
  const doRegionSweep =
    options?.regionLocalSweep ?? (strength ? strengthHasSweep : doRegion);
  // ramp 与 blend 同级的安全度（只动 1~2 格的中间色缝，excess 判据保黑描边），
  // 默认跟随 doBlend：light/standard/strong 都开，off 关。
  const doRamp = options?.passes?.ramp ?? doBlend;
  if (!doBlend && !doScatter && !doRegion && !doRegionSweep && !doRamp) return NOOP(cells);

  // 细节保护：显式 detailGuard 优先；否则只有 standard 档开启
  const guard =
    options?.detailGuard ??
    (strength === "standard"
      ? { thinLine: true, coherence: true, noiseSupport: true }
      : undefined);
  const guardThinLine = guard?.thinLine ?? false;
  const guardCoherence = guard?.coherence ?? false;
  const guardNoiseSupport = guard?.noiseSupport ?? false;
  const coherenceMax = options?.coherenceMax ?? 0.7;
  const coherenceDeltaEFloor = options?.coherenceDeltaEFloor ?? 6;
  const noiseSupportMin = options?.noiseSupportMin ?? 2;
  const noiseSupportRadius = options?.noiseSupportRadius ?? 5;
  const noiseSupportMaxDeltaE = options?.noiseSupportMaxDeltaE ?? 12;

  const blendMinSeparation = options?.blendMinSeparation ?? 10;
  const blendMaxDeltaE = options?.blendMaxDeltaE ?? 20;
  const blendExcessMax = options?.blendExcessMax ?? 5;
  const blendShareMax = options?.blendShareMax ?? 0.25;
  const maxScatterClusterSize = options?.maxScatterClusterSize ?? 3;
  const ringDominance = options?.ringDominance ?? 0.7;
  const scatterMaxDeltaE = options?.scatterMaxDeltaE ?? 12;
  const localShareMax = options?.localShareMax ?? 0.4;
  const minRegionSize = options?.minRegionSize ?? 8;
  const regionMaxDeltaE = options?.regionMaxDeltaE ?? 16;
  const regionSizeRatioMax = options?.regionSizeRatioMax ?? 0.35;
  const regionMinSharedEdges = options?.regionMinSharedEdges ?? 6;
  const rampMaxRun = options?.rampMaxRun ?? 2;
  const rampMinFlank = options?.rampMinFlank ?? 2;
  const rampExcessMax = options?.rampExcessMax ?? 5;
  const rampTMin = options?.rampTMin ?? 0.12;
  const rampTMax = options?.rampTMax ?? 0.88;
  const rampMaxDeltaE = options?.rampMaxDeltaE ?? 20;
  const maxIterations = Math.max(1, options?.maxIterations ?? 2);

  // ---- 建网格（照抄 flattenSmoothBackground 的防御式写法） ----
  let width = 0;
  let height = 0;
  for (const cell of cells) {
    if (cell.x + 1 > width) width = cell.x + 1;
    if (cell.y + 1 > height) height = cell.y + 1;
  }
  const size = width * height;
  if (size <= 0) return NOOP(cells);

  const state = new Int32Array(size).fill(-1);
  const beads: BeadColor[] = [];
  const indexOfBead = new Map<string, number>();
  const positions = new Int32Array(cells.length);
  const original = new Int32Array(cells.length).fill(-1);

  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    const p = cell.y * width + cell.x;
    positions[i] = p;
    const id = cell.color.id;
    if (id === ERASED_ID || excluded.has(id)) continue;
    let bi = indexOfBead.get(id);
    if (bi === undefined) {
      bi = beads.length;
      beads.push(cell.color);
      indexOfBead.set(id, bi);
    }
    state[p] = bi;
    original[i] = bi;
  }

  const nColors = beads.length;
  if (nColors <= 1) return NOOP(cells);

  // ΔE 按色对缓存（CIEDE2000；key = 小索引 * nColors + 大索引）
  const deCache = new Map<number, number>();
  const de = (a: number, b: number): number => {
    if (a === b) return 0;
    const key = a < b ? a * nColors + b : b * nColors + a;
    let d = deCache.get(key);
    if (d === undefined) {
      d = getColorDistance(beads[a], beads[b]);
      deCache.set(key, d);
    }
    return d;
  };

  const neighborIdx = (dx: number, dy: number, x: number, y: number): number => {
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || nx >= width || ny < 0 || ny >= height) return -1;
    return ny * width + nx;
  };

  const countColors = (out: Int32Array): void => {
    out.fill(0);
    for (let p = 0; p < size; p++) {
      const c = state[p];
      if (c >= 0) out[c]++;
    }
  };

  // 邻居色计数复用缓冲：counter + touched（避免每格 new Map）
  const counter = new Int32Array(nColors);
  const touched: number[] = [];

  // ---- Pass blend：交界混色吸附 ----
  const runBlend = (): number => {
    const counts = new Int32Array(nColors);
    countColors(counts);
    const changes = new Map<number, number>();

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        const c = state[p];
        if (c < 0) continue;

        touched.length = 0;
        for (let k = 0; k < OFFSETS_8.length; k++) {
          const q = neighborIdx(OFFSETS_8[k][0], OFFSETS_8[k][1], x, y);
          if (q < 0) continue;
          const v = state[q];
          if (v < 0 || v === c) continue;
          if (counter[v] === 0) touched.push(v);
          counter[v]++;
        }

        // 恰好两个相邻色、各至少 2 格 → 才可能是"两色块之间的混色缝"
        if (touched.length === 2) {
          const a = touched[0];
          const b = touched[1];
          const cntA = counter[a];
          const cntB = counter[b];
          if (cntA >= 2 && cntB >= 2) {
            const dAB = de(a, b);
            const dCA = de(c, a);
            const dCB = de(c, b);
            // 中间色性：C 落在 A↔B 的 Lab 测地线上。黑描边夹红/蓝时该值明显超限。
            const excess = dCA + dCB - dAB;
            if (
              dAB >= blendMinSeparation &&
              dCA < blendMaxDeltaE &&
              dCB < blendMaxDeltaE &&
              excess <= blendExcessMax &&
              counts[c] / (counts[a] + counts[b]) <= blendShareMax
            ) {
              let target: number;
              if (cntA !== cntB) target = cntA > cntB ? a : b;
              else if (dCA !== dCB) target = dCA < dCB ? a : b;
              else target = a < b ? a : b;
              changes.set(p, target);
            }
          }
        }

        for (let t = 0; t < touched.length; t++) counter[touched[t]] = 0;
      }
    }

    for (const [p, target] of changes) {
      const from = state[p];
      state[p] = target;
    }
    return changes.size;
  };

  // ---- 4 连通块分解（scatter / region 共用） ----
  const compId = new Int32Array(size);
  const stack: number[] = [];
  interface Components {
    nComp: number;
    compSize: number[];
    compColor: number[];
    offset: Int32Array;
    members: Int32Array;
  }
  const decompose = (): Components => {
    compId.fill(-1);
    const compSize: number[] = [];
    const compColor: number[] = [];

    for (let p = 0; p < size; p++) {
      if (state[p] < 0 || compId[p] >= 0) continue;
      const id = compSize.length;
      const c = state[p];
      let n = 0;
      stack.length = 0;
      stack.push(p);
      compId[p] = id;
      while (stack.length > 0) {
        const q = stack.pop() as number;
        n++;
        const qx = q % width;
        const qy = (q - qx) / width;
        for (let k = 0; k < OFFSETS_4.length; k++) {
          const r = neighborIdx(OFFSETS_4[k][0], OFFSETS_4[k][1], qx, qy);
          if (r < 0 || compId[r] >= 0) continue;
          if (state[r] !== c) continue;
          compId[r] = id;
          stack.push(r);
        }
      }
      compSize.push(n);
      compColor.push(c);
    }

    const nComp = compSize.length;
    // 组件成员 CSR，避免按组件反复全图扫描
    const offset = new Int32Array(nComp + 1);
    for (let i = 0; i < nComp; i++) offset[i + 1] = offset[i] + compSize[i];
    const members = new Int32Array(size);
    const cursor = new Int32Array(nComp);
    for (let p = 0; p < size; p++) {
      const id = compId[p];
      if (id >= 0) members[offset[id] + cursor[id]++] = p;
    }
    return { nComp, compSize, compColor, offset, members };
  };

  // ---- 细节保护判据（只在 strength=standard / 显式 detailGuard 时生效） ----

  /**
   * A 细线：块内是否存在 2×2 实心方块（没有 = 1 格宽的线）。
   * 只对 ≥4 格的块调用：1~3 格的散点天然没有 2×2，不能据此判成线条。
   */
  const hasSolidSquare = (id: number, compSize: number[], offset: Int32Array, members: Int32Array): boolean => {
    for (let m = offset[id]; m < offset[id + 1]; m++) {
      const p = members[m];
      const x = p % width;
      const y = (p - x) / width;
      if (x + 1 >= width || y + 1 >= height) continue;
      if (
        compId[p + 1] === id &&
        compId[p + width] === id &&
        compId[p + width + 1] === id
      ) {
        return true;
      }
    }
    return false;
  };

  /** B 连贯度：每个色号的最大连通块 / 该色号总格数（碎片化噪声低，色带/明暗层高） */
  const computeCoherence = (): Float64Array => {
    const { nComp, compSize, compColor } = decompose();
    const maxByColor = new Int32Array(nColors);
    const totalByColor = new Int32Array(nColors);
    for (let id = 0; id < nComp; id++) {
      const c = compColor[id];
      totalByColor[c] += compSize[id];
      if (compSize[id] > maxByColor[c]) maxByColor[c] = compSize[id];
    }
    const out = new Float64Array(nColors);
    for (let c = 0; c < nColors; c++) {
      out[c] = totalByColor[c] > 0 ? maxByColor[c] / totalByColor[c] : 0;
    }
    return out;
  };

  /**
   * C 局部噪声支持：窗口内「其它 ≤3 格小连通块、且与候选色 ΔE≤阈值」的格数。
   * AI 漂移噪点总是成片互相支持；孤立的高光点/眼睛反光没有同伙。
   */
  const noiseSupportOf = (cx: number, cy: number, color: number, compSize: number[]): number => {
    const x0 = Math.max(0, cx - noiseSupportRadius);
    const x1 = Math.min(width - 1, cx + noiseSupportRadius);
    const y0 = Math.max(0, cy - noiseSupportRadius);
    const y1 = Math.min(height - 1, cy + noiseSupportRadius);
    let support = 0;
    for (let yy = y0; yy <= y1; yy++) {
      const row = yy * width;
      for (let xx = x0; xx <= x1; xx++) {
        const q = row + xx;
        const qid = compId[q];
        if (qid < 0 || compSize[qid] > 3) continue;
        const v = state[q];
        if (v < 0 || v === color) continue;
        if (de(v, color) <= noiseSupportMaxDeltaE) support++;
      }
    }
    return support;
  };

  // ---- Pass scatter：散点近似色并回主导色 ----
  // dominance / 块尺寸 / ΔE 可覆盖：region 收尾那一遍用更松的 0.6 / 12 / 20
  // useGuard=true 时额外过一遍细节保护（只有 standard 档的收尾会传）
  const runScatter = (
    dominance = ringDominance,
    maxCluster = maxScatterClusterSize,
    maxDeltaE = scatterMaxDeltaE,
    minRegion = minRegionSize,
    useGuard = false
  ): number => {
    const { nComp, compSize, compColor, offset, members } = decompose();
    const coherence = useGuard && guardCoherence ? computeCoherence() : null;

    const ringStamp = new Int32Array(size);
    const maxCompSizeByColor = new Int32Array(nColors);
    let stamp = 0;
    const changes: Array<{ from: number; to: number; cells: number[] }> = [];

    for (let id = 0; id < nComp; id++) {
      const bSize = compSize[id];
      if (bSize > maxCluster) continue;
      const bColor = compColor[id];

      // 环统计（4 邻域中不属于本连通块的格子，去重）
      stamp++;
      touched.length = 0;
      let ringTotal = 0;
      let minX = width;
      let minY = height;
      let maxX = -1;
      let maxY = -1;
      for (let m = offset[id]; m < offset[id + 1]; m++) {
        const p = members[m];
        const px = p % width;
        const py = (p - px) / width;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
        for (let k = 0; k < OFFSETS_4.length; k++) {
          const q = neighborIdx(OFFSETS_4[k][0], OFFSETS_4[k][1], px, py);
          if (q < 0) continue;
          const v = state[q];
          if (v < 0 || compId[q] === id) continue;
          if (ringStamp[q] === stamp) continue;
          ringStamp[q] = stamp;
          ringTotal++;
          if (counter[v] === 0) touched.push(v);
          counter[v]++;
          const ci = compId[q];
          if (ci >= 0 && compSize[ci] > maxCompSizeByColor[v]) {
            maxCompSizeByColor[v] = compSize[ci];
          }
        }
      }

      let accepted = -1;
      if (ringTotal >= 3 && touched.length > 0) {
        // 主导色：环上格数最多者，平票取色索引小者（确定性）
        let dominant = -1;
        let dominantCount = -1;
        for (let t = 0; t < touched.length; t++) {
          const v = touched[t];
          if (counter[v] > dominantCount || (counter[v] === dominantCount && v < dominant)) {
            dominant = v;
            dominantCount = counter[v];
          }
        }

        if (
          dominant >= 0 &&
          dominantCount / ringTotal >= dominance &&
          de(dominant, bColor) <= maxDeltaE &&
          maxCompSizeByColor[dominant] >= minRegion
        ) {
          // 局部占比：7×7 窗口内散点色不能太多（棋盘格约 0.5 → 拒绝）
          const cx = (minX + maxX) >> 1;
          const cy = (minY + maxY) >> 1;
          const x0 = Math.max(0, cx - 3);
          const x1 = Math.min(width - 1, cx + 3);
          const y0 = Math.max(0, cy - 3);
          const y1 = Math.min(height - 1, cy + 3);
          let localTotal = 0;
          let localB = 0;
          for (let yy = y0; yy <= y1; yy++) {
            for (let xx = x0; xx <= x1; xx++) {
              const v = state[yy * width + xx];
              if (v < 0) continue;
              localTotal++;
              if (v === bColor) localB++;
            }
          }
          if (localTotal > 0 && localB / localTotal <= localShareMax) {
            accepted = dominant;
          }
        }
      }

      if (accepted >= 0) {
        // ---- 细节保护：三条判据都只否决，不新增合并 ----
        if (useGuard) {
          const cx = (minX + maxX) >> 1;
          const cy = (minY + maxY) >> 1;
          const deltaE = de(accepted, bColor);
          // A 细线：≥4 格且没有任何 2×2 实心块 → 1 格宽的睫毛/发丝/描边
          if (
            guardThinLine &&
            bSize >= 4 &&
            deltaE > 3 &&
            !hasSolidSquare(id, compSize, offset, members)
          ) {
            accepted = -1;
          }
          // B 连贯度：整条色带/明暗层（一个大连通块）不并；噪声色是碎片化的，会放行
          if (
            accepted >= 0 &&
            coherence &&
            deltaE > coherenceDeltaEFloor &&
            coherence[bColor] >= coherenceMax
          ) {
            accepted = -1;
          }
          // C 局部噪声支持：附近没有同类小散点的孤立图案/高光不并
          if (
            accepted >= 0 &&
            guardNoiseSupport &&
            noiseSupportOf(cx, cy, bColor, compSize) < noiseSupportMin
          ) {
            accepted = -1;
          }
        }
      }

      if (accepted >= 0) {
        const list: number[] = [];
        for (let m = offset[id]; m < offset[id + 1]; m++) list.push(members[m]);
        changes.push({ from: bColor, to: accepted, cells: list });
      }

      for (let t = 0; t < touched.length; t++) {
        counter[touched[t]] = 0;
        maxCompSizeByColor[touched[t]] = 0;
      }
    }

    let n = 0;
    for (const ch of changes) {
      for (const p of ch.cells) {
        if (state[p] !== ch.from) continue;
        state[p] = ch.to;
        n++;
      }
    }
    return n;
  };

  // ---- Pass region：近似色号整体归并（色号级，不是连通块级） ----
  // 目标场景：一片区域本应一色，却被 AI 出图拆成了两种主色——小色号以大色号为主邻居、
  // ΔE 极小、面积悬殊。判据（全部可解释、可回归）：
  //   1) 小色号的主邻居是大色号（按共享边数定，平票取色索引小者）——确实贴着它；
  //   2) ΔE ≤ regionMaxDeltaE（默认 16）——只在"看起来就是同一色"的范围；
  //      上限取 16 是实测出来的：跳跳.png 深色斑块被拆成 #2F2B2F / #644749（ΔE 15.5），
  //      爪印 #CECDD5↔#89858C 是 20.8、胡须与背景远超 20——所以 16 既够到"同一片深色
  //      却分两档"，又天然护住爪印/胡须/眼环这类高对比结构，不需要额外的形状判据。
  //   3) 小色号格数 ≤ 大色号格数 × regionSizeRatioMax（默认 0.35）——只并小块，
  //      面积相近的浅毛/阴影层次（如 H18↔M04，d.png 里比值 0.63）原样保留；
  //   4) 共享边 ≥ regionMinSharedEdges —— 只是挨着一角的不算。
  // 为什么按色号而不是按连通块：AI 出图的杂色色号通常是**碎片化**的（跳跳.png 的 A23
  // 分散成 24/13/7/6… 一堆小块），逐块判定会因为每块邻色组成不同而只并掉一小部分。
  const runRegion = (): number => {
    const totals = new Int32Array(nColors);
    countColors(totals);

    // 无向共享边：只看右、下两个方向，每对只计一次
    const edges = new Map<number, number>();
    for (let p = 0; p < size; p++) {
      const c = state[p];
      if (c < 0) continue;
      const x = p % width;
      const y = (p - x) / width;
      for (let k = 2; k < OFFSETS_4.length; k++) {
        const q = neighborIdx(OFFSETS_4[k][0], OFFSETS_4[k][1], x, y);
        if (q < 0) continue;
        const v = state[q];
        if (v < 0 || v === c) continue;
        const key = c < v ? c * nColors + v : v * nColors + c;
        edges.set(key, (edges.get(key) ?? 0) + 1);
      }
    }

    const host = new Int32Array(nColors).fill(-1);
    const hostEdges = new Int32Array(nColors);
    for (const [key, e] of edges) {
      const a = Math.floor(key / nColors);
      const b = key - a * nColors;
      if (e > hostEdges[a] || (e === hostEdges[a] && (host[a] < 0 || b < host[a]))) {
        host[a] = b;
        hostEdges[a] = e;
      }
      if (e > hostEdges[b] || (e === hostEdges[b] && (host[b] < 0 || a < host[b]))) {
        host[b] = a;
        hostEdges[b] = e;
      }
    }

    const to = new Int32Array(nColors).fill(-1);
    // 判据 B：整条色带/明暗层（某色号的格子大部分连成一块）不并。
    // AI 杂色色号是碎片化的（跳跳.png 实测 0.09~0.19），所以这条几乎不挡正常清理。
    const coherence = guardCoherence ? computeCoherence() : null;
    for (let b = 0; b < nColors; b++) {
      const a = host[b];
      if (a < 0 || a === b) continue;
      if (hostEdges[b] < regionMinSharedEdges) continue;
      if (totals[b] > totals[a] * regionSizeRatioMax) continue;
      if (de(a, b) > regionMaxDeltaE) continue;
      if (coherence && de(a, b) > coherenceDeltaEFloor && coherence[b] >= coherenceMax) continue;
      to[b] = a;
    }

    const resolve = (b: number): number => {
      let cur = b;
      const seen = new Set<number>();
      while (to[cur] >= 0 && !seen.has(cur)) {
        seen.add(cur);
        cur = to[cur];
      }
      return cur;
    };

    let n = 0;
    for (let p = 0; p < size; p++) {
      const c = state[p];
      if (c < 0 || to[c] < 0) continue;
      const t = resolve(c);
      // 链式归并（A→B→C）后再校验一次总 ΔE，避免逐跳 ≤8 累积成看起来不同的颜色
      if (t === c || de(c, t) > regionMaxDeltaE) continue;
      state[p] = t;
      n++;
    }
    return n;
  };

  // ---- Pass ramp：A-A-B-C-C 渐变缝吸附 ----
  // 行、列各扫一遍（顺序固定）：连续同色段为 run，对相邻 run 三元组 (A,B,C) 判定
  // B 是否为 A↔C 的中间色缝，是则把 B 整段吸附到较近端点。changes 先收集后应用，
  // 同一轮内行扫描的结果不影响列扫描的判定（批处理，确定性）。
  const runRamp = (): number => {
    const changes = new Map<number, number>();
    interface Run {
      color: number;
      from: number;
      to: number;
    }
    const considerRuns = (runs: Run[]): void => {
      for (let i = 1; i + 1 < runs.length; i++) {
        const ra = runs[i - 1];
        const rb = runs[i];
        const rc = runs[i + 1];
        const lenB = rb.to - rb.from + 1;
        if (lenB > rampMaxRun) continue;
        if (ra.to - ra.from + 1 < rampMinFlank || rc.to - rc.from + 1 < rampMinFlank) continue;
        const dAC = de(ra.color, rc.color);
        if (dAC <= 0) continue; // A=C 的对称点缀不是渐变缝（excess 判据同样会拦）
        const dAB = de(ra.color, rb.color);
        const dBC = de(rb.color, rc.color);
        if (dAB + dBC - dAC > rampExcessMax) continue;
        const t = dAB / dAC;
        if (t < rampTMin || t > rampTMax) continue;
        const targetColor = dAB <= dBC ? ra.color : rc.color;
        if (de(rb.color, targetColor) > rampMaxDeltaE) continue;
        for (let p = rb.from; p <= rb.to; p++) {
          if (!changes.has(p)) changes.set(p, targetColor);
        }
      }
    };
    for (let y = 0; y < height; y++) {
      const runs: Run[] = [];
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        const c = state[p];
        const last = runs[runs.length - 1];
        if (c >= 0 && last && last.color === c && last.to === p - 1) last.to = p;
        else if (c >= 0) runs.push({ color: c, from: p, to: p });
      }
      considerRuns(runs);
    }
    for (let x = 0; x < width; x++) {
      const runs: Run[] = [];
      for (let y = 0; y < height; y++) {
        const p = y * width + x;
        const c = state[p];
        const last = runs[runs.length - 1];
        if (c >= 0 && last && last.color === c && last.to === p - width) last.to = p;
        else if (c >= 0) runs.push({ color: c, from: p, to: p });
      }
      considerRuns(runs);
    }
    let n = 0;
    for (const [p, targetColor] of changes) {
      if (state[p] === targetColor) continue;
      state[p] = targetColor;
      n++;
    }
    return n;
  };

  // ---- 迭代：blend / scatter 交替，直到无变化 ----
  for (let iter = 0; iter < maxIterations; iter++) {
    let n = 0;
    if (doBlend) n += runBlend();
    if (doScatter) n += runScatter();
    if (doRamp) n += runRamp();
    if (n === 0) break;
  }
  // region 在迭代之后单独跑：避免与 blend/scatter 交替时逐层吞并
  if (doRegion) runRegion();
  if (doScatter && doRegionSweep) {
    // 色号级归并管不到"色号别处仍在用、只有局部几个点是噪声"的情况；
    // 收尾再跑一遍更松的散点吸收：块 ≤12、ΔE ≤20，吃掉成片的"第二主色"小斑块
    // （1 格宽描边是长连通块、棋盘格局部占比 0.5、爪印 ΔE 20.8，都不受影响）。
    // 放在归并之后是为了不干扰 region 的面积/共享边统计（放宽后不会反向吞掉描边色号）。
    runScatter(
      options?.regionLocalSweepDominance ?? 0.6,
      options?.regionLocalSweepMaxCluster ?? 12,
      options?.regionLocalSweepMaxDeltaE ?? 20,
      minRegionSize,
      true // 细节保护只在收尾这一遍生效（常规 scatter 的 ≤3 格散点保持既有行为）
    );
  }

  // ---- 输出 & 统计 ----
  const initialCounts = new Int32Array(nColors);
  for (let i = 0; i < cells.length; i++) {
    if (original[i] >= 0) initialCounts[original[i]]++;
  }
  const finalCounts = new Int32Array(nColors);
  for (let p = 0; p < size; p++) {
    if (state[p] >= 0) finalCounts[state[p]]++;
  }

  let changedCount = 0;
  const outCells = cells.map((cell, i) => {
    const orig = original[i];
    const bi = state[positions[i]];
    if (orig < 0 || bi < 0 || bi === orig) return cell;
    changedCount++;
    return { ...cell, color: beads[bi] };
  });

  if (changedCount === 0) return NOOP(cells);

  // mergeMap 只作日志：从**实际最终格色**统计，避免 redirect 互相指形成环（如 A23↔M04）
  const mergeMap = new Map<string, string>();
  const gone = new Set<number>();
  for (let c = 0; c < nColors; c++) {
    if (initialCounts[c] > 0 && finalCounts[c] === 0) gone.add(c);
  }
  if (gone.size > 0) {
    const tally = new Map<number, Map<number, number>>();
    for (let i = 0; i < cells.length; i++) {
      const o = original[i];
      if (o < 0 || !gone.has(o)) continue;
      const f = state[positions[i]];
      if (f < 0 || f === o) continue;
      let m = tally.get(o);
      if (!m) {
        m = new Map<number, number>();
        tally.set(o, m);
      }
      m.set(f, (m.get(f) ?? 0) + 1);
    }
    for (const c of gone) {
      const m = tally.get(c);
      if (!m) continue;
      // 众数；平票取色索引小者，保证确定性
      let best = -1;
      let bestN = -1;
      for (const [f, n] of m) {
        if (n > bestN || (n === bestN && (best < 0 || f < best))) {
          best = f;
          bestN = n;
        }
      }
      if (best >= 0) mergeMap.set(beads[c].id, beads[best].id);
    }
  }

  return {
    cells: outCells,
    mergeMap,
    changedCount,
    mergedColorCount: mergeMap.size,
  };
}
