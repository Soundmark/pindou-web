import { handleMcp } from "../../../../mcp/http";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const token = process.env.PINDOU_API_TOKEN;
  if (!token) return new Response(null, { status: 503 });
  return handleMcp(request, token);
}
