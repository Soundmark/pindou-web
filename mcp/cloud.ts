import { createHash } from "node:crypto";
import { buildOssForm, type UploadPolicy } from "../src/lib/oss-upload";
import type { ServerDiagram, ServerGetResult, ServerListResult } from "../src/types/api";
import { buildPatternZip, countGridColors, pixelsToCells } from "../src/utils/patternZip";
import { encodeGrid, MAX_BYTES, readGrid } from "./grid";
import { renderPng } from "./pattern";

export function fingerprint(...data: unknown[]) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

function summary(item: ServerDiagram) {
  const { _id: id, title, width, height, cellCount, colorCount, colorSystem, updatedAt, createdAt } = item;
  return { id, title, width, height, cellCount, colorCount, colorSystem, updatedAt, createdAt };
}

async function download(res: Response) {
  if (!res.body) throw Error("Empty file");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    length += value.length;
    if (length > MAX_BYTES) {
      await reader.cancel();
      throw Error("File too large");
    }
    chunks.push(value);
  }
}

// Each instance is scoped to one authenticated MCP request. Never accept a URL,
// user ID, storage key or API token from tool arguments.
export class PatternCloud {
  constructor(
    private base: string, private token: string, private ossOrigin: string,
    private onRenew?: (newToken: string) => void,
  ) {}

  private async request(path: string, body?: object) {
    if (!this.token) throw Error("Pindou account not linked. Ask the owner to sign in.");
    const res = await fetch(this.base + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + this.token, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000),
    }).catch(() => { throw Error("Pindou API unavailable"); });
    if (res.status === 401) throw Error("Pindou login expired. Renew the server credential.");
    if (!res.ok) throw Error("Pindou request failed (" + res.status + ")");
    const refreshed = res.headers.get("x-refreshed-token");
    if (refreshed && this.onRenew) {
      this.onRenew(refreshed);
      this.token = refreshed;
    }
    return res;
  }

  private async json<T>(path: string, body?: object): Promise<T> {
    const res = await this.request(path, body);
    const data = await res.json().catch(() => null);
    if (data?.success !== true) throw Error("Pindou rejected this request. Check access and pattern ID.");
    return data;
  }

  private async owner() {
    const { uid } = await this.json<{ uid: string }>("/auth/me");
    if (!uid || typeof uid !== "string") throw Error("Invalid account");
    return uid;
  }

  async list(page: number, pageSize: number) {
    const uid = await this.owner();
    const { list, total, hasMore } = await this.json<ServerListResult>("/api/diagram", {
      action: "listMy", page, pageSize,
    });
    if (list.some(item => item.userId !== uid)) throw Error("Owner mismatch");
    return { list: list.map(summary), total, hasMore };
  }

  private async getArchive(item: ServerDiagram) {
    if (item.fileID.startsWith("diagrams/")) {
      return this.request("/api/diagram/file?key=" + encodeURIComponent(item.fileID));
    }
    // Mini-program drafts use my_diagrams/, which the web download proxy
    // rejects. Use only the short-lived URL issued by getMy for this exact key.
    let url: URL;
    try {
      url = new URL(item.fileURL);
      if (!item.fileID.startsWith("my_diagrams/") || !item.fileID.endsWith(".zip") ||
          url.origin !== this.ossOrigin || url.username || url.password ||
          decodeURIComponent(url.pathname) !== "/" + item.fileID || !url.searchParams.get("Signature")) {
        throw Error();
      }
    } catch {
      throw Error("Invalid draft download location");
    }
    const res = await fetch(url, {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000),
    }).catch(() => null);
    if (!res?.ok) throw Error("Draft download failed");
    return res;
  }

  async read(id: string) {
    const uid = await this.owner();
    const { item } = await this.json<ServerGetResult>("/api/diagram", { action: "getMy", _id: id });
    if (item?.userId !== uid || item._id !== id || !item.fileID) throw Error("Owner or pattern mismatch");
    const res = await this.getArchive(item);
    const grid = await download(res).then(readGrid).catch(() => {
      throw Error("Invalid or unsupported pattern. Expected a MARD ZIP up to 256 × 256 and 16 MiB.");
    });
    const revision = fingerprint(uid, id, item.fileID, item.updatedAt, encodeGrid(grid));
    return { meta: summary(item), grid, revision, originalKeys: [item.fileID, item.thumbnailFileID] };
  }

  private async upload(blob: Blob, ext: "zip" | "png", originalKeys: string[]) {
    const policy = await this.json<UploadPolicy>("/storage/policy", { prefix: "diagrams", ext });
    if (policy.host.replace(/\/$/, "") !== this.ossOrigin ||
        !/^diagrams\/[\w-]+\.(zip|png)$/.test(policy.key) || !policy.key.endsWith("." + ext) ||
        originalKeys.includes(policy.key)) throw Error("Invalid storage destination");
    const res = await fetch(this.ossOrigin, {
      method: "POST", body: buildOssForm(policy, blob),
      redirect: "error", signal: AbortSignal.timeout(30000),
    }).catch(() => null);
    if (!res?.ok) throw Error("Draft upload failed");
    return policy.key;
  }

  async saveCopy(source: Awaited<ReturnType<PatternCloud["read"]>>, grid: number[][], title?: string) {
    const width = grid[0].length, height = grid.length;
    const cells = pixelsToCells(grid);
    if (!cells.length) throw Error("Cannot save an empty draft");
    const zip = await buildPatternZip(cells, width, height);
    const thumbnail = new Blob([Uint8Array.from(await renderPng(grid))], { type: "image/png" });
    const fileID = await this.upload(zip, "zip", source.originalKeys);
    const thumbnailFileID = await this.upload(thumbnail, "png", source.originalKeys);
    const name = title || (source.meta.title || "未命名").slice(0, 42) + " · AI 精修";
    // saveMy updates in place when _id is present. Only construct a creation payload.
    const result = await this.json<{ id: string }>("/api/diagram", {
      action: "saveMy", title: name, fileID, thumbnailFileID, width, height,
      cellCount: cells.length, colorCount: countGridColors(grid), colorSystem: "MARD",
    }).catch(() => null);
    if (!result?.id || result.id === source.meta.id) {
      throw Error("Draft creation unconfirmed. Check list_my_patterns before retrying.");
    }
    return { id: result.id, title: name, sourceId: source.meta.id, path: "/zh/my-patterns/" + encodeURIComponent(result.id) };
  }
}
