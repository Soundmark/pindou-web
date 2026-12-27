import { contentBBox } from "./bbox";
import { isInk, twoStagePack } from "./twoStage";

const SAMPLES = 9;

/** 与服务端风格提示词的用色上限一致，含白底。其他风格不强制限色。 */
export function iconColorLimit(style?: string | null): number | undefined {
  switch (style) {
    case "mini_pet_patch": return 9;
    case "teacup_pet": return 12;
    case "block_critter": return 8;
    default: return undefined;
  }
}

/** 用小尺寸的深色描边积分图比较候选格线，避免为每种相位重新采样整张图。 */
function outlineTable(data: Uint8ClampedArray, w: number, h: number, scale: number) {
  const width = Math.ceil(w / scale), height = Math.ceil(h / scale);
  const stride = width + 1;
  const sum = new Uint32Array(stride * (height + 1));
  for (let y = 0; y < height; y++) {
    const py = Math.min(h - 1, Math.floor((y + 0.5) * scale));
    let line = 0;
    for (let x = 0; x < width; x++) {
      const px = Math.min(w - 1, Math.floor((x + 0.5) * scale));
      const i = (py * w + px) * 4;
      if (isInk(data, i)) line++;
      sum[(y + 1) * stride + x + 1] = sum[y * stride + x + 1] + line;
    }
  }
  return { width, height, stride, sum, total: sum[sum.length - 1] };
}

function offsets(center: number, length: number, count: number, pitch: number, scale: number, extent: number) {
  // 最多平移半格，不能切掉主体。积分图外的留白不贡献描边。
  const radius = Math.min(0.5, (count - length / pitch) / 2 - 0.55);
  return Array.from({ length: 9 }, (_, i) => {
    const shift = (i - 4) * radius / 4;
    const cuts = Array.from({ length: count + 1 }, (_, j) => center + (j + shift - count / 2) * pitch);
    const indices = cuts.map(x => Math.max(0, Math.min(extent, Math.round(x / scale))));
    return { shift, cuts, indices };
  });
}

/**
 * 单体小图标经常比提示词多画几行。以轮廓落在同一格内的面积为准，联合搜索
 * 等比格距和横纵相位。准确格子由调用方优先处理，没有明显留白/描边时回退。
 */
