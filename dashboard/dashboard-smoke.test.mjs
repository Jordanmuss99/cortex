import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SERVER_PATH = path.join(__dirname, "server.mjs");
const HTML_PATH = path.join(__dirname, "cortex-graph.html");
const FORCE_GRAPH_JS_PATH = path.join(__dirname, "3d-force-graph.min.js");
const GATEWAY_DIR = path.join(os.homedir(), ".omo", "agent", "gateway");

async function bindEphemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function getFreeLoopbackPort() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = await bindEphemeralPort();
    if (port > 0 && port !== 3100) return port;
  }
  throw new Error("Failed to allocate an ephemeral loopback port other than 3100");
}

function removePidFileIfExists(port) {
  const pidFile = path.join(GATEWAY_DIR, `cortex-dashboard.${port}.pid.json`);
  try {
    if (fs.existsSync(pidFile)) fs.unlinkSync(pidFile);
  } catch {
    // Best-effort cleanup for ephemeral test port PID file only.
  }
}

async function startMockHttpServer(t, handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolve);
  });
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  t.after(
    () =>
      new Promise((resolve) => {
        srv.close(() => resolve());
      }),
  );
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    server: srv,
  };
}

async function startDashboardServer(t, envOverrides = {}) {
  const port = await getFreeLoopbackPort();
  assert.notEqual(port, 3100, "Test must never bind the live :3100 port");

  const childEnv = {
    ...process.env,
    ...envOverrides,
    CORTEX_DASHBOARD_PORT: String(port),
    CORTEX_DASHBOARD_HOST: "127.0.0.1",
  };
  for (const [key, val] of Object.entries(envOverrides)) {
    if (val === undefined) delete childEnv[key];
  }

  const logs = [];
  const child = spawn(process.execPath, [SERVER_PATH, "--port", String(port), "--host", "127.0.0.1"], {
    cwd: path.resolve(__dirname, ".."),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: childEnv,
  });

  child.stdout?.on("data", (chunk) => logs.push(chunk.toString("utf8")));
  child.stderr?.on("data", (chunk) => logs.push(chunk.toString("utf8")));

  let exited = false;
  let exitInfo = null;
  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      exited = true;
      exitInfo = { code, signal };
      resolve(exitInfo);
    });
  });

  t.after(async () => {
    if (!exited) {
      child.kill("SIGTERM");
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 3000))]);
      if (!exited) {
        child.kill("SIGKILL");
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 1500))]);
      }
    }
    removePidFileIfExists(port);
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(
        `Dashboard server exited early (${JSON.stringify(exitInfo)}):\n${logs.join("")}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/api/v1/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.status === 200) {
        return { port, baseUrl, child, logs };
      }
    } catch {
      // Server still starting.
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  throw new Error(`Timed out waiting for dashboard server at ${baseUrl}:\n${logs.join("")}`);
}

async function getJson(url, timeoutMs = 15000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (err) {
    assert.fail(`Expected JSON from ${url} (HTTP ${res.status}), got: ${text.slice(0, 300)} (${err.message})`);
  }
  return { res, json };
}

test("dashboard/server.mjs passes node --check and cortex-graph.html script & Overseer Bridge DOM parse cleanly", () => {
  execFileSync(process.execPath, ["--check", SERVER_PATH], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  const html = fs.readFileSync(HTML_PATH, "utf8");
  assert.ok(fs.existsSync(FORCE_GRAPH_JS_PATH), "dashboard/3d-force-graph.min.js should exist");
  assert.match(html, /<script\s+src="\/3d-force-graph\.min\.js"><\/script>/i);

  const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc\b)[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(inlineScripts.length >= 1, "Expected at least one inline <script> block in cortex-graph.html");

  for (let i = 0; i < inlineScripts.length; i++) {
    const code = inlineScripts[i][1];
    assert.ok(code.trim().length > 0, `Inline script #${i} should not be empty`);
    new vm.Script(code, { filename: `cortex-graph.html#inline-script-${i}` });
  }

  // Assert Overseer Bridge Vitals card DOM elements/IDs and fetch wiring are present.
  assert.match(html, /id="tab-vitals"/);
  assert.match(html, /Overseer Bridge/);
  assert.match(html, /id="bridgeStatusBadge"/);
  assert.match(html, /id="refreshBridgeBtn"/);
  assert.match(html, /id="bridgeSummary"/);
  assert.match(html, /function\s+loadOverseerBridge\s*\(/);
  assert.match(html, /fetch\(\s*["']\/api\/v1\/overseer-bridge["']\s*\)/);
});

test("loopback dashboard server serves /, REST v1 contracts, and degrades gracefully when :7370/:7350 are unreachable", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-dashboard-smoke-offline-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const exchangeDir = path.join(tempRoot, "cortex-exchange");
  fs.mkdirSync(exchangeDir, { recursive: true });

  const deadCcPort = await getFreeLoopbackPort();
  const deadSvcPort = await getFreeLoopbackPort();

  const { baseUrl } = await startDashboardServer(t, {
    CORTEX_OVERSEER_CC_URL: `http://127.0.0.1:${deadCcPort}`,
    CORTEX_OVERSEER_URL: `http://127.0.0.1:${deadSvcPort}`,
    CORTEX_OVERSEER_EXCHANGE_DIR: exchangeDir,
    CORTEX_OVERSEER_REPO_DIR: path.join(tempRoot, "missing-overseer-repo"),
  });

  // Static HTML + bundled JS asset
  const rootRes = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(5000) });
  assert.equal(rootRes.status, 200);
  assert.match(rootRes.headers.get("content-type") || "", /text\/html/i);
  const html = await rootRes.text();
  assert.match(html, /id="bridgeSummary"/);

  const bundleRes = await fetch(`${baseUrl}/3d-force-graph.min.js`, { signal: AbortSignal.timeout(5000) });
  assert.equal(bundleRes.status, 200);
  assert.match(bundleRes.headers.get("content-type") || "", /javascript/i);
  await bundleRes.arrayBuffer();

  // /api/v1/health
  {
    const { res, json } = await getJson(`${baseUrl}/api/v1/health`);
    assert.equal(res.status, 200);
    assert.equal(json.status, "ok");
    assert.equal(typeof json.service, "string");
    assert.equal(typeof json.version, "string");
    assert.equal(typeof json.enginePath, "string");
    assert.equal(typeof json.engine, "object");
    assert.equal(json.engine.loaded, true);
    assert.equal(typeof json.agentsCount, "number");
    assert.equal(typeof json.totalActiveNeurons, "number");
    assert.equal(typeof json.apiBackend, "object");
    assert.equal(typeof json.pid, "number");
  }

  // /api/v1/agents
  {
    const { res, json } = await getJson(`${baseUrl}/api/v1/agents`);
    assert.equal(res.status, 200);
    assert.equal(json.defaultAgentId, "all");
    assert.equal(typeof json.totalActive, "number");
    assert.ok(Array.isArray(json.agents) && json.agents.length >= 1);
    assert.equal(json.agents[0].id, "all");
  }

  // /api/v1/graph
  {
    const { res, json } = await getJson(`${baseUrl}/api/v1/graph?limit=50`);
    assert.equal(res.status, 200);
    assert.equal(typeof json.agent, "object");
    assert.equal(json.agent.id, "all");
    assert.ok(Array.isArray(json.agent.includedAgents));
    assert.ok(Array.isArray(json.nodes));
    assert.ok(Array.isArray(json.synapses));
    assert.equal(typeof json.stats, "object");
    for (const key of [
      "totalActive",
      "returnedNodes",
      "renderCap",
      "totalSynapses",
      "provenanceBreakdown",
      "domainBreakdown",
      "health",
    ]) {
      assert.ok(key in json.stats, `graph.stats missing key '${key}'`);
    }
  }

  // /api/v1/vitals
  {
    const { res, json } = await getJson(`${baseUrl}/api/v1/vitals?limit=50`);
    assert.equal(res.status, 200);
    assert.equal(json.agentId, "all");
    assert.ok(["healthy", "degraded", "critical"].includes(json.health));
    assert.ok(Array.isArray(json.warnings));
    assert.ok(Array.isArray(json.okChecks));
    assert.ok(Array.isArray(json.livePeers));
    assert.equal(typeof json.harness, "object");
    assert.equal(typeof json.recallBudget, "object");
    assert.equal(json.recallBudget.windowHours, 24);
  }

  // /api/v1/cognition
  {
    const { res, json } = await getJson(`${baseUrl}/api/v1/cognition?limit=50`);
    assert.equal(res.status, 200);
    assert.equal(json.agentId, "all");
    assert.ok(Array.isArray(json.artifacts));
    assert.ok(Array.isArray(json.labileMemories));
    assert.equal(typeof json.selfDiagnostics, "object");
    assert.equal(typeof json.selfDiagnostics.health, "string");
    assert.equal(typeof json.selfDiagnostics.driftScore, "number");
  }

  // /api/v1/capabilities
  {
    const { res, json } = await getJson(`${baseUrl}/api/v1/capabilities`);
    assert.equal(res.status, 200);
    assert.equal(typeof json.engine, "object");
    assert.equal(json.engine.loaded, true);
    assert.equal(typeof json.fileEngine, "object");
    assert.equal(json.fileEngine.backend, "omo-file");
    assert.equal(typeof json.api, "object");
    assert.ok(Array.isArray(json.harness));
    assert.equal(typeof json.evidence, "object");
    assert.equal(typeof json.version, "string");
  }

  // /api/v1/harness
  {
    const { res, json } = await getJson(`${baseUrl}/api/v1/harness`);
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(json.tests) && json.tests.length > 0);
    assert.ok(Array.isArray(json.runs));
    assert.equal(typeof json.summary, "object");
    assert.equal(typeof json.evidence, "object");
    assert.ok(Array.isArray(json.mutatingTests));
    assert.equal(json.agentId, "all");
  }

  // /api/v1/overseer-bridge (graceful degradation when :7370/:7350 unreachable)
  {
    const { res, json } = await getJson(`${baseUrl}/api/v1/overseer-bridge`);
    assert.equal(res.status, 200);
    assert.equal(json.status, "overseer_unreachable");
    assert.equal(typeof json.checkedAt, "string");
    assert.equal(typeof json.exchange, "object");
    assert.equal(json.exchange.mode, "dry_run");
    assert.equal(json.exchange.exchangeDirExists, true);
    assert.equal(typeof json.exchange.inbound, "object");
    assert.equal(typeof json.exchange.outbound, "object");
    assert.equal(typeof json.overseer, "object");
    assert.equal(json.overseer.reachable, false);
    assert.equal(json.overseer.serviceReachable, false);
    assert.equal(json.overseer.bridge_status, null);
    assert.equal(json.overseer.module_count, 0);
    assert.deepEqual(json.overseer.modules, []);
    assert.equal(typeof json.overseer.ccError, "string");
    assert.equal(typeof json.overseer.serviceError, "string");
    assert.equal(typeof json.overseer.exchangeAlignment, "object");
    assert.equal(json.overseer.exchangeAlignment.aligned, null);
    assert.equal(json.overseer.exchangeAlignment.overseerServiceExchangeDir, null);
    assert.equal(json.overseer.exchangeAlignment.cortexExchangeDir, path.resolve(exchangeDir));
  }

  // Unknown route returns 404 JSON
  {
    const { res, json } = await getJson(`${baseUrl}/api/v1/does-not-exist`);
    assert.equal(res.status, 404);
    assert.equal(typeof json.error, "string");
  }
});

