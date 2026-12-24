import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import { colorIndex, encodeGrid, readGrid } from "./grid";
import { inspect, propose } from "./pattern";

test("regional edits preserve the input, protected cells and everything outside the region", () => {
  const original = [["A01", "A02", "A01"], ["H07", ".", "A02"]];
  const grid = original.map(row => row.map(colorIndex));
  const region = { x: 0, y: 0, width: 2, height: 2 };
  const next = propose(grid, {
    region, protect: ["H07"],
    replace: [{ from: "A01", to: "A02" }, { from: "A02", to: "A01" }, { from: "H07", to: "." }],
    paint: [{ x: 1, y: 1, color: "H07" }, { x: 0, y: 0, color: "." }],
  });
  assert.deepEqual(inspect(next, region).rows, [". A01", "H07 H07"]);
  assert.deepEqual(encodeGrid(next), [[".", "A01", "A01"], ["H07", "H07", "A02"]]);
  assert.throws(() => propose(grid, { region, paint: [{ x: 2, y: 0, color: "." }] }));
  assert.throws(() => propose(grid, { protect: ["H07"], paint: [{ x: 0, y: 1, color: "." }] }));
  assert.throws(() => propose(grid, { paint: [{ x: 0, y: 1, color: "unknown" }] }));
  assert.deepEqual(encodeGrid(grid), original);
});

test("standard cleanup removes a stray near-color without changing black or empty cells", () => {
  const grid = Array.from({ length: 10 }, () => Array(10).fill(colorIndex("A01")));
  grid[4][4] = colorIndex("A02");
  grid[2][2] = colorIndex("H07");
  grid[5][8] = -1;
  const next = propose(grid, { denoise: "standard" });
  assert.equal(next[4][4], colorIndex("A01"));
  assert.equal(next[2][2], grid[2][2]);
  assert.equal(next[5][8], -1);
  assert.deepEqual(propose(grid, { denoise: "standard", protect: ["A02"] }), grid);
});

test("cloud reader rejects malformed, oversized and unsupported patterns", async () => {
  const cell = { x: 0, y: 0, colorId: "A01" };
  const load = async (fields: object) => {
    const archive = new JSZip();
    archive.file("pattern.json", JSON.stringify({ width: 2, height: 2, cells: [cell], ...fields }));
    return readGrid(await archive.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
  };
  await assert.rejects(load({ width: 257 }), /Invalid/);
  await assert.rejects(load({ cells: [cell, cell] }), /Invalid/);
  await assert.rejects(load({ cells: [{ ...cell, y: 2 }] }), /Invalid/);
  await assert.rejects(load({ colorSystem: "COCO" }), /Invalid/);
  await assert.rejects(load({ cells: [{ ...cell, colorId: "unknown" }] }), /Unknown/);
  assert.equal((await load({ cells: [{ ...cell, colorId: "P01" }] }))[0][0], colorIndex("H01"));
});
