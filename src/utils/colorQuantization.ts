import { getColorDistance } from "./beadColors";
import type { BeadColor } from "./beadColors";
import type { PatternCell } from "@/types/bead";

export type ColorSimplifyLevel = "none" | "low" | "medium" | "high";

export const SIMPLIFY_CONFIG: Record<ColorSimplifyLevel, { maxColors: number; minClusterSize: number; mergeThreshold: number }> = {
  none: { maxColors: Infinity, minClusterSize: 1, mergeThreshold: 0 },
  low: { maxColors: 24, minClusterSize: 3, mergeThreshold: 8 },
  medium: { maxColors: 16, minClusterSize: 5, mergeThreshold: 12 },
  high: { maxColors: 8, minClusterSize: 8, mergeThreshold: 15 },
};

export function mergeSimilarBeadColors(
  colorStats: { color: BeadColor; count: number }[],
  maxColors: number,
  excludedIds: string[] = ["H02"]
): Map<string, string> {
  if (colorStats.length <= maxColors) return new Map();

  const protectedColors = colorStats.filter((s) => excludedIds.includes(s.color.id));
  const mergeable = colorStats.filter((s) => !excludedIds.includes(s.color.id));
  const sorted = [...mergeable].sort((a, b) => b.count - a.count);

  const mapping = new Map<string, string>();
  const merged: { color: BeadColor; count: number }[] = [];

  for (const pc of protectedColors) {
    merged.push({ color: pc.color, count: pc.count });
    mapping.set(pc.color.id, pc.color.id);
  }

  const slots = Math.max(0, maxColors - protectedColors.length);
  for (let i = 0; i < Math.min(slots, sorted.length); i++) {
    merged.push({ color: sorted[i].color, count: sorted[i].count });
    mapping.set(sorted[i].color.id, sorted[i].color.id);
  }

  for (let i = slots; i < sorted.length; i++) {
    let minDist = Infinity, nearestIdx = 0;
    for (let j = 0; j < merged.length; j++) {
      const dist = getColorDistance(sorted[i].color, merged[j].color);
      if (dist < minDist) { minDist = dist; nearestIdx = j; }
    }
    merged[nearestIdx].count += sorted[i].count;
    mapping.set(sorted[i].color.id, merged[nearestIdx].color.id);
  }

  return mapping;
}

export function getRecommendedSimplifyLevel(colorCount: number, gridSize: number): ColorSimplifyLevel {
  if (gridSize <= 40) {
    if (colorCount > 16) return "high";
    if (colorCount > 10) return "medium";
    return "low";
  }
  if (gridSize <= 70) {
    if (colorCount > 20) return "medium";
    if (colorCount > 12) return "low";
    return "none";
  }
  if (colorCount > 30) return "low";
  return "none";
}

/**
 * 智能低频合并：收拢 AI 软渐变背景被逐格采样拆出的相近杂色珠
 *
 * AI 生图的"纯色"背景实为软渐变，逐格采样 + 逐格独立最近邻匹配后会被拆成
 * 多种 ΔE 相邻 3~8 的珠色；mergeSimilarBeadResults（ΔE<3）与"颜色简化"
 * （全局硬限色、默认关闭）都覆盖不到这段盲区。
 *
 * 算法：迭代式，每轮在在用色集合里找 ΔE2000 最小的可并色对：
 * - ΔE < hardDeltaE：无条件并（同 mergeSimilarBeadResults 的 ΔE<3 语义，略放宽）；
 * - hardDeltaE ≤ ΔE < softDeltaE：仅当 cnt(少)/cnt(多) < maxFreqRatio 时并；
 * - ΔE ≥ softDeltaE：永不并（保护有意的强调色与同系渐变）。
 * 少量并入大量后锚点频次增大，外围渐变带逐轮被吸附（链式收敛）；
 * 锚点始终是真实珠色（不重算质心），合并总跨度被 softDeltaE 硬限。
 */
export interface SmartMergeOptions {
  /** ΔE < hard 无条件并（绕过频次比），默认 4.0 */
  hardDeltaE?: number;
  /** hard ≤ ΔE < soft 需通过频次比才并，默认 6.0 */
  softDeltaE?: number;
  /** cnt(少)/cnt(多) ≥ 此值的邻近色对不并（双方都是有意的独立色），默认 0.5 */
  maxFreqRatio?: number;
  /** 冻结色：既不作合并源也不作合并目标，默认 [] */
  excludedIds?: string[];
}