test("/api/v1/overseer-bridge integrates mocked :7370 Command Center and :7350 Overseer Service telemetry", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-dashboard-smoke-mocked-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const ovDataDir = path.join(tempRoot, "overseer-data");
  const ovRepoDir = path.join(tempRoot, "overseer-repo");
  const indexDir = path.join(ovDataDir, "memory", "qdrant");
  const exchangeDir = path.join(ovDataDir, "cortex-exchange");
  fs.mkdirSync(path.join(ovRepoDir, "config"), { recursive: true });
  fs.writeFileSync(
    path.join(ovRepoDir, "config", "memory.toml"),
    '[cortex_sync]\nenabled = true\nexchange_dir = "cortex-exchange"\n',
    "utf8",
  );
  fs.mkdirSync(indexDir, { recursive: true });
  fs.mkdirSync(exchangeDir, { recursive: true });
  fs.writeFileSync(
    path.join(exchangeDir, "overseer-export.jsonl"),
    `${JSON.stringify({
      project: "tooling",
      agent: "qa-agent",
      provenance: "overseer",
      source_type: "note",
      priority: 2,
      content: "Mocked Overseer exchange note for loopback contract test.",
    })}\n`,
    "utf8",
  );

  const mockCc = await startMockHttpServer(t, (req, res) => {
    if (req.url === "/api/overseer/memory") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          reachable: true,
          cortex_bridge: {
            bridge_status: "synced",
            module_count: 3,
            modules: [
              "memory_view/recall_reranker",
              "tool/cortex_bridge_triage",
              "ui_widget/cortex_bridge_card",
            ],
            strict_all: true,
            last_sync: "2026-12-02T15:00:00Z",
          },
          index: { points: 42 },
          embedder: "mock-embedder-768",
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const mockSvc = await startMockHttpServer(t, (req, res) => {
    if (req.url === "/api/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          version_id: "v-mock-bridge",
          memory: {
            index: { dir: indexDir, points: 42 },
            embedder: "mock-embedder-768",
            last_cortex_sync: {
              at: "2026-12-02T15:00:00Z",
              report: { exported: 1, read: 1, imported: 1, skipped_echo: 0 },
            },
          },
        }),
      );
      return;
    }
    if (req.url === "/api/memory/cortex-preview") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ preview: "mock cortex preview payload" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const { baseUrl } = await startDashboardServer(t, {
    CORTEX_OVERSEER_CC_URL: mockCc.baseUrl,
    CORTEX_OVERSEER_URL: mockSvc.baseUrl,
    CORTEX_OVERSEER_EXCHANGE_DIR: exchangeDir,
    CORTEX_OVERSEER_REPO_DIR: ovRepoDir,
  });

  const { res, json } = await getJson(`${baseUrl}/api/v1/overseer-bridge`);
  assert.equal(res.status, 200);
  assert.equal(json.status, "synced");
  assert.equal(json.exchange.mode, "dry_run");
  assert.equal(json.exchange.inbound.exists, true);
  assert.equal(json.exchange.inbound.eligible, 1);

  assert.equal(json.overseer.reachable, true);
  assert.equal(json.overseer.serviceReachable, true);
  assert.equal(json.overseer.serviceVersionId, "v-mock-bridge");
  assert.equal(json.overseer.bridge_status, "synced");
  assert.equal(json.overseer.module_count, 3);
  assert.deepEqual(json.overseer.modules, [
    "memory_view/recall_reranker",
    "tool/cortex_bridge_triage",
    "ui_widget/cortex_bridge_card",
  ]);
  assert.equal(json.overseer.strict_all, true);
  assert.equal(json.overseer.last_sync, "2026-12-02T15:00:00Z");
  assert.equal(json.overseer.preview_available, true);
  assert.equal(json.overseer.cortex_preview, "mock cortex preview payload");
  assert.equal(json.overseer.index_points, 42);
  assert.equal(json.overseer.embedder, "mock-embedder-768");
  assert.equal(json.overseer.exchangeAlignment.aligned, true);
  assert.equal(json.overseer.exchangeAlignment.note, null);
});

