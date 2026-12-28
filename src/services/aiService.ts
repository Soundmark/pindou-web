/**
 * AI 生图（图生图）客户端：上传源图 → 提交 → 轮询结果。
 *
 * 后端 `POST /api/ai` 的 submit/poll/fail 契约与小程序端一致：
 *   1. 源图先经 OSS 直传（`ai-style/source`）拿到 key；
 *   2. submit 扣 1 次配额，返回 recordId + 服务端最终提示词网格尺寸；
 *   3. 每 8 秒 poll 一次（最多 45 次，最长 360 秒）；完成返回结果图短时效签名 URL；
 *   4. 轮询超时上报 fail（服务端幂等退次）。
 * 提示词、apiKey 与模型路由都在服务端，前端只传风格/尺寸/网格/描述/模型选择。
 * 注意：BO 模型 submit 本身可能耗时 40–90 秒，apiFetch 未设客户端超时，不要加短超时。
 */
import { ApiError, apiFetch } from "@/lib/api-client";
import { uploadToOss } from "@/lib/oss-upload";
import {
  AI_MAX_POLL_ATTEMPTS,
  AI_POLL_INTERVAL_MS,
  AI_SOURCE_PREFIX,
  type AiLoadStage,
  type AiModel,
  type AiPatternSize,
  type AiStyleType,
  type AiStyleOption,
} from "@/utils/aiConfig";

export type { AiLoadStage, AiModel, AiPatternSize, AiStyleType } from "@/utils/aiConfig";

/** 保留服务端顺序，空列表或无效响应交给面板回退到基础风格。 */
export async function fetchAiStyles(signal: AbortSignal): Promise<AiStyleOption[]> {
  const { items } = await apiFetch<{ items?: AiStyleOption[] }>("/api/ai", {
    method: "POST",
    body: { action: "styles" },
    signal,
  });
  if (
    !Array.isArray(items) || !items.length ||
    !items.every((item) =>
      typeof item?.value === "string" && item.value.trim() &&
      typeof item.label === "string" && item.label.trim() &&
      typeof item.description === "string"
    )
  ) {
    throw new Error("ai_styles_unavailable");
  }
  return items;
}

export interface AiStylizeInput {
  /** 裁剪后的源图（PNG Blob / File） */
  source: Blob;
  styleType: AiStyleType;
  size: AiPatternSize;
  gridWidth: number;
  gridHeight: number;
  customPrompt?: string;
  /** 可选：APIMart / BO 模型 ID；不传时服务端使用默认模型 */
  model?: AiModel;
}

export interface AiStylizeResult {
  resultFileID: string;
  resultURL: string;
  promptWidth?: number;
  promptHeight?: number;
  outputWidth?: number;
  outputHeight?: number;
  outputFormat?: string;
  remaining?: number;
}


interface SubmitResponse {
  success: true;
  recordId: string;
  remaining?: number;
  promptWidth?: number;
  promptHeight?: number;
  experimentVersion?: string;
}

interface PollResponse {
  success: true;
  status: "completed" | "processing" | "failed";
  resultFileID?: string;
  resultURL?: string;
  promptWidth?: number;
  promptHeight?: number;
  outputWidth?: number;
  outputHeight?: number;
  outputFormat?: string;
  error?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 把服务端业务错误码映射成稳定错误码，供 UI 查字典 */
export function aiErrorCode(e: unknown): string {
  if (e instanceof ApiError) return e.code;
  if (e instanceof Error) return e.message;
  return "ai_failed";
}

/**
 * 提交并轮询一次 AI 生图。调用方需已登录且有剩余次数。
 */
export async function aiStylize(
  input: AiStylizeInput,
  opts?: { onStatus?: (stage: AiLoadStage) => void }
): Promise<AiStylizeResult> {
  const { onStatus } = opts ?? {};

  onStatus?.("uploading");
  const uploaded = await uploadToOss(input.source, AI_SOURCE_PREFIX);

  onStatus?.("generating");
  const submit = await apiFetch<SubmitResponse>("/api/ai", {
    method: "POST",
    body: {
      action: "submit",
      imageFileID: uploaded.key,
      styleType: input.styleType,
      size: input.size,
      gridWidth: input.gridWidth,
      gridHeight: input.gridHeight,
      // 未选择模型时省略，服务端行为与接入 BO 前完全一致。
      ...(input.model?.trim() ? { model: input.model.trim() } : {}),
      // 提示词和参考图均由服务端选择。
      customPrompt: input.customPrompt?.trim() || "",
    },
  });

  onStatus?.("polling");
  try {
    const polled = await pollUntilCompleted(submit.recordId, onStatus);
    return {
      resultFileID: polled.resultFileID,
      resultURL: polled.resultURL,
      promptWidth: submit.promptWidth ?? polled.promptWidth,
      promptHeight: submit.promptHeight ?? polled.promptHeight,
      outputWidth: polled.outputWidth,
      outputHeight: polled.outputHeight,
      outputFormat: polled.outputFormat,
      remaining: submit.remaining,
    };
  } catch (e) {
    // 超时/失败：best-effort 通知服务端标记失败并退次
    try {
      await apiFetch("/api/ai", { method: "POST", body: { action: "fail", recordId: submit.recordId } });
    } catch {
      // 忽略通知失败（服务端遗留任务清算会兜底）
    }
    throw e;
  }
}

async function pollUntilCompleted(
  recordId: string,
  onStatus?: (stage: AiLoadStage) => void
): Promise<{
  resultFileID: string;
  resultURL: string;
  promptWidth?: number;
  promptHeight?: number;
  outputWidth?: number;
  outputHeight?: number;
  outputFormat?: string;
}> {
  for (let i = 0; i < AI_MAX_POLL_ATTEMPTS; i++) {
    await sleep(AI_POLL_INTERVAL_MS);
    onStatus?.("polling");
    const poll = await apiFetch<PollResponse>("/api/ai", {
      method: "POST",
      body: { action: "poll", recordId },
    });
    if (poll.status === "completed" && poll.resultFileID && poll.resultURL) {
      return {
        resultFileID: poll.resultFileID,
        resultURL: poll.resultURL,
        promptWidth: poll.promptWidth,
        promptHeight: poll.promptHeight,
        outputWidth: poll.outputWidth,
        outputHeight: poll.outputHeight,
        outputFormat: poll.outputFormat,
      };
    }
    if (poll.status === "failed") {
      throw new Error(poll.error || "ai_failed");
    }
  }
  throw new Error("ai_timeout");
}