export interface SmartMergeResult {
  /** 合并后的新 cells 数组（不 mutate 入参） */
  cells: PatternCell[];
  /** 被并色 id → 最终目标 id（传递链已解析） */
  mergeMap: Map<string, string>;
  /** 消除的色种数 */
  mergedColorCount: number;
}

export function mergeLowFreqBeadColors(
  cells: PatternCell[],
  options?: SmartMergeOptions
): SmartMergeResult {
  const hardDeltaE = options?.hardDeltaE ?? 4.0;
  const softDeltaE = options?.softDeltaE ?? 6.0;
  const maxFreqRatio = options?.maxFreqRatio ?? 0.5;
  const excluded = new Set(options?.excludedIds ?? []);

  // 统计在用色种；透明擦除格（patternExtractor 的 __ERASED__）与冻结色不参与
  const stats = new Map<string, { bead: BeadColor; count: number; order: number }>();
  let order = 0;
  for (const cell of cells) {
    const id = cell.color.id;
    if (id === "__ERASED__" || excluded.has(id)) continue;
    const s = stats.get(id);
    if (s) {
      s.count++;
    } else {
      stats.set(id, { bead: cell.color, count: 1, order: order++ });
    }
  }

  const mergeMap = new Map<string, string>();
  if (stats.size <= 1) {
    return { cells, mergeMap, mergedColorCount: 0 };
  }

  const ids = Array.from(stats.keys());
  const idxOf = new Map(ids.map((id, i) => [id, i]));
  // ΔE 与频次无关，色对矩阵只算一次
  const de = ids.map((a) =>
    ids.map((b) => (a === b ? 0 : getColorDistance(stats.get(a)!.bead, stats.get(b)!.bead)))
  );

  const active = new Set(ids);
  const cnt = new Map(ids.map((id) => [id, stats.get(id)!.count]));
  const parent = new Map(ids.map((id) => [id, id]));

  // 每轮只并全局最小 ΔE 的可并色对：链式收敛渐变带，且每步独立过 ΔE 门槛
  for (;;) {
    const arr = Array.from(active);
    let best: { lo: string; hi: string; d: number } | null = null;
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const a = arr[i];
        const b = arr[j];
        const d = de[idxOf.get(a)!][idxOf.get(b)!];
        if (d >= softDeltaE) continue;
        // 频次大者为锚；相等取首现序靠前者，保证确定性
        const ca = cnt.get(a)!;
        const cb = cnt.get(b)!;
        let hi = a;
        let lo = b;
        if (cb > ca || (cb === ca && stats.get(b)!.order < stats.get(a)!.order)) {
          hi = b;
          lo = a;
        }
        if (d >= hardDeltaE && cnt.get(lo)! / cnt.get(hi)! >= maxFreqRatio) continue;
        if (!best || d < best.d) best = { lo, hi, d };
      }
    }
    if (!best) break;
    parent.set(best.lo, best.hi);
    active.delete(best.lo);
    cnt.set(best.hi, cnt.get(best.hi)! + cnt.get(best.lo)!);
  }

  // 沿 parent 链解析到最终根
  for (const id of ids) {
    let r = id;
    while (parent.get(r) !== r) r = parent.get(r)!;
    if (r !== id) mergeMap.set(id, r);
  }

  if (mergeMap.size === 0) {
    return { cells, mergeMap, mergedColorCount: 0 };
  }

  // 目标色引用缓存，避免逐格查找
  const targetBead = new Map<string, BeadColor>();
  for (const [from, to] of mergeMap) {
    const bead = stats.get(to)!.bead;
    targetBead.set(to, bead);
    targetBead.set(from, bead);
  }

  return {
    cells: cells.map((cell) => {
      const bead = targetBead.get(cell.color.id);
      return bead ? { ...cell, color: bead } : cell;
    }),
    mergeMap,
    mergedColorCount: mergeMap.size,
  };
}