test("OVERSEER_EXCHANGE_DIR defaults to C:\\Users\\Public\\overseer-cortex-exchange and resolves absolute exchange_dir without dataDir fallback", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-dashboard-smoke-abs-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const expectedDefaultDir = "C:\\Users\\Public\\overseer-cortex-exchange";
  const ovRepoPublic = path.join(tempRoot, "overseer-repo-public");
  fs.mkdirSync(path.join(ovRepoPublic, "config"), { recursive: true });
  fs.writeFileSync(
    path.join(ovRepoPublic, "config", "memory.toml"),
    '[cortex_sync]\nenabled = true\nexchange_dir = "C:/Users/Public/overseer-cortex-exchange"\n',
    "utf8",
  );

  // 1. Default OVERSEER_EXCHANGE_DIR when CORTEX_OVERSEER_EXCHANGE_DIR is unset + offline :7350/:7370
  {
    const deadCcPort = await getFreeLoopbackPort();
    const deadSvcPort = await getFreeLoopbackPort();
    const { baseUrl } = await startDashboardServer(t, {
      CORTEX_OVERSEER_CC_URL: `http://127.0.0.1:${deadCcPort}`,
      CORTEX_OVERSEER_URL: `http://127.0.0.1:${deadSvcPort}`,
      CORTEX_OVERSEER_EXCHANGE_DIR: undefined,
      CORTEX_OVERSEER_REPO_DIR: ovRepoPublic,
    });

    const { res, json } = await getJson(`${baseUrl}/api/v1/overseer-bridge`);
    assert.equal(res.status, 200);
    assert.equal(json.status, "overseer_unreachable");
    assert.equal(json.exchange.exchangeDir, expectedDefaultDir);
    assert.equal(json.overseer.exchangeAlignment.cortexExchangeDir, expectedDefaultDir);
    assert.equal(json.overseer.exchangeAlignment.overseerServiceExchangeDir, expectedDefaultDir);
    assert.equal(json.overseer.exchangeAlignment.aligned, true);
    assert.equal(json.overseer.exchangeAlignment.note, null);
  }

  // 2. Mocked :7350 with index.dir + absolute config/memory.toml exchange_dir (not dataDir/cortex-exchange)
  const ovDataDir = path.join(tempRoot, "overseer-data");
  const indexDir = path.join(ovDataDir, "memory", "qdrant");
  const absExchangeDir = path.join(tempRoot, "shared-public-exchange");
  const otherExchangeDir = path.join(tempRoot, "other-exchange");
  const ovRepoAbs = path.join(tempRoot, "overseer-repo-abs");
  fs.mkdirSync(indexDir, { recursive: true });
  fs.mkdirSync(absExchangeDir, { recursive: true });
  fs.mkdirSync(otherExchangeDir, { recursive: true });
  fs.mkdirSync(path.join(ovRepoAbs, "config"), { recursive: true });
  fs.writeFileSync(
    path.join(ovRepoAbs, "config", "memory.toml"),
    `[cortex_sync]\nenabled = true\nexchange_dir = "${absExchangeDir.replace(/\\/g, "/")}"\n`,
    "utf8",
  );

  let telemetryExchangeDir = null;
  const mockCc = await startMockHttpServer(t, (req, res) => {
    if (req.url === "/api/overseer/memory") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          reachable: true,
          cortex_bridge: { bridge_status: "synced", module_count: 1, modules: ["ui_widget/cortex_bridge_card"] },
          index: { points: 10 },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const mockSvc = await startMockHttpServer(t, (req, res) => {
    if (req.url === "/api/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          version_id: "v-mock-abs",
          memory: {
            index: { dir: indexDir, points: 10 },
            ...(telemetryExchangeDir ? { cortex_sync: { exchange_dir: telemetryExchangeDir } } : {}),
          },
        }),
      );
      return;
    }
    if (req.url === "/api/memory/cortex-preview") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ preview: null }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const { baseUrl } = await startDashboardServer(t, {
    CORTEX_OVERSEER_CC_URL: mockCc.baseUrl,
    CORTEX_OVERSEER_URL: mockSvc.baseUrl,
    CORTEX_OVERSEER_EXCHANGE_DIR: absExchangeDir,
    CORTEX_OVERSEER_REPO_DIR: ovRepoAbs,
  });

  {
    const { res, json } = await getJson(`${baseUrl}/api/v1/overseer-bridge`);
    assert.equal(res.status, 200);
    assert.equal(json.overseer.exchangeAlignment.overseerServiceExchangeDir, path.resolve(absExchangeDir));
    assert.notEqual(
      json.overseer.exchangeAlignment.overseerServiceExchangeDir,
      path.join(ovDataDir, "cortex-exchange"),
    );
    assert.equal(json.overseer.exchangeAlignment.aligned, true);
    assert.equal(json.overseer.exchangeAlignment.note, null);
  }

  // Mismatch via ?exchangeDir= reports aligned=false with absolute-path note
  {
    const { res, json } = await getJson(
      `${baseUrl}/api/v1/overseer-bridge?exchangeDir=${encodeURIComponent(otherExchangeDir)}`,
    );
    assert.equal(res.status, 200);
    assert.equal(json.overseer.exchangeAlignment.aligned, false);
    assert.match(json.overseer.exchangeAlignment.note || "", /Overseer exchange_dir resolves to/);
  }

  // 3. :7350/api/status telemetry exchange_dir takes precedence when present
  const telemetryDir = path.join(tempRoot, "telemetry-exchange");
  fs.mkdirSync(telemetryDir, { recursive: true });
  telemetryExchangeDir = telemetryDir.replace(/\\/g, "/");
  {
    const { res, json } = await getJson(
      `${baseUrl}/api/v1/overseer-bridge?exchangeDir=${encodeURIComponent(telemetryDir)}`,
    );
    assert.equal(res.status, 200);
    assert.equal(json.overseer.exchangeAlignment.overseerServiceExchangeDir, path.resolve(telemetryDir));
    assert.equal(json.overseer.exchangeAlignment.aligned, true);
  }
});
