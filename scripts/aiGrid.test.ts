import assert from "node:assert/strict";
import test from "node:test";
import { fitAiCanvas, hasSquareGrid, runGridDetection, tryExactGrid } from "../src/utils/gridDetection";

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
