# AI 制作图纸 + 图纸保存（设计文档）

日期：2026-12-23
参考实现：`D:\github\pindou`（Taro 小程序 + `server/` 后端）

## 目标

1. 在 Web 创建流程中新增「AI 生图」模式：上传并裁剪照片 → 选风格/尺寸/可选描述 → 调用既有后端 `/api/ai` 生成像素画 → 客户端用移植的像素网格检测还原拼豆网格 → 进入现有编辑器，可继续涂色、保存、发布。
2. 补全「图纸保存」闭环：创建/AI 结果可保存为「我的图案」草稿；同一草稿再次保存走更新，不重复新建；我的图案里可打开草稿查看、载入编辑器继续编辑后再保存。

## 非目标

- 不实现 AI 生图历史弹窗、邀请/配额获取 UI（仅展示剩余次数并在生成后刷新）。
- 不修改 `D:\github\pindou\server` 后端（直接消费已有 `/api/ai`、`/api/referral`、`/api/diagram`、`/storage/policy`）。
- 草稿详情页不做原地编辑（编辑统一进 `/create` 编辑器）；草稿转为画廊发布仍走编辑器的「发布到画廊」。

## AI 制作图纸

### 入口与步骤

- `CreateMode` 增加 `"ai"`，`ModeSelector` 增加第 4 张卡片（`WandIcon`）。
- 步骤：`mode → upload → crop → ai → editor`（`MODE_STEPS.ai`）。
- 裁剪完成后进入 AI 配置步骤：
  - 风格（6 选 1）：人物写实 / 人物Q版 / 动物 / 物品 / 风景 / 通用（对应服务端 `styleType`: `human / human_chibi / animal / object / landscape / base`）。
  - 尺寸（3 选 1）：小 ≈24 格 / 中 ≈50 格 / 大 ≈75 格，按裁剪区域宽高比推导目标格数（最长边 = 预算，短边最小 8）。
  - 可选自定义描述（非空时覆盖风格预设，服务端 `customPrompt`）。
  - 显示剩余次数（来自 `AuthUser.remaining`）；未登录时引导登录后再生成；次数不足提示无配额。
- 生成中展示阶段文案：上传中 → AI 生成中 → 轮询等待（通常 60–90 秒）→ 解析网格/提取颜色。
- 成功后进入现有 `PatternEditor`；失败留在 AI 步骤可重试。

### 生成服务

新增 `src/services/aiService.ts`：

1. 裁剪结果 PNG（`croppedImageDataUrl` → Blob）经 `uploadToOss(file, "ai-style/source")` 上传。
2. `POST /api/ai` `{ action: "submit", imageFileID, styleType, size, gridWidth, gridHeight, customPrompt }`。
   - 成功返回 `recordId`、`remaining`、`promptWidth`、`promptHeight`。
   - 映射错误码：`NO_QUOTA` / `AI_NOT_CONFIGURED` / `BUSY` / `network_error`。
3. 每 8 秒轮询 `{ action: "poll", recordId }`，最多 30 次；`processing` 继续，`completed` 返回 `resultFileID` / `resultURL` / 尺寸元数据，`failed` 报错；超时调用 `{ action: "fail" }` 并在文案提示。
4. 用 `resultURL`（后端签发的短时效签名 URL）`fetch` 成 Blob，再转为本地 object URL 供检测与解码。
5. 生成后调用 `AuthProvider.refresh()` 刷新剩余次数。

### 结果图 → 拼豆网格

从参考仓库移植纯 TS 计算（无 Taro 依赖）：

- `src/utils/pixelFixer/*`：全部 20 个模块（fft/num/kmeans/twoStage/detect/autocorr/runlengths/selfsim/fusion/varcontrast/reconsearch/promote/lattice/paperGrid/prequant/anchorLattice/bbox/knownGrid/index 等）。
- `src/utils/gridDetection.ts`：`runGridDetection`、`twoStagePackGrid`、knownGrid 导出。
- `src/utils/patternExtractor.ts`：`extractCellColorsFromPacked`、`extractCellColorsTwoStage` 等；色板与匹配沿用本仓库 `src/utils/beadColors.ts`（221 色 MARD）及 `/public/beadLut.json`，使用前 `await loadLut()`。
- 扩展 `src/utils/colorQuantization.ts`：追加 `mergeLowFreqBeadColors`、`flattenSmoothBackground`（保留原有导出不变）。
- 新增 `src/utils/spatialDenoise.ts`：AI 图默认 `standard` 档位去杂色。

新增 `src/utils/aiPatternConvert.ts`（浏览器解码 + 编排）：

