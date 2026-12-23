# AI 制作图纸 + 图纸保存 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Web 端新增 AI 生图创建模式（上传→裁剪→AI 生成→客户端网格检测→编辑器），并补全「我的图案」草稿保存/查看/继续编辑闭环。

**Architecture:** 复用后端既有 `/api/ai`、`/api/referral`、`/api/diagram`、`/storage/policy`；从参考仓库 `D:\github\pindou` 移植纯 TS 的 `pixelFixer`/`gridDetection`/`patternExtractor`/`spatialDenoise`/颜色治理函数；Web 侧用 Canvas 解码与 `aiPatternConvert.ts` 编排结果图→拼豆网格；保存走 `saveMy`（带 `_id` 更新），草稿详情页通过 `getMy` 读取并回载到 `/create?load=<id>&source=my`。

**Tech Stack:** Next.js 16 App Router、React 19、TypeScript strict、React Query v5、next-intl、Tailwind v4、JSZip。

**Spec:** `docs/superpowers/specs/2026-12-23-ai-pattern-and-draft-save-design.md`

## Global Constraints

- 新增面向用户字符串必须走 `messages/zh.json` 与 `messages/en.json`，导航用 `@/i18n/navigation`。
- 遵循 `CLAUDE.md` 黏土风令牌与对比度规则（粉底 `text-primary-ink`、浅底粉字 `text-primary-strong`、触控 ≥44px、移动端 375px 可用）。
- 不修改后端仓库；不引入新依赖。
- 校验命令：`pnpm exec tsc --noEmit`、`pnpm lint`、`pnpm build`。

## Review Focus

- AI 结果图非整数格距/偏移时，检测与已知格数对齐是否仍能产出正确网格（无法可靠对齐时回退目标格数并继续，不崩溃）。
- 未登录或配额为 0 时进入 AI 生成，应明确引导登录/提示次数不足，不发付费请求。
- 草稿 ZIP 走服务端代理回退时需携带 Bearer token，否则草稿详情加载 403。
- 同一草稿连续保存必须更新同一条 `_id`，不重复新建。
- 我的图案中公开收藏项仍跳转 `/patterns/<id>`，草稿项跳 `/my-patterns/<id>`。

---

### Task 1: 移植像素网格检测与提取纯计算模块

**Files:**
- Create: `src/utils/pixelFixer/*.ts`（自 `D:\github\pindou\src\pages\index\utils\pixelFixer\` 复制 20 个文件）
- Create: `src/utils/gridDetection.ts`
- Create: `src/utils/patternExtractor.ts`
- Create: `src/utils/spatialDenoise.ts`
- Modify: `src/utils/colorQuantization.ts`（追加 `SmartMergeOptions`/`SmartMergeResult`/`mergeLowFreqBeadColors`/`SmoothFlattenOptions`/`flattenSmoothBackground`）
- Modify: `src/types/bead.ts`（增加 `DenoiseStrength`）

**Interfaces:**
- Produces: `runGridDetection`, `twoStagePackGrid`, `tryExactGrid`, `analyzeKnownGrid`, `extractCellColorsFromPacked`, `extractCellColorsTwoStage`, `mergeLowFreqBeadColors`, `flattenSmoothBackground`, `denoisePatternCells`。

- [ ] 复制 `pixelFixer` 全部文件到 `src/utils/pixelFixer/`
- [ ] 复制 `gridDetection.ts`、`patternExtractor.ts`、`spatialDenoise.ts`，将 `constants/beadColors` 改为 `@/utils/beadColors`，`../types` 改为 `@/types/bead`
- [ ] 从参考 `colorQuantization.ts` 追加低频合并与平滑背景塌缩实现，补 `PatternCell` 导入
- [ ] 运行 `pnpm exec tsc --noEmit`，修复 strict 模式类型错误

### Task 2: AI 结果图转换编排

**Files:**
- Create: `src/utils/aiPatternConvert.ts`

**Interfaces:**
- Consumes: Task 1 的函数与 `loadLut`/`BEAD_PALETTE`/`createEmptyGrid`。
- Produces: `computeAiGrid(cropW, cropH, size)`、`convertAiResultToPixels(blobUrl, opts)`。

- [ ] 实现 Canvas 解码（最大边 2048/4096）与 object URL 加载
- [ ] 实现 exact → analyzeKnownGrid(approximate) → runGridDetection → 目标格数兜底的提取链
- [ ] 提取后接 `extractCellColorsFromPacked`、低频合并、平滑背景塌缩、空间去杂色，输出 `pixels: number[][]`

### Task 3: AI 服务与创建页 AI 模式

**Files:**
- Create: `src/services/aiService.ts`
- Create: `src/components/create/AiGeneratePanel.tsx`
- Modify: `src/components/create/ModeSelector.tsx`
- Modify: `src/app/[locale]/create/page.tsx`
- Modify: `messages/zh.json` / `messages/en.json`（`create`、`ai` 命名空间）
- Modify: `src/components/editor/icons.tsx`（按需图标）

**Interfaces:**
- Produces: `aiStylize(input, opts)` 返回 `{ resultURL, promptWidth, promptHeight, outputWidth, outputHeight, remaining }`。

- [ ] 实现上传源图（`ai-style/source`）→ submit → 8s 轮询（30 次）→ 超时 fail 退次
- [ ] `CreateMode` 加 `"ai"`，步骤 `mode→upload→crop→ai→editor`
- [ ] AI 面板：6 风格、3 尺寸、可选描述、剩余次数、未登录引导、阶段文案与错误映射
- [ ] 生成完成后转换进编辑器；失败留在 AI 步骤可重试

### Task 4: 图纸保存（新建/更新）与草稿加载

**Files:**
- Create: `src/components/upload/SaveDraftDialog.tsx`
- Modify: `src/services/diagramService.ts`（新增 `useMyDiagram`，保存/删除同步失效）
- Modify: `src/app/[locale]/create/page.tsx`（`draftId`/`draftTitle`、保存按钮、`?load=<id>&source=my`）
- Modify: `src/utils/patternFetch.ts`（代理回退带 Bearer token）
- Modify: `messages/zh.json` / `messages/en.json`

- [ ] 创建页记录 `draftId`，首次保存新建、再次保存携带 `_id` 更新
- [ ] `PublishForm` 保存草稿复用同一保存函数
- [ ] `/create?load=<id>&source=my` 通过 `useMyDiagram` 载入草稿并回填标题

### Task 5: 我的图案草稿详情页

**Files:**
- Modify: `src/components/gallery/GalleryCard.tsx`（可选 `href`）
- Modify: `src/app/[locale]/my-patterns/page.tsx`（我的 tab 链接 `/my-patterns/<id>`）
- Create: `src/app/[locale]/my-patterns/[id]/page.tsx`
- Modify: `messages/zh.json` / `messages/en.json`

- [ ] 草稿详情：加载 ZIP、展示画布与图例、下载 PNG、载入编辑器、删除、返回

### Task 6: 校验

- [ ] `pnpm exec tsc --noEmit`
- [ ] `pnpm lint`
- [ ] `pnpm build`
