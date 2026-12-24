import { PatternCloud } from "./cloud";
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { POST } from "../src/app/api/mcp/route";
import { buildPatternZip, pixelsToCells } from "../src/utils/patternZip";
import { colorIndex, encodeGrid, readGrid } from "./grid";

const endpoint = new URL("https://mcp.example.test/api/mcp");
const key = "test-".repeat(10);
const token = "private-login";
const api = "https://api.example.test";
const oss = "https://oss.example.test";
const headers = { authorization: "Bearer " + key };

test("MCP is disabled without credentials, rejects browsers and never accepts the upstream login", async () => {
  const post = (headers: HeadersInit) => POST(new Request(endpoint, { method: "POST", headers }));
  delete process.env.PINDOU_MCP_KEY;
  assert.equal((await post(headers)).status, 503);
  process.env.PINDOU_MCP_KEY = key;
  process.env.PINDOU_API_TOKEN = token;
  assert.equal((await post({ authorization: "Bearer " + token })).status, 401);
  assert.equal((await post({ ...headers, origin: "https://other.example.test" })).status, 403);
});

test("Streamable HTTP round trip checks ownership, preview, revision and new-only saves", async t => {
  Object.assign(process.env, {
    PINDOU_MCP_KEY: key, PINDOU_API_TOKEN: token, PINDOU_API_BASE_URL: api, PINDOU_OSS_ORIGIN: oss,
  });
  const grid = [["A01", "H07"], [".", "A02"]].map(row => row.map(colorIndex));
  const original = await buildPatternZip(pixelsToCells(grid), 2, 2);
  const item = {
    _id: "source", userId: "owner", title: "小猫", width: 2, height: 2, updatedAt: 1,
    fileID: "diagrams/private.zip", thumbnailFileID: "diagrams/private.png", fileURL: "private-link",
  };
  const uploads = new Map<string, Blob>();
  const saves: Record<string, unknown>[] = [];
  let uploadHost = oss;
  let expired = false;
  let useOriginal = false;
  let downloads = 0;
  const mockFetch: typeof fetch = async (url, init) => {
    const target = new URL(String(url));
    const auth = new Headers(init?.headers).get("authorization");
    assert.equal(init?.redirect, "error");
    if (target.origin === oss) {
      assert.equal(auth, null);
      const form = init?.body as FormData;
      assert.equal([...form.keys()].at(-1), "file");
      assert.equal(form.get("x-oss-security-token"), "sts");
      uploads.set(String(form.get("key")), form.get("file") as Blob);
      return new Response(null, { status: 200 });
    }
    assert.equal(target.origin, api);
    assert.equal(auth, "Bearer " + token);
    if (expired) return new Response(null, { status: 401 });
    const reply = (data: object) => new Response(JSON.stringify({ success: true, ...data }));
    if (target.pathname === "/auth/me") return reply({ uid: "owner" });
    if (target.pathname === "/api/diagram/file") {
      downloads++;
      assert.equal(target.searchParams.get("key"), item.fileID);
      return new Response(original);
    }
    const body = JSON.parse(String(init?.body));
    if (target.pathname === "/storage/policy") {
      assert.equal(body.prefix, "diagrams");
      return reply({ key: useOriginal ? item.fileID : "diagrams/new." + body.ext, host: uploadHost,
        policy: "policy", signature: "sig", securityToken: "sts", accessKeyId: "access" });
    }
    assert.equal(target.pathname, "/api/diagram");
    if (body.action === "listMy") return reply({ list: [item], total: 1, hasMore: false });
    if (body.action === "getMy") {
      assert.equal(body._id, item._id);
      return reply({ item });
    }
    assert.equal(body.action, "saveMy");
    saves.push(body);
    return reply({ id: "copy" });
  };
  t.mock.method(globalThis, "fetch", mockFetch);
  const client = new Client({ name: "pindou-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers },
    fetch: async (url, init) => init?.method === "POST"
      ? POST(new Request(url, init)) : new Response(null, { status: 405 }),
  }));
  t.after(() => client.close());
  const call = async (name: string, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text: string }[];
    if (result.isError) throw Error(content[0].text);
    assert.doesNotMatch(content[0].text, /private-link|private-login|diagrams\/|userId/);
    return { data: JSON.parse(content[0].text), images: content.filter(c => c.type === "image").length };
  };
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.filter(tool => !tool.annotations?.readOnlyHint).map(tool => tool.name), ["save_draft_copy"]);
  const id = item._id;
  assert.equal((await call("list_my_patterns")).data.list[0].id, id);
  expired = true;
  await assert.rejects(call("list_my_patterns"), /expired/);
  expired = false;
  item.userId = "another";
  await assert.rejects(call("inspect_pattern", { id }), /mismatch/);
  assert.equal(downloads, 0);
  item.userId = "owner";
  const inspected = await call("inspect_pattern", { id });
  assert.deepEqual(inspected.data.rows, ["A01 H07", ". A02"]);
  assert.equal(inspected.images, 1);
  const edit = { id, revision: inspected.data.revision, paint: [{ x: 0, y: 1, color: "A01" }] };
  const beforeAfter = await call("preview_edits", edit);
  assert.equal(beforeAfter.images, 2);
  assert.equal(beforeAfter.data.changes.count, 1);
  const save = { ...edit, previewId: beforeAfter.data.previewId };
  await assert.rejects(call("save_draft_copy", { ...save, paint: [{ x: 1, y: 1, color: "." }] }), /differ/);
  item.updatedAt++;
  await assert.rejects(call("save_draft_copy", save), /changed/);
  item.updatedAt--;
  uploadHost = "https://other.example.test";
  await assert.rejects(call("save_draft_copy", save), /destination/);
  uploadHost = oss;
  useOriginal = true;
  await assert.rejects(call("save_draft_copy", save), /destination/);
  useOriginal = false;
  assert.equal(uploads.size, 0);
  assert.equal(saves.length, 0);
  const result = await call("save_draft_copy", { ...save, _id: id });
  assert.equal(result.data.draft.id, "copy");
  assert.deepEqual(saves, [{
    action: "saveMy", title: "小猫 · AI 精修", fileID: "diagrams/new.zip", thumbnailFileID: "diagrams/new.png",
    width: 2, height: 2, cellCount: 4, colorCount: 3, colorSystem: "MARD",
  }]);
  assert.equal(uploads.get("diagrams/new.png")?.type, "image/png");
  const zip = await uploads.get("diagrams/new.zip")!.arrayBuffer();
  assert.deepEqual(encodeGrid(await readGrid(new Uint8Array(zip))), [["A01", "H07"], ["A01", "A02"]]);
});

