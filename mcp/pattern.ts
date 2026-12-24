import sharp from "sharp";
import { z } from "zod";
import { BEAD_PALETTE } from "../src/utils/beadColors";
import { colorIndex, encodeGrid, MAX_SIDE } from "./grid";
import { pixelsToCells, cellsToPixels } from "../src/utils/patternZip";
import { denoisePatternCells } from "../src/utils/spatialDenoise";
import { cloneGrid, EMPTY_CELL } from "../src/utils/pixelGrid";

const position = z.number().int().min(0).max(MAX_SIDE - 1);
const length = z.number().int().positive().max(MAX_SIDE);
export const region = z.object({ x: position, y: position, width: length, height: length }).strict();
type Region = z.infer<typeof region>;

const color = z.string().min(1).max(12);
export const edits = {
  region: region.optional().describe("Only change this rectangle. All coordinates are absolute, zero-based from top left."),
  denoise: z.enum(["light", "standard", "strong"]).optional().describe("Optional noise cleanup first. Prefer standard to protect details."),
  protect: z.array(color).max(256).optional().describe("Never change cells originally using these MARD IDs. Dot protects empty cells."),
  replace: z.array(z.object({ from: color, to: color }).strict()).max(256).optional()
    .describe("Simultaneous color substitutions after cleanup. Dot means empty."),
  paint: z.array(z.object({ x: position, y: position, color }).strict()).max(4096).optional()
    .describe("Final individual edits. Use a MARD ID to paint or dot to erase."),
};
type Edits = z.infer<z.ZodObject<typeof edits>>;

export function bounds(grid: number[][], rect?: Region) {
  const width = grid[0].length;
  const height = grid.length;
  if (!rect) return { x: 0, y: 0, width, height };
  if (rect.x + rect.width > width || rect.y + rect.height > height) throw Error("Region exceeds pattern");
  return rect;
}

export function propose(grid: number[][], edit: Edits) {
  const box = bounds(grid, edit.region);
  const locked = new Set(edit.protect?.map(colorIndex));
  const replacements = new Map<number, number>();
  for (const { from, to } of edit.replace ?? []) {
    const id = colorIndex(from);
    if (replacements.has(id)) throw Error("Duplicate source color");
    replacements.set(id, colorIndex(to));
  }
  const next = cloneGrid(grid);
  // Keep surrounding context for denoising, but only write inside the requested area.
  const clean = edit.denoise
    ? cellsToPixels(denoisePatternCells(pixelsToCells(grid), {
        strength: edit.denoise, excludedIds: edit.protect,
      }).cells, grid[0].length, grid.length)
    : grid;
  for (let y = box.y; y < box.y + box.height; y++) {
    for (let x = box.x; x < box.x + box.width; x++) {
      if (!locked.has(grid[y][x])) next[y][x] = replacements.get(clean[y][x]) ?? clean[y][x];
    }
  }
  for (const { x, y, color } of edit.paint ?? []) {
    if (x < box.x || y < box.y || x >= box.x + box.width || y >= box.y + box.height) {
      throw Error(`Cell (${x}, ${y}) outside region`);
    }
    if (locked.has(grid[y][x])) throw Error(`Cell (${x}, ${y}) is protected`);
    next[y][x] = colorIndex(color);
  }
  return next;
}

export function inspect(grid: number[][], rect?: Region) {
  const box = bounds(grid, rect);
  const rows = grid.slice(box.y, box.y + box.height).map(row => row.slice(box.x, box.x + box.width));
  const counts = new Map<number, number>();
  for (const row of rows) for (const id of row) {
    if (id !== EMPTY_CELL) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const colors = [...counts].sort((a, b) => b[1] - a[1]).map(([i, count]) => ({
    id: BEAD_PALETTE[i].id, hex: BEAD_PALETTE[i].hex, count,
  }));
  return {
    size: { width: grid[0].length, height: grid.length },
    region: box,
    colors,
    rows: box.width * box.height <= 1024 ? encodeGrid(rows).map(row => row.join(" ")) : undefined,
  };
}

export async function renderPng(grid: number[][], rect?: Region) {
  const box = bounds(grid, rect);
  const { width, height } = box;
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = BEAD_PALETTE[grid[y + box.y][x + box.x]];
      if (c) rgba.set([c.r, c.g, c.b, 255], (y * width + x) * 4);
    }
  }
  const scale = Math.min(32, Math.floor(768 / Math.max(width, height)));
  return sharp(rgba, { raw: { width, height, channels: 4 } })
    .resize(width * scale, height * scale, { kernel: "nearest" }).png().toBuffer();
}

export async function preview(grid: number[][], rect?: Region) {
  const png = await renderPng(grid, rect);
  return { type: "image" as const, mimeType: "image/png", data: png.toString("base64") };
}
