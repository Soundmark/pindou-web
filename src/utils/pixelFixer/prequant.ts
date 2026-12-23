/**
 * 检测前轻量清色（借鉴 pixel-snapper「量化先于网格检测」的排序）
 *
 * 背景：软渐变 AI 图的格边界带 2~6px 线性过渡，梯度剖面峰被摊平，
 * detectLattice 的 SNR 门（1.5）以 1~5% 之差失手（实测 gridpaper 1.483）。
 * 先 k-means 清成 ≤k 个平色，边界过渡被压成台阶 → 梯度峰重新立起来。
 *
 * 使用边界（重要）：只回收**失败路径**——detectGrid 主链（fast→lattice→paperGrid）
 * 全部失手后才在清色副本上重跑一次，成功路径零开销。512 副本上 k=16 的
 * k-means 约几十 ms，可接受。云函数侧暂不移植（客户端 detectResultImageGrid
 * 兜底已覆盖 AI 链路，见 docs/pixel-pipeline-comparison.md §四 P0-1）。
 *
 * k=16 的取值：AI 像素画的实际用色远小于 16，留出过渡色聚类的余量；
 * 过大会把渐变当结构、过小会吞掉稀有色。
 */
import { kmeansQuantize } from "./kmeans";

export function preQuantize(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  k = 16,
): { data: Uint8ClampedArray; w: number; h: number } {
  // rgb 空间：centers 直接就是回写的 RGB（oklab 模式的 centers 是 Lab 坐标，
  // 写回前还得反变换，对"清色锐化边界"这个目的没有额外收益）
  const { labels, centers } = kmeansQuantize(rgba, w, h, k, 60000, 42, "rgb");
  const n = w * h;
  const out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const lab = labels[i] * 3;
    out[o] = Math.round(centers[lab]);
    out[o + 1] = Math.round(centers[lab + 1]);
    out[o + 2] = Math.round(centers[lab + 2]);
    out[o + 3] = rgba[o + 3];
  }
  return { data: out, w, h };
}