1. 加载图片像素（Canvas；检测路径最大边 2048，已知格数近似路径最大边 4096）。
2. 目标网格与对齐选择：
   - 预置风格（非自定义描述）且服务端返回 `promptWidth/promptHeight`：先在原生分辨率上 `tryExactGrid`（无损快速路径）；失败后 `analyzeKnownGrid({ approximate: true })` 尝试 offset / lattice 对齐（处理非整数格距与偏移）。
   - 自定义描述或上述无可靠结果：先跑客户端全图检测 `runGridDetection`，高置信且 8–200 格时按检测格数与真实格线 `twoStagePackGrid` 提取；仍不可靠时用推导的目标网格做兜底 two-stage 提取。
3. 提取的 RGBA 网格 → `extractCellColorsFromPacked`（CIEDE2000 珠色映射 + ΔE<3 近似色合并）。
4. 信息治理：`mergeLowFreqBeadColors({ softDeltaE: 4 })` → `flattenSmoothBackground` → `denoisePatternCells({ strength: "standard" })`。
5. `PatternCell[]` → 编辑器 `pixels: number[][]`（`__ERASED__`/透明格 → `EMPTY_CELL`，其余映射为 `BEAD_PALETTE` 下标）。

### 国际化与视觉

- `messages/zh.json` / `messages/en.json` 新增 `ai` 命名空间及 `create` 相关键（模式卡片、步骤名、风格/尺寸/描述、阶段文案、错误文案、剩余次数）。
- 遵守 `CLAUDE.md` 黏土风令牌与对比度规则；按钮/胶囊使用现有配方；移动端 375px 可用。

## 图纸保存

### 创建页（含 AI 结果）

- 新增状态 `draftId` / `draftTitle`：
  - `/create?load=<id>&source=my`：通过新 hook `useMyDiagram(id)`（`action: "getMy"`）载入草稿，记录 `draftId = id`、`draftTitle`，回填像素进入编辑器。
  - `/create?load=<id>`（公开图纸复刻）：沿用 `useDiagram`，`draftId` 为空。
- 编辑器操作区新增「保存」按钮（登录后打开命名弹窗 `SaveDraftDialog`；未登录沿用 `stashDraftAndLogin` 跳登录）：
  - 上传 ZIP + 缩略图到 OSS（`diagrams` 前缀，与现状一致），调 `saveMy`；携带 `_id: draftId ?? undefined`。
  - 首次保存记录返回 `id` 并展示「已保存到我的图案」；再次保存带 `_id` 走更新并展示「已更新」。
  - `PublishForm` 内的「保存草稿」复用同一保存函数，同样携带 `_id`，避免重复新建。
- 保存成功/失败提示使用 `create` 命名空间新增键。

### 我的图案与草稿详情

- `GalleryCard` 支持可选 `href`，默认仍为 `/patterns/<id>`。
- 我的图案「我的图案」tab 卡片链接改为 `/my-patterns/<id>`；「收藏」tab 仍指向公开详情 `/patterns/<id>`。
- 新增 `src/app/[locale]/my-patterns/[id]/page.tsx`：
  - 通过 `useMyDiagram(id)` 取草稿元数据并按 `fetchPatternZip` 还原像素。
  - 展示 `PatternCanvas` + `ColorLegend`（只读），提供：返回我的图案、下载 PNG、载入编辑器（`/create?load=<id>&source=my`）、删除。
  - 未登录展示登录引导；加载/失败/不存在使用现有占位与空态组件。
- `diagramService.ts` 新增 `useMyDiagram(id)`；`useSaveMyDiagram` / `useDeleteMyDiagram` 同步失效 `["my-diagram"]` 查询。

## 预计改动文件

- 新增：`src/services/aiService.ts`、`src/components/create/AiGeneratePanel.tsx`、`src/components/upload/SaveDraftDialog.tsx`、`src/utils/pixelFixer/*`、`src/utils/gridDetection.ts`、`src/utils/patternExtractor.ts`、`src/utils/spatialDenoise.ts`、`src/utils/aiPatternConvert.ts`、`src/app/[locale]/my-patterns/[id]/page.tsx`。
- 修改：`create/page.tsx`、`ModeSelector.tsx`、`GalleryCard.tsx`、`my-patterns/page.tsx`、`diagramService.ts`、`colorQuantization.ts`、`messages/zh.json`、`messages/en.json`、按需 `icons.tsx`。

## 验证

- `pnpm exec tsc --noEmit`
- `pnpm lint`
- `pnpm build`
- 手动检查：AI 模式全流程（需登录、有配额、后端已配置 AI）、保存新建→再次保存更新、我的图案查看草稿→载入编辑→保存回同一条草稿。
