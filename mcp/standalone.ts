import { serve } from "@hono/node-server";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handleMcp } from "./http";

// Only the SSH operator can provision the Pindou account. Discovery and color
// lookup work with the bot key alone, without granting access to any user data.
const directory = process.env.STATE_DIRECTORY;
if (!directory || !process.env.PINDOU_MCP_KEY || process.env.PINDOU_MCP_KEY.length < 32) {
  throw Error("Set STATE_DIRECTORY and PINDOU_MCP_KEY");
}
const loginFile = join(directory, "login");
const readLogin = () => existsSync(loginFile) ? readFileSync(loginFile, "utf8").trim() : "";

serve({
  hostname: "127.0.0.1", port: 3116,
  overrideGlobalObjects: false,
  async fetch(request) {
    if (new URL(request.url).pathname !== "/pindou/mcp") return new Response(null, { status: 404 });
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    let token = readLogin();
    return handleMcp(request, token, refreshed => {
      // A new manual login or another request's renewal wins over a stale response.
      if (token !== readLogin()) return;
      writeFileSync(loginFile + ".next", refreshed, { mode: 0o600 });
      renameSync(loginFile + ".next", loginFile);
      token = refreshed;
    });
  },
});
