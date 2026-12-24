import JSZip from "jszip";
import { BEAD_PALETTE, HIDDEN_COLOR_REPLACEMENTS } from "../src/utils/beadColors";
import { EMPTY_CELL, createEmptyGrid } from "../src/utils/pixelGrid";
import type { PatternMeta } from "../src/utils/patternZip";

export const MAX_BYTES = 16 * 1024 * 1024;

// Wire format uses MARD IDs, so a palette reordering cannot silently recolor a pattern.
const indices = new Map(BEAD_PALETTE.map(({ id }, i) => [id, i]));
export const MAX_SIDE = 256;

export function colorIndex(id: string): number {
  if (id === ".") return EMPTY_CELL;
  const index = indices.get(id);
  if (index === undefined) throw new Error(`Unknown MARD color: ${id}`);
  return index;
}

export function encodeGrid(grid: number[][]) {
  return grid.map(row => row.map(i => i === EMPTY_CELL ? "." : BEAD_PALETTE[i].id));
}

export function gridChanges(before: number[][], after: number[][]) {
  let count = 0;
  let left = before[0].length, top = before.length, right = 0, bottom = 0;
  after.forEach((row, y) => row.forEach((id, x) => {
    if (id === before[y][x]) return;
    count++;
    left = Math.min(x, left);
    top = Math.min(y, top);
    right = Math.max(x, right);
    bottom = Math.max(y, bottom);
  }));
  return { count, left, top, right, bottom };
}

// Cloud archives may come from an older client. Validate before allocating a grid
// and reject unknown colors instead of silently changing unrelated cells.
export async function readGrid(bytes: Uint8Array) {
  const zip = await JSZip.loadAsync(bytes);
  const file = zip.file("pattern.json");
  if (!file) throw Error("Missing pattern.json");
  const chunks: Buffer[] = [];
  let length = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = file.nodeStream();
    stream.on("error", reject).on("end", resolve).on("data", chunk => {
      length += chunk.length;
      if (length > MAX_BYTES) {
        stream.pause();
        reject(Error("Pattern too large"));
      } else chunks.push(Buffer.from(chunk));
    });
  });

  const { width, height, colorSystem, cells }: PatternMeta = JSON.parse(Buffer.concat(chunks).toString());
  if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= MAX_SIDE) ||
      (colorSystem && colorSystem !== "MARD") || !Array.isArray(cells) || cells.length > width * height) {
    throw Error("Invalid MARD grid");
  }
  const grid = createEmptyGrid(width, height);
  for (const { x, y, colorId } of cells) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || grid[y]?.[x] !== EMPTY_CELL ||
        typeof colorId !== "string" || colorId === ".") throw Error("Invalid cell");
    grid[y][x] = colorIndex(HIDDEN_COLOR_REPLACEMENTS[colorId] ?? colorId);
  }
  return grid;
}
