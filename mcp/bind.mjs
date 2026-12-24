// Operator-only account binding. Only the QR image touches local disk.
// The upstream credential travels over SSH on stdin, never in argv or stdout.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const host = process.env.PINDOU_SSH_TARGET;
if (!host || !/^[a-zA-Z0-9][a-zA-Z0-9._@-]*$/.test(host)) throw Error("Set PINDOU_SSH_TARGET to the deployment SSH host");
const ssh = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=8", host];
execFileSync("ssh", [...ssh, "systemctl is-active --quiet pindou-mcp && test -d /var/lib/pindou-mcp"]);

const base = "https://fittingprogress.top/pindou/auth";
async function api(path, init = {}) {
  const res = await fetch(base + path, { ...init, redirect: "error", signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw Error("Pindou login HTTP " + res.status);
  const data = await res.json();
  if (!data.success) throw Error("Pindou login unavailable");
  return data;
}
const { ticket, qrcode, expiresIn } = await api("/wechat/qr/create", { method: "POST" });
if (!ticket || !qrcode?.startsWith("data:image/jpeg;base64,")) throw Error("Invalid login QR");
const folder = mkdtempSync(join(tmpdir(), "pindou-mcp-"));
const file = join(folder, "拼豆 MCP 微信登录.jpg");
try {
  writeFileSync(file, Buffer.from(qrcode.split(",")[1], "base64"), { mode: 0o600 });
  execFileSync(process.platform === "darwin" ? "open" : "xdg-open", [file]);
  console.log("请用图纸所属账号的微信扫码，在小程序中确认登录。确认后会绑定到当前 MCP 服务。");
  const expiry = Date.now() + Math.min(300, expiresIn) * 1000;
  for (;;) {
    await delay(2500);
    const state = await api("/wechat/qr/status?ticket=" + encodeURIComponent(ticket));
    if (state.status === "confirmed" && state.token) {
      const me = await api("/me", { headers: { authorization: "Bearer " + state.token } });
      if (!me.uid || me.uid !== state.uid) throw Error("Account check failed");
      const result = spawnSync("ssh", [...ssh, `set -eu
        umask 077
        cd /var/lib/pindou-mcp
        file=$(mktemp .bind.XXXXXX)
        trap 'rm -f "$file"' EXIT
        cat > "$file"
        test -s "$file"
        chown pindou-mcp:pindou-mcp "$file"
        mv "$file" login`], { input: state.token, timeout: 15000 });
      if (result.status !== 0) throw Error("Could not install Pindou login");
      console.log("账号已绑定。");
      break;
    }
    if (state.status === "expired" || Date.now() > expiry) throw Error("QR expired. Run the binding command again.");
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
