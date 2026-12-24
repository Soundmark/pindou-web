import { timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { PatternCloud } from "./cloud";
import { createServer } from "./server";

export async function handleMcp(request: Request, token: string, onRenew?: (newToken: string) => void) {
  // Private machine-to-machine endpoint. No browser sessions or cross-origin calls.
  if (request.headers.has("origin")) return new Response(null, { status: 403 });
  const key = process.env.PINDOU_MCP_KEY;
  if (!key || key.length < 32 || token === key) return new Response(null, { status: 503 });
  const auth = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from("Bearer " + key);
  if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
    return new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="pindou"' } });
  }

  const base = (process.env.PINDOU_API_BASE_URL || "https://fittingprogress.top/pindou").replace(/\/+$/, "");
  const oss = (process.env.PINDOU_OSS_ORIGIN || "https://pindou-house.oss-cn-hangzhou.aliyuncs.com").replace(/\/+$/, "");
  if (!base.startsWith("https://") || !oss.startsWith("https://")) return new Response(null, { status: 503 });

  const server = createServer(new PatternCloud(base, token, oss, onRenew));
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: 512 * 1024,
  });
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } finally {
    await server.close();
  }
}