test("standalone access requires an account and uses the backend renewal only on the server", async t => {
  let requests = 0;
  const renewed: string[] = [];
  const mockFetch: typeof fetch = async (_, init) => {
    requests++;
    if (requests === 1) return new Response(JSON.stringify({ success: true, uid: "user" }), {
      headers: { "X-Refreshed-Token": "renewed" },
    });
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer renewed");
    return new Response(JSON.stringify({ success: true, list: [], total: 0, hasMore: false }));
  };
  t.mock.method(globalThis, "fetch", mockFetch);
  await assert.rejects(new PatternCloud(api, "", oss).list(1, 1), /not linked/);
  assert.equal(requests, 0);
  const cloud = new PatternCloud(api, token, oss, next => renewed.push(next));
  assert.deepEqual(await cloud.list(1, 1), { list: [], total: 0, hasMore: false });
  assert.deepEqual(renewed, ["renewed"]);
});

test("mini-program ZIP uses only the owner's signed OSS URL and never sends the login to OSS", async t => {
  const item = { _id: "item", userId: "user", fileID: "my_diagrams/one.zip", fileURL: "" };
  const zip = await buildPatternZip(pixelsToCells([[colorIndex("H07")]]), 1, 1);
  let downloads = 0;
  const mockFetch: typeof fetch = async (url, init) => {
    if (String(url) === api + "/auth/me") return new Response(JSON.stringify({ success: true, uid: "user" }));
    if (String(url) === api + "/api/diagram") return new Response(JSON.stringify({ success: true, item }));
    downloads++;
    assert.equal(new Headers(init?.headers).get("authorization"), null);
    assert.equal(init?.redirect, "error");
    return new Response(zip);
  };
  t.mock.method(globalThis, "fetch", mockFetch);
  const cloud = new PatternCloud(api, token, oss);
  for (const url of ["https://other.example.test/my_diagrams/one.zip?Signature=s", oss + "/my_diagrams/two.zip?Signature=s", oss + "/my_diagrams/one.zip"]) {
    item.fileURL = url;
    await assert.rejects(cloud.read(item._id), /location/);
  }
  assert.equal(downloads, 0);
  item.fileURL = oss + "/my_diagrams/one.zip?Signature=s";
  const result = await cloud.read(item._id);
  assert.equal(downloads, 1);
  assert.deepEqual(encodeGrid(result.grid), [["H07"]]);
});