/**
 * 平滑背景区塌缩：把与图像边界连通的大片平滑渐变区收拢为一种珠色
 *
 * AI 生图的背景常是跨 10ΔE 以上的宽渐变（如 H15→H03 灰渐变，ΔE 11.75），
 * 逐格采样后拆成多种难分的灰珠；mergeLowFreqBeadColors 的 ΔE<6 上限覆盖不到。
 *
 * 算法：锚 = 边界主导色（边界格中最多数的珠色，即"贴边的背景色"）。
 * 同一阈值 T 扮演两个角色：
 * 1. 锚门控泛洪：从距锚 <T 的边界格出发，只扩散到距锚 <T 的相邻格；
 * 2. 塌缩：区内色（泛洪保证全部距锚 <T）并入锚。
 *
 * 为什么锚取边界主导色而非泛洪后区域主导色：只比相邻格对的泛洪会被主体
 * 边缘的混合格"桥接"，把背景和主体连成一个区域，区域主导色可能变成主体色，
 * 反向摧毁主体阴影（真实夹具已复现）。锚定边界后主体/暗角色距锚远，
 * 进不了区域，也永远成不了锚。
 *
 * 重映射是格级（只改区内格子）：主体常与背景共用浅色珠号（a.jpg 银甲与
 * 白纸背景共用 H11/H14，锚为白时整个银灰系都落进 ΔE<12.5 球内），颜色级
 * 重映射会把区外主体格连带换色。区外同色号格子由此原样保留。
 */
export interface SmoothFlattenOptions {
  /** 泛洪扩散与塌缩共用的 ΔE 阈值，默认 12.5（H15→H03 11.75 可并，H14/H23/H04 13.36+ 保留） */
  thresholdDeltaE?: number;
  /** 冻结色：不参与泛洪也不参与塌缩，默认 [] */
  excludedIds?: string[];
}

