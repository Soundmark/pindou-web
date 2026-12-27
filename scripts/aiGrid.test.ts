import assert from "node:assert/strict";
import test from "node:test";
import { fitAiCanvas, hasSquareGrid, runGridDetection, tryExactGrid } from "../src/utils/gridDetection";
import { fitIconGrid, iconColorLimit } from "../src/utils/pixelFixer/iconGrid";
import { kmeansQuantize } from "../src/utils/pixelFixer/kmeans";
import { limitAiPalette } from "../src/utils/colorQuantization";
import { BEAD_PALETTE } from "../src/utils/beadColors";

function rectangle(w: number, h: number, left: number, top: number, width: number, height: number) {
  const data = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = top; y < top + height; y++) {
    for (let x = left; x < left + width; x++) {
      data.set([0, 0, 0, 255], (y * w + x) * 4);
    }
  }
  return data;
}

test("asymmetric white margins do not change the shape of a square", () => {
  for (const [cols, rows] of [[56, 75], [75, 56]]) {
    const w = cols * 4, h = rows * 4;
    const data = rectangle(w, h, 13, 21, 120, 120);
    const fit = fitAiCanvas(data, w, h, cols, rows);
    assert.ok(fit);
    assert.equal((fit.cutsX[cols] - fit.cutsX[0]) / cols, (fit.cutsY[rows] - fit.cutsY[0]) / rows);
    const dark = (x: number, y: number) => fit.rgba[(y * cols + x) * 4] < 128;
    assert.equal(Array.from({length: cols}, (_, x) => dark(x, 10)).filter(Boolean).length, 30);
    assert.equal(Array.from({length: rows}, (_, y) => dark(10, y)).filter(Boolean).length, 30);
    assert.ok(!dark(0, 0));
  }
});

test("different canvas ratio pads both sides without stretching the source", () => {
  const fit = fitAiCanvas(rectangle(60, 100, 0, 0, 60, 100), 60, 100, 20, 20);
  assert.ok(fit);
  assert.equal(fit.cutsX[4], 0);
  assert.equal(fit.cutsX[16], 60);
  for (let x = 0; x < 20; x++) {
    assert.equal(fit.rgba[x * 4 + 3], x >= 4 && x < 16 ? 255 : 0);
  }
});

test("grid lines use each axis's own origin, including on a detection thumbnail", () => {
  const det = runGridDetection(rectangle(42, 38, 7, 3, 20, 24), 42, 38, 0.5);
  assert.deepEqual([det.cutsX[0], det.cutsY[0]], [14, 6]);
  assert.ok(hasSquareGrid(det, 84, 76));
  assert.ok(!hasSquareGrid({ ...det, stepY: det.stepX * 1.1 }, 84, 76));
  assert.ok(!hasSquareGrid({ ...det, cols: det.cols + 5 }, 84, 76));
});

test("an exact grid with transparent margins stays lossless", () => {
  const data = new Uint8ClampedArray(40 * 40 * 4);
  for (let y = 16; y < 20; y++) for (let x = 8; x < 12; x++) {
    data.set([0, 128, 64, 255], (y * 40 + x) * 4);
  }
  const exact = tryExactGrid(data, 40, 40, 10, 10);
  assert.ok(exact?.lossless);
  assert.equal(exact.rgba[3], 0);
  assert.equal(exact.rgba[(4 * 10 + 2) * 4 + 3], 255);
});

test("large-image clustering includes the subject below a blank first 60,000 pixels", () => {
  const data = rectangle(500, 500, 50, 200, 400, 200);
  for (const space of ["rgb", "oklab"] as const) {
    const run = () => kmeansQuantize(data, 500, 500, 2, 60000, 42, space);
    const { labels } = run();
    assert.notEqual(labels[0], labels[250 * 500 + 250]);
    assert.deepEqual(labels, run().labels);
  }
});

test("icon fitting uses one pitch on both axes, keeping thin ink and the whole subject", () => {
  const w = 301, h = 288;
  const data = rectangle(w, h, 57, 19, 192, 240);
  for (let y = 31; y < 247; y++) for (let x = 69; x < 237; x++) {
    data.set([245, 160, 50, 255], (y * w + x) * 4);
  }
  const icon = fitIconGrid(data, w, h, 24, 24, 8);
  assert.ok(icon);
  const { cutsX, cutsY, rgba } = icon;
  assert.ok(Math.abs(cutsX[24] - cutsX[0] - (cutsY[24] - cutsY[0])) < 1e-6);
  assert.ok(cutsX[0] < 57 && cutsX[24] > 249 && cutsY[0] < 19 && cutsY[24] > 259);
  const line = Array.from({ length: 24 }, (_, x) => rgba[(12 * 24 + x) * 4]);
  assert.equal(line.filter(r => r === 0).length, 2);
  assert.ok(line.every(r => r === 0 || r === 245 || r === 255), "no blended gray at the edges");
  assert.equal(fitIconGrid(new Uint8ClampedArray(w * h * 4), w, h, 24, 24, 9), null);
});

test("a tiny highlight is restored only when present inside the dark area", () => {
  const w = 288;
  const data = rectangle(w, w, 24, 24, 240, 240);
  const fill = (x0: number, y0: number, size: number, rgb: number[]) => {
    for (let y = y0; y < y0 + size; y++) for (let x = x0; x < x0 + size; x++) {
      data.set(rgb, (y * w + x) * 4);
    }
  };
  fill(36, 36, 216, [245, 160, 50]);
  fill(74, 110, 44, [0, 0, 0]);
  fill(170, 110, 44, [0, 0, 0]);
  fill(94, 130, 5, [255, 255, 255]);
  const icon = fitIconGrid(data, w, w, 24, 24, 8);
  assert.ok(icon);
  const { cutsX, cutsY, rgba } = icon;
  function countHighlights(center: number) {
    let n = 0;
    for (let y = 0; y < 24; y++) for (let x = 0; x < 24; x++) {
      const dx = (cutsX[x] + cutsX[x + 1]) / 2 - center;
      const dy = (cutsY[y] + cutsY[y + 1]) / 2 - 132;
      if (Math.abs(dx) < 20 && Math.abs(dy) < 20 && rgba[(y * 24 + x) * 4 + 2] > 235) n++;
    }
    return n;
  }
  assert.equal(countHighlights(96), 1);
  assert.equal(countHighlights(192), 0);
});

test("only the low-color icon presets impose a color limit", () => {
  assert.equal(iconColorLimit("mini_pet_patch"), 9);
  assert.equal(iconColorLimit("teacup_pet"), 12);
  assert.equal(iconColorLimit("block_critter"), 8);
  assert.equal(iconColorLimit("hero_chibi"), undefined);
  assert.equal(iconColorLimit(undefined), undefined);
});

test("palette reduction keeps a rare accent, the white ground and erased cells", () => {
  const ids = [...Array(30).fill("H02"), ...Array(15).fill("H07"), ...Array(10).fill("H16"), "A06"];
  const cells = ids.map((id, x) => ({ x, y: 0, color: BEAD_PALETTE.find(c => c.id === id)! }));
  const erased = { x: cells.length, y: 0, color: { ...cells[0].color, id: "__ERASED__" } };
  cells.push(erased);
  const result = limitAiPalette(cells, 3);
  assert.deepEqual(new Set(result.map(c => c.color.id)), new Set(["H02", "H07", "A06", "__ERASED__"]));
  assert.equal(result.at(-1), erased);
  assert.equal(cells[50].color.id, "H16");
  assert.equal(limitAiPalette(cells, 4), cells);
});