export function fitIconGrid(
  data: Uint8ClampedArray, w: number, h: number, cols: number, rows: number, limit: number,
) {
  if (Math.min(cols, rows) < 8 || Math.max(cols, rows) > 80) return null;
  const box = contentBBox(data, w, h);
  if (!box || box.x === 0 || box.y === 0 || box.x + box.width >= w || box.y + box.height >= h) return null;
  const pitch0 = Math.max(box.width / cols, box.height / rows);
  if (pitch0 < 4 || pitch0 < Math.max(w / cols, h / rows) * 0.6) return null;

  const scale = Math.max(1, Math.floor(pitch0 / 10));
  const table = outlineTable(data, w, h, scale);
  const { stride, sum, total } = table;
  const share = total * scale * scale / (box.width * box.height);
  if (share < 0.03 || share > 0.7) return null;

  let best = -Infinity;
  let cutsX: number[] = [], cutsY: number[] = [];
  for (let step = 0; step < 36; step++) {
    const margin = 1.3 + step / 10;
    const pitch = Math.max(box.width / (cols - margin), box.height / (rows - margin));
    const xs = offsets(box.x + box.width / 2, box.width, cols, pitch, scale, table.width);
    const ys = offsets(box.y + box.height / 2, box.height, rows, pitch, scale, table.height);
    for (const x of xs) for (const y of ys) {
      let score = 0;
      for (let r = 0; r < rows; r++) {
        const top = y.indices[r] * stride, bottom = y.indices[r + 1] * stride;
        const dy = y.indices[r + 1] - y.indices[r];
        let prev = sum[bottom + x.indices[0]] - sum[top + x.indices[0]];
        for (let c = 0; c < cols; c++) {
          const right = x.indices[c + 1], dx = right - x.indices[c];
          const v = sum[bottom + right] - sum[top + right];
          // 计入足以赢得结构投票的描边，避免细线被均分进两格后消失。
          score += Math.max(0, v - prev - 0.39 * dx * dy);
          prev = v;
        }
      }
      score = score / total - 0.09 * (x.shift ** 2 + y.shift ** 2) - 0.003 * margin;
      if (score > best) {
        best = score;
        cutsX = x.cuts;
        cutsY = y.cuts;
      }
    }
  }
  // 每格均匀抽取 9×9 点，限制小程序上的临时内存。格线延伸到画布外时沿用空白边。
  const width = cols * SAMPLES, height = rows * SAMPLES;
  const pixels = new Uint8ClampedArray(width * height * 4);
  function positions(cuts: number[], count: number, extent: number) {
    const pitch = cuts[1] - cuts[0];
    return Array.from({ length: count * SAMPLES }, (_, i) =>
      Math.max(0, Math.min(extent - 1, Math.floor(cuts[0] + (i + 0.5) * pitch / SAMPLES))));
  }
  const xs = positions(cutsX, cols, w), ys = positions(cutsY, rows, h);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (ys[y] * w + xs[x]) * 4, j = (y * width + x) * 4;
    pixels[j] = data[i];
    pixels[j + 1] = data[i + 1];
    pixels[j + 2] = data[i + 2];
    pixels[j + 3] = data[i + 3];
  }
  const rgba = twoStagePack(pixels, width, height, cols, rows, limit * 2, 0, 0, { outline: true });
  retainHighlights(pixels, rgba, cols, rows);
  return { cutsX, cutsY, rgba, region: { x: 0, y: 0, width: w, height: h }, method: "twostage" as const, lossless: false };
}

function isLight(data: Uint8ClampedArray, i: number) {
  return data[i + 3] >= 128 && Math.min(data[i], data[i + 1], data[i + 2]) > 235;
}

/** 面积投票会吞掉眼睛里的小高光。只回取原图确有、四周几乎全暗的近白样本。 */
function retainHighlights(src: Uint8ClampedArray, dst: Uint8ClampedArray, cols: number, rows: number) {
  const w = cols * SAMPLES, h = rows * SAMPLES;
  // 在每格 9×9 的采样图上，检查半径约 2/3 格的八个方向。
  const ring = [-6, 6, -6 * w, 6 * w, -4 * w - 4, -4 * w + 4, 4 * w - 4, 4 * w + 4];
  const votes = new Map<number, { count: number; source: number }>();
  for (let y = SAMPLES; y < h - SAMPLES; y++) for (let x = SAMPLES; x < w - SAMPLES; x++) {
    const cell = Math.floor(y / SAMPLES) * cols + Math.floor(x / SAMPLES);
    const i = y * w + x;
    if (!isInk(dst, cell * 4) || !isLight(src, i * 4)) continue;
    let dark = 0;
    for (const delta of ring) if (isInk(src, (i + delta) * 4)) dark++;
    if (dark < 7) continue;
    const vote = votes.get(cell);
    if (vote) vote.count++;
    else votes.set(cell, { count: 1, source: i * 4 });
  }
  // 跨格的同一高光只留一颗，不能把一格宽的描边或独立瞳孔抹掉。
  const neighbors = [-1, 1, -cols, cols, -cols - 1, -cols + 1, cols - 1, cols + 1];
  const ranked = [...votes].map(([cell, vote]) => ({
    cell, ...vote, dark: neighbors.filter(d => isInk(dst, (cell + d) * 4)).length,
  })).sort((a, b) => b.count - a.count || b.dark - a.dark);
  for (const { cell, count, source, dark } of ranked) {
    if (count < 2 || dark < 3 || neighbors.some(d => isLight(dst, (cell + d) * 4))) continue;
    dst.set(src.subarray(source, source + 4), cell * 4);
  }
}
