import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const server = fileURLToPath(new URL("./server.mjs", import.meta.url));
const liveExtension = path.join(os.homedir(), ".omo", "agent", "extensions", "cortex-memory.js");

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-local-mcp-test-"));
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close();
    assert.ok(path.dirname(home) === os.tmpdir() && path.basename(home).startsWith("cortex-local-mcp-test-"));
    fs.rmSync(home, { recursive: true });
  });
  const workspace = path.join(home, "fixtureproject");
  const runtime = path.join(home, ".omo", "memory", "agents", "fixtureproject-00112233", "runtime");
  const ext = path.join(home, ".omo", "agent", "extensions", "cortex-memory.js");
  fs.mkdirSync(workspace);
  fs.mkdirSync(runtime, { recursive: true });
  fs.mkdirSync(path.dirname(ext), { recursive: true });
  fs.copyFileSync(liveExtension, ext);
  async function connect() {
    const c = new Client({ name: "cortex-integration-test", version: "1" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [server],
      env: { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home,
        CORTEX_DISABLE_FEDERATION: "1" }, stderr: "pipe" });
    clients.push(c);
    await c.connect(transport);
    return c;
  }
  const c = await connect();
  async function call(name, args = {}, client = c) {
    const result = await client.callTool({ name, arguments: { workspace, ...args } });
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  return { c, call, connect, workspace, runtime, home };
}

test("native indexing, novelty checks, recall and reconsolidation over MCP", async t => {
  const { c, call, runtime } = await fixture(t);
  assert.equal((await c.listTools()).tools.length, 6);
  assert.deepEqual(await call("cortex_init"), await call("cortex_self_check"));
  const content = "Fixture texture hashing stalls the synthetic renderer.";
  const other = "SQLite transactions coordinate concurrent ingestion.";
  const first = await call("cortex_ingest", { content });
  assert.equal(first.status, "ingested");
  assert.equal((await call("cortex_ingest", { content })).status, "refused_duplicate");
  await call("cortex_ingest", { content: other });
  const { memories } = await call("cortex_recall", { query: content });
  assert.equal(memories[0].content, content);
  const target = { id: first.id, fingerprint: memories[0].fingerprint };
  const file = path.join(runtime, "cortex-nodes.json");
  const before = fs.readFileSync(file, "utf8");
  assert.equal((await call("cortex_reconsolidate", { ...target, content: other })).status, "refused_duplicate");
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(fs.existsSync(path.join(runtime, "cortex-artifacts.json")), false);
  const changed = await call("cortex_reconsolidate", { ...target, content: "Fixture texture hashing completes asynchronously." });
  assert.equal(changed.status, "reconsolidated");
  assert.equal(changed.wasLabile, true);
  assert.ok((await call("cortex_search", { query: "texture" })).memories.every(m => m.id !== target.id));
  await assert.rejects(call("cortex_reconsolidate", { ...target, content: "Stale replacement" }), /changed or is missing/);
});

test("multiple MCP processes preserve both writes and their IDs", async t => {
  const { call, connect, runtime } = await fixture(t);
  const second = await connect();
  const results = await Promise.all([
    call("cortex_ingest", { content: "Packets arrived at the discrete controller" }),
    call("cortex_ingest", { content: "Rabbits munch carrots daily" }, second),
  ]);
  assert.ok(results.every(result => result.status === "ingested"));
  assert.equal(new Set(results.map(result => result.id)).size, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(runtime, "cortex-nodes.json"))).length, 2);
});

test("unknown workspace and malformed store fail without changing data", async t => {
  const { call, runtime, home } = await fixture(t);
  const unknown = path.join(home, "otherrepo");
  fs.mkdirSync(unknown);
  await assert.rejects(call("cortex_init", { workspace: unknown }), /namespace/);
  await assert.rejects(call("cortex_search", { workspace: ".", query: "test" }), /absolute/);
  const file = path.join(runtime, "cortex-nodes.json");
  fs.writeFileSync(file, "PRIVATE-CORRUPTED-CONTENT");
  await assert.rejects(call("cortex_ingest", { content: "foo" }), e => /Invalid JSON/.test(e.message) && !/PRIVATE/.test(e.message));
  assert.equal(fs.readFileSync(file, "utf8"), "PRIVATE-CORRUPTED-CONTENT");
});

test("interrupted publication finishes from its recorded version", async t => {
  const { call, runtime } = await fixture(t);
  const next = JSON.stringify([{ id: 10001, source: "local-mcp", content: "Durable result" }]);
  const name = "cortex-nodes.json";
  const journal = path.join(runtime, ".cortex-local-pending.json");
  fs.writeFileSync(journal, JSON.stringify({ [name]: { previous: null, next } }));
  assert.equal((await call("cortex_init")).indexedNodes, 1);
  assert.equal(fs.readFileSync(path.join(runtime, name), "utf8"), next);
  assert.equal(fs.existsSync(journal), false);
  const other = "[]";
  fs.writeFileSync(journal, JSON.stringify({ [name]: { previous: createHash("sha256").update(other).digest("hex"), next: other } }));
  await assert.rejects(call("cortex_init"), /Concurrent OmO edit/);
  assert.equal(fs.readFileSync(path.join(runtime, name), "utf8"), next);
});