export function flattenSmoothBackground(
  cells: PatternCell[],
  options?: SmoothFlattenOptions
): SmartMergeResult {
  const threshold = options?.thresholdDeltaE ?? 12.5;
  const excluded = new Set(options?.excludedIds ?? []);
  const mergeMap = new Map<string, string>();
  if (cells.length === 0) {
    return { cells, mergeMap, mergedColorCount: 0 };
  }

  // 建网格索引（0..W-1 / 0..H-1）；擦除格与冻结色视为墙
  let width = 0;
  let height = 0;
  for (const cell of cells) {
    if (cell.x + 1 > width) width = cell.x + 1;
    if (cell.y + 1 > height) height = cell.y + 1;
  }
  const size = width * height;
  const beadList: BeadColor[] = [];
  const beadIdxById = new Map<string, number>();
  const grid = new Int32Array(size).fill(-1);
  for (const cell of cells) {
    const id = cell.color.id;
    if (id === "__ERASED__" || excluded.has(id)) continue;
    let bi = beadIdxById.get(id);
    if (bi === undefined) {
      bi = beadList.length;
      beadList.push(cell.color);
      beadIdxById.set(id, bi);
    }
    grid[cell.y * width + cell.x] = bi;
  }
  if (beadList.length === 0) {
    return { cells, mergeMap, mergedColorCount: 0 };
  }

  // 相邻格/色对 ΔE 缓存（bead 数最多数百，直接查表）
  const nBeads = beadList.length;
  const deCache = new Map<number, number>();
  const deBetween = (a: number, b: number): number => {
    const key = a < b ? a * nBeads + b : b * nBeads + a;
    let d = deCache.get(key);
    if (d === undefined) {
      d = getColorDistance(beadList[a], beadList[b]);
      deCache.set(key, d);
    }
    return d;
  };

  // 锚 = 边界主导色：边界格中格数最多的珠色（并列取扫描序靠前，保证确定性）
  const borderCount = new Map<number, number>();
  let anchor = -1;
  let anchorCount = 0;
  const noteBorder = (p: number): void => {
    const bi = grid[p];
    if (bi < 0) return;
    const c = (borderCount.get(bi) ?? 0) + 1;
    borderCount.set(bi, c);
    if (c > anchorCount) {
      anchorCount = c;
      anchor = bi;
    }
  };
  for (let x = 0; x < width; x++) {
    noteBorder(x);
    noteBorder((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    noteBorder(y * width);
    noteBorder(y * width + width - 1);
  }
  if (anchor < 0) {
    return { cells, mergeMap, mergedColorCount: 0 };
  }

  // 锚门控泛洪：从距锚 <T 的边界格出发，只扩散到距锚 <T 的相邻格。
  // 只比相邻格对的方案会被主体边缘的混合格"桥接"进主体（真实夹具已复现）；
  // 锚门控下主体/暗角色距锚远，进不了区域，也永远成不了锚。
  const nearAnchor: boolean[] = beadList.map((_, i) => deBetween(anchor, i) < threshold);
  const visited = new Uint8Array(size);
  const queue = new Int32Array(size);
  let qHead = 0;
  let qTail = 0;
  const visit = (p: number): void => {
    if (!visited[p] && grid[p] >= 0 && nearAnchor[grid[p]]) {
      visited[p] = 1;
      queue[qTail++] = p;
    }
  };
  for (let x = 0; x < width; x++) {
    visit(x);
    visit((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    visit(y * width);
    visit(y * width + width - 1);
  }
  while (qHead < qTail) {
    const p = queue[qHead++];
    const x = p % width;
    const tryNeighbor = (q: number): void => {
      if (!visited[q] && grid[q] >= 0 && nearAnchor[grid[q]]) {
        visited[q] = 1;
        queue[qTail++] = q;
      }
    };
    if (x > 0) tryNeighbor(p - 1);
    if (x < width - 1) tryNeighbor(p + 1);
    if (p >= width) tryNeighbor(p - width);
    if (p + width < size) tryNeighbor(p + width);
  }

  // 区内色集合（泛洪门控保证全部距锚 <T）；mergeMap 仅作日志——
  // 重映射是格级的，区内色号在区外可能仍有格子（部分消除）
  const regionBeads = new Set<number>();
  for (let p = 0; p < size; p++) {
    if (visited[p]) regionBeads.add(grid[p]);
  }
  regionBeads.delete(anchor);
  for (const bi of regionBeads) {
    mergeMap.set(beadList[bi].id, beadList[anchor].id);
  }
  if (mergeMap.size === 0) {
    return { cells, mergeMap, mergedColorCount: 0 };
  }

  // 格级重映射：只有区内的格子变锚色。主体常与背景共用浅色珠号
  // （a.jpg 银甲与白纸背景共用 H11/H14，颜色级重映射会把区外 222 格
  // 银甲连坐成白），故按 visited 逐格判断，区外同色号格子原样保留。
  const anchorColor = beadList[anchor];
  return {
    cells: cells.map((cell) =>
      visited[cell.y * width + cell.x] ? { ...cell, color: anchorColor } : cell
    ),
    mergeMap,
    mergedColorCount: mergeMap.size,
  };
}

/**
 * 受限色板的图标采用实际出现的 MARD 色号。每轮补入与已选色差异较大的颜色，
 * 频次只取四次方根，让仅有一两格的鼻尖、舌头等点缀也有机会保留。
 */
export function limitAiPalette(cells: PatternCell[], limit: number): PatternCell[] {
  const colors = new Map<string, { color: BeadColor; count: number; distance: number; nearest: BeadColor }>();
  for (const { color } of cells) {
    if (color.id === "__ERASED__") continue;
    const entry = colors.get(color.id);
    if (entry) entry.count++;
    else colors.set(color.id, { color, count: 1, distance: Infinity, nearest: color });
  }
  if (colors.size <= limit || limit < 1) return cells;
  const entries = [...colors.values()].sort((a, b) => b.count - a.count);
  let selected = colors.get("H02") ?? entries[0];
  for (let i = 0; i < limit; i++) {
    let next = selected, best = 0;
    for (const entry of entries) {
      const distance = getColorDistance(entry.color, selected.color);
      if (distance < entry.distance) {
        entry.nearest = selected.color;
        entry.distance = distance;
      }
      const score = entry.distance * entry.count ** 0.25;
      if (score > best) {
        best = score;
        next = entry;
      }
    }
    if (!best) break;
    selected = next;
  }
  return cells.map(cell => {
    const color = colors.get(cell.color.id)?.nearest;
    return color && color.id !== cell.color.id ? { ...cell, color } : cell;
  });
}
