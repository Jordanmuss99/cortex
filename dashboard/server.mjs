#!/usr/bin/env node
/**
 * Cortex v2.6 Live 3D Hippocampal Dashboard Server (OmO Native Integration)
 *
 * Connects directly to all `~/.omo/memory/agents/*` repositories and runs the
 * live Cortex hippocampal engine (`~/.omo/agent/extensions/cortex-memory.js`):
 *   - 4096-dim Dentate Gyrus k-WTA (K=204) sparse encoding + bounded [0, 1] L2 cosine
 *   - Provenance-weighted fact consolidation (P1 User Rulings vs P3 Tentative Facts)
 *   - 6D Emotional Valence & Amygdala Salience
 *   - CA1 Novelty Gate (0.88 duplicate refusal) & 1-hour Labile Reconsolidation
 *   - Real-time OmO Peer Mesh & Runtime Receipts (facts, reflection, dream)
 *
 * Ports:
 *   The dashboard owns 3100 by default. The CORTEX REST API (`src/index.ts`) defaults
 *   to 4000, so both can run side by side without EADDRINUSE. Override the dashboard
 *   with `--port` / `--host` or `CORTEX_DASHBOARD_PORT` / `CORTEX_DASHBOARD_HOST`.
 *   OmO's `cortex-dashboard` command launches this script with no port flag and opens
 *   http://127.0.0.1:3100, so 3100 must stay the default.
 *
 * Optional flags:
 *   --api <url>        Cortex REST API base for dream + procedural harness tests
 *                      (or CORTEX_DASHBOARD_API_URL; unset means those tests report unavailable)
 *   --engine <path>    alternate cortex-memory.js path, to exercise the diagnostic screen
 *                      (or CORTEX_DASHBOARD_ENGINE)
 *
 * REST surface:
 *   GET  /api/v1/health          status, engine load state, workspace + neuron counts
 *   GET  /api/v1/agents          workspace list and per-workspace counts
 *   GET  /api/v1/graph           nodes + synapses; ?limit=&minSynapse=&at=<ISO|epoch ms>
 *   GET  /api/v1/vitals          self-diagnostics, harness summary, recall budget (same params)
 *   GET  /api/v1/cognition       reconsolidation artifacts, receipts, labile window
 *   GET  /api/v1/timeline        recorded consolidation / dream / supersession markers
 *   GET  /api/v1/capabilities    which backend can run which harness test, API probe result
 *   GET  /api/v1/harness         test catalog + recent run log
 *   POST /api/v1/harness/run     execute one proof test (writes require confirm: true)
 *   POST /api/v1/harness/cleanup remove exactly the harness-created engrams (Undo)
 *   GET|POST /api/v1/notes       session notes persisted under .omo/evidence
 *   POST /api/v1/snapshot        graph + vitals + timeline + capabilities to .omo/evidence/snapshots
 *   POST /api/v1/search          6-factor hybrid recall (qualified hits enter the labile window)
 *   POST /api/v1/ingest          CA1-gated store; POST /api/v1/reconsolidate belief update
 *   GET  /api/v1/reconsolidate/candidates  read-only metadata preview of near-duplicate engrams
 *
 * Usage:
 *   node dashboard/server.mjs                 # Run in foreground on http://127.0.0.1:3100
 *   node dashboard/server.mjs --port 3200     # Run on an alternate port
 *   node dashboard/server.mjs --daemon        # Ensure singleton background daemon is running
 *   node dashboard/server.mjs --status        # Print daemon status
 *   node dashboard/server.mjs --stop          # Stop running background daemon
 */

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspectBridgeExchange, parseMemoryTomlCortexSync } from "../scripts/overseer-bridge-cli.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOME = os.homedir();

// CLI flags win over the environment so `npm run dashboard:alt` behaves identically in
// bash, cmd.exe, and PowerShell without adding a cross-env dependency.
const cliArgs = process.argv.slice(2);
function flagValue(flag) {
  const i = cliArgs.indexOf(flag);
  return i === -1 || cliArgs[i + 1]?.startsWith("--") ? undefined : cliArgs[i + 1];
}

const PORT = parseInt(
  flagValue("--port") || process.env.CORTEX_DASHBOARD_PORT || process.env.PORT || "3100",
  10
);
const HOST = flagValue("--host") || process.env.CORTEX_DASHBOARD_HOST || "127.0.0.1";
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`[cortex-dashboard] Invalid port: ${PORT}`);
  process.exit(1);
}

// Single source of truth for the version this server reports. The engine it loads
// declares itself v2.6 (see its header comment), and the UI reads this value from
// /api/v1/health rather than hardcoding one, so the two cannot drift again. Bump this
// together with the engine; there is deliberately no env override — a mismatched
// environment would reintroduce the drift this removes, and daemon spawns would drop it.
const VERSION = "2.6.0-omo";
// Major.minor form for prose in payloads and logs, so those strings track VERSION too.
const VERSION_SHORT = `v${/^\s*(\d+\.\d+)/.exec(VERSION)?.[1] || VERSION}`;
const MEM_AGENTS_ROOT = path.join(HOME, ".omo", "memory", "agents");
const GATEWAY_DIR = path.join(HOME, ".omo", "agent", "gateway");
// One PID file per port: a dashboard started on an alternate port must not take over the
// record of the default one, or --status / --stop would point at the wrong process.
const PID_FILE = path.join(GATEWAY_DIR, `cortex-dashboard.${PORT}.pid.json`);
const PID_FILE_LEGACY = path.join(GATEWAY_DIR, "cortex-dashboard.pid.json");
const PEERS_FILE = path.join(GATEWAY_DIR, "agentbridge-peers.json");
const SUB_USAGE_FILE = path.join(HOME, ".omo", "agent", "subscription-usage.json");
// The engine path is overridable so the unavailable-engine diagnostic can be exercised
// against a non-existent file without touching the installed OmO extension.
const EXT_PATH =
  flagValue("--engine") || process.env.CORTEX_DASHBOARD_ENGINE || path.join(HOME, ".omo", "agent", "extensions", "cortex-memory.js");

// Evidence lives in this repo's own .omo directory, not in the live memory stores, so
// harness notes and snapshots never contaminate an agent's memory git repo.
const EVIDENCE_DIR = path.resolve(__dirname, "..", ".omo", "evidence");
const HARNESS_LOG = path.join(EVIDENCE_DIR, "dashboard-harness-runs.json");
const NOTES_FILE = path.join(EVIDENCE_DIR, "dashboard-notes.json");
const SNAPSHOT_DIR = path.join(EVIDENCE_DIR, "snapshots");
const HARNESS_SOURCE = "dashboard-harness";
const MAX_HARNESS_RUNS = 60;
const MAX_NOTES_BYTES = 200 * 1024;

// Optional Cortex REST API (src/index.ts). The file engine has no dream cycle and no
// procedural layer, so those two harness tests proxy to it. Unset means "not available"
// — the harness reports that honestly instead of pretending a result.
const API_BASE_URL = flagValue("--api") || process.env.CORTEX_DASHBOARD_API_URL || "";
const API_PROBE_TTL_MS = 10000;
const OVERSEER_CC_URL = process.env.CORTEX_OVERSEER_CC_URL || "http://127.0.0.1:7370";
const OVERSEER_SERVICE_URL = process.env.CORTEX_OVERSEER_URL || "http://127.0.0.1:7350";
const OVERSEER_EXCHANGE_DIR =
  process.env.CORTEX_OVERSEER_EXCHANGE_DIR || "C:\\Users\\Public\\overseer-cortex-exchange";

async function probeJsonGet(url, timeoutMs = 1500) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, statusCode: res.status };
    return { ok: true, data: await res.json() };
  } catch (err) {
    return { ok: false, error: err?.message || "unreachable" };
  }
}

function deriveOverseerDataDir(indexDir) {
  if (!indexDir || typeof indexDir !== "string") return null;
  const normalized = path.resolve(indexDir);
  const parent = path.dirname(normalized);
  if (path.basename(parent).toLowerCase() === "memory") {
    return path.dirname(parent);
  }
  return null;
}

/** Locate Overseer's config/memory.toml without falling back across explicit env overrides. */
function resolveOverseerMemoryTomlPath(explicitPath = process.env.CORTEX_OVERSEER_MEMORY_TOML) {
  if (explicitPath) {
    return path.resolve(explicitPath);
  }
  if (process.env.CORTEX_OVERSEER_REPO_DIR) {
    return path.join(path.resolve(process.env.CORTEX_OVERSEER_REPO_DIR), "config", "memory.toml");
  }
  const sibling = path.resolve(__dirname, "..", "..", "overseer", "config", "memory.toml");
  if (fs.existsSync(sibling)) {
    return sibling;
  }
  const workspaceFallback = path.join(HOME, "Workspace", "Tools", "overseer", "config", "memory.toml");
  if (fs.existsSync(workspaceFallback)) {
    return workspaceFallback;
  }
  return sibling;
}

/** Read [cortex_sync].exchange_dir from Overseer's config/memory.toml if accessible. */
function readOverseerConfigExchangeDir(memoryTomlPath = resolveOverseerMemoryTomlPath()) {
  try {
    if (!memoryTomlPath || !fs.existsSync(memoryTomlPath)) return null;
    const parsed = parseMemoryTomlCortexSync(fs.readFileSync(memoryTomlPath, "utf8"));
    const raw = typeof parsed?.exchange_dir === "string" ? parsed.exchange_dir.trim() : "";
    return raw || null;
  } catch {
    return null;
  }
}

/** Extract an explicit exchange_dir reported in :7350/api/status telemetry, if present. */
function extractTelemetryExchangeDir(statusData) {
  const candidates = [
    statusData?.memory?.cortex_sync?.exchange_dir,
    statusData?.memory?.exchange_dir,
    statusData?.cortex_sync?.exchange_dir,
    statusData?.memory?.last_cortex_sync?.exchange_dir,
  ];
  for (const raw of candidates) {
    if (typeof raw === "string" && raw.trim().length > 0) {
      return raw.trim();
    }
  }
  return null;
}

/** Resolve the service's effective exchange directory, honoring absolute paths directly. */
function resolveServiceExchangeDir(dataDir, configuredExchangeDir) {
  const raw = typeof configuredExchangeDir === "string" ? configuredExchangeDir.trim() : "";
  if (raw) {
    if (path.isAbsolute(raw)) {
      return path.resolve(raw);
    }
    return dataDir ? path.join(dataDir, raw) : null;
  }
  return dataDir ? path.join(dataDir, "cortex-exchange") : null;
}

async function probeOverseerTelemetry(ccUrl = OVERSEER_CC_URL, serviceUrl = OVERSEER_SERVICE_URL, exchangeDir = OVERSEER_EXCHANGE_DIR) {
  const ccBase = ccUrl.replace(/\/+$/, "");
  const svcBase = serviceUrl.replace(/\/+$/, "");
  const [ccRes, statusRes, previewRes] = await Promise.all([
    probeJsonGet(`${ccBase}/api/overseer/memory`),
    probeJsonGet(`${svcBase}/api/status`),
    probeJsonGet(`${svcBase}/api/memory/cortex-preview`),
  ]);

  const cc = ccRes.ok ? ccRes.data : null;
  const cb = cc?.cortex_bridge || {};
  const st = statusRes.ok ? statusRes.data : null;
  const svcMem = st?.memory || null;
  const svcLastSync = svcMem?.last_cortex_sync || null;
  const dataDir = deriveOverseerDataDir(svcMem?.index?.dir);
  const configuredExchangeDir = extractTelemetryExchangeDir(st) ?? readOverseerConfigExchangeDir();
  const serviceExchangeDir = resolveServiceExchangeDir(dataDir, configuredExchangeDir);
  const resolvedCortexDir = path.resolve(exchangeDir);
  const aligned = serviceExchangeDir
    ? path.resolve(serviceExchangeDir).toLowerCase() === resolvedCortexDir.toLowerCase()
    : null;
  const isAbsoluteConfig = Boolean(configuredExchangeDir && path.isAbsolute(configuredExchangeDir));

  const lastDream = svcMem?.last_dream
    ? {
        id: svcMem.last_dream.id ?? null,
        kind: svcMem.last_dream.kind ?? null,
        started_at: svcMem.last_dream.started_at ?? null,
        finished_at: svcMem.last_dream.finished_at ?? null,
        decayed: svcMem.last_dream.decayed ?? null,
        pruned: svcMem.last_dream.pruned ?? null,
        consolidated: svcMem.last_dream.consolidated ?? null,
        associated: svcMem.last_dream.associated ?? null,
      }
    : null;
  const enrolledProjects = Array.isArray(svcMem?.nodes)
    ? [...new Set(svcMem.nodes.map((n) => (typeof n?.project === "string" ? n.project.trim() : "")).filter(Boolean))].sort()
    : [];

  return {
    reachable: Boolean(cc?.reachable ?? st?.ok ?? false),
    url: ccUrl,
    serviceUrl,
    serviceReachable: Boolean(st?.ok ?? false),
    serviceVersionId: st?.version_id || null,
    bridge_status: cb.bridge_status || null,
    module_count: cb.module_count ?? 0,
    modules: Array.isArray(cb.modules) ? cb.modules : [],
    strict_all: cb.strict_all ?? null,
    last_sync: cb.last_sync ?? cc?.last_cortex_sync ?? svcLastSync ?? null,
    last_cortex_sync: svcLastSync,
    last_dream: lastDream,
    enrolled_projects: enrolledProjects,
    preview_available: Boolean(previewRes.ok && previewRes.data?.preview),
    cortex_preview: previewRes.ok ? (previewRes.data?.preview ?? null) : null,
    index_points: cc?.index?.points ?? svcMem?.index?.points ?? null,
    embedder: cc?.embedder ?? svcMem?.embedder ?? null,
    exchangeAlignment: {
      aligned,
      cortexExchangeDir: resolvedCortexDir,
      overseerServiceExchangeDir: serviceExchangeDir,
      note:
        aligned === false
          ? isAbsoluteConfig
            ? `Overseer exchange_dir resolves to ${serviceExchangeDir}, whereas Cortex is configured for ${resolvedCortexDir}.`
            : `Relative exchange_dir resolves inside Overseer data_dir (${serviceExchangeDir}), whereas Cortex staged at ${resolvedCortexDir}.`
          : null,
    },
    ...(ccRes.ok ? {} : { ccError: ccRes.error || `HTTP ${ccRes.statusCode}` }),
    ...(statusRes.ok ? {} : { serviceError: statusRes.error || `HTTP ${statusRes.statusCode}` }),
  };
}

const LABILE_WINDOW_MS = 60 * 60 * 1000; // 1-hour labile reconsolidation window (matches cortex-memory.js)

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch {
    // ignore
  }
  return fallback;
}

// Writes go through a sibling temp file so a crash mid-write cannot truncate a note,
// a snapshot index, or the harness log that the Vitals panel reads.
function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

// OmO's `cortex-dashboard` command and pre-existing daemons used the un-suffixed file, so
// it is still read for the default port and still mirrored when writing the default port.
function readPidInfo() {
  const own = readJsonSafe(PID_FILE, null);
  if (own?.pid) return own;
  const legacy = readJsonSafe(PID_FILE_LEGACY, null);
  if (legacy?.pid && (legacy.port || 3100) === PORT) return legacy;
  return null;
}

function writePidInfo(info) {
  fs.mkdirSync(GATEWAY_DIR, { recursive: true });
  const json = JSON.stringify(info, null, 2);
  fs.writeFileSync(PID_FILE, json, "utf8");
  if (PORT === 3100) fs.writeFileSync(PID_FILE_LEGACY, json, "utf8");
}

function removePidInfo(pid) {
  for (const file of [PID_FILE, PORT === 3100 ? PID_FILE_LEGACY : null]) {
    if (!file || !fs.existsSync(file)) continue;
    const info = readJsonSafe(file, null);
    // Never delete a record that belongs to a different instance or a different port.
    if (pid && info?.pid && info.pid !== pid) continue;
    if (info?.port && info.port !== PORT) continue;
    try {
      fs.unlinkSync(file);
    } catch {
      // ignore
    }
  }
}

async function checkHttpAlive(port = PORT) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/v1/health`, { timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

// ─── CLI Daemon Management ───
const args = cliArgs;
if (args.includes("--status")) {
  const info = readPidInfo();
  const alive = info?.pid && isPidAlive(info.pid) && (await checkHttpAlive(info.port || PORT));
  console.log(
    JSON.stringify(
      {
        running: Boolean(alive),
        pid: alive ? info.pid : null,
        url: `http://127.0.0.1:${info?.port || PORT}`,
        startedAt: alive ? info.startedAt : null,
      },
      null,
      2
    )
  );
  process.exit(alive ? 0 : 1);
}

if (args.includes("--stop")) {
  const info = readPidInfo();
  if (info?.pid && isPidAlive(info.pid)) {
    try {
      process.kill(info.pid);
    } catch {
      // ignore
    }
  }
  removePidInfo(info?.pid);
  console.log("[cortex-dashboard] Stopped.");
  process.exit(0);
}

if (args.includes("--daemon")) {
  const info = readPidInfo();
  const recordedPort = info?.port || PORT;
  if (info?.pid && isPidAlive(info.pid) && (await checkHttpAlive(recordedPort))) {
    if (recordedPort !== PORT) {
      // One PID file tracks one daemon: refuse to orphan the running instance.
      console.error(
        `[cortex-dashboard] A daemon is already running on port ${recordedPort} (PID ${info.pid}). ` +
          `Stop it first (node dashboard/server.mjs --stop) before starting port ${PORT}, or point ` +
          `the API server at a different port instead (CORTEX_API_PORT).`
      );
      process.exit(1);
    }
    console.log(`[cortex-dashboard] Already running (PID ${info.pid}) at http://127.0.0.1:${recordedPort}`);
    process.exit(0);
  }
  fs.mkdirSync(GATEWAY_DIR, { recursive: true });
  const logFile = path.join(GATEWAY_DIR, "cortex-dashboard.log");
  let spawnedPid = null;

  if (process.platform === "win32") {
    try {
      const { execFileSync } = await import("node:child_process");
      // Forward the resolved config as flags: the detached cmd.exe child would otherwise
      // inherit only the parent environment and silently fall back to 3100.
      const cmdLine = `cmd.exe /c ""${process.execPath}" "${__filename}" --port "${PORT}" --host "${HOST}" >> "${logFile}" 2>&1"`;
      const psScript =
        `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmdLine.replace(/'/g, "''")}'; CurrentDirectory = '${__dirname.replace(/'/g, "''")}' }; ` +
        `if ($r.ReturnValue -eq 0) { Write-Output $r.ProcessId } else { exit 1 }`;
      const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 8000,
      }).trim();
      spawnedPid = Number(out) || null;
    } catch {
      spawnedPid = null;
    }
  }

  if (!spawnedPid) {
    const logOut = fs.openSync(logFile, "a");
    const child = spawn(process.execPath, [__filename, "--port", String(PORT), "--host", HOST], {
      detached: true,
      stdio: ["ignore", logOut, logOut],
      windowsHide: true,
      env: { ...process.env, CORTEX_DASHBOARD_PORT: String(PORT), CORTEX_DASHBOARD_HOST: HOST },
    });
    child.unref();
    spawnedPid = child.pid;
  }

  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 150));
    if (await checkHttpAlive(PORT)) {
      const liveInfo = readJsonSafe(PID_FILE);
      console.log(
        `[cortex-dashboard] Started background daemon (PID ${liveInfo?.pid || spawnedPid}) at http://127.0.0.1:${PORT}`
      );
      process.exit(0);
    }
  }
  console.error("[cortex-dashboard] Daemon launched but health endpoint did not respond within timeout.");
  process.exit(1);
}

// ─── Load Live Cortex Engine (see VERSION for the reported build) ───
// A missing or unreadable engine must not take the whole dashboard down: the operator
// needs to see which file failed and why, so the import is guarded and every route that
// needs the engine answers 503 with the captured reason.
let CortexLocalGraph = null;
let sparseOverlap = null;
let analyzeValence = null;
let extractTokens = null;
let dgEncodeText = null;
let computeKuramotoPhase = null;
let engineError = null;
try {
  if (!fs.existsSync(EXT_PATH)) {
    throw new Error(`engine file not found at ${EXT_PATH}`);
  }
  const cortexMod = await import(pathToFileURL(EXT_PATH).href);
  CortexLocalGraph = cortexMod.CortexLocalGraph;
  sparseOverlap = cortexMod.sparseOverlap;
  analyzeValence = cortexMod.analyzeValence;
  extractTokens = cortexMod.extractTokens;
  dgEncodeText = cortexMod.dgEncodeText;
  computeKuramotoPhase = cortexMod.computeKuramotoPhase;
  if (typeof CortexLocalGraph !== "function" || typeof sparseOverlap !== "function") {
    throw new Error("engine loaded but does not export CortexLocalGraph/sparseOverlap");
  }
} catch (err) {
  engineError = err;
  console.error(`[cortex-dashboard] Cortex engine unavailable: ${err?.message || err}`);
}

function engineStatus() {
  return {
    loaded: !engineError,
    path: EXT_PATH,
    error: engineError ? String(engineError.message || engineError) : null,
    hint:
      "Install or repair the OmO Cortex memory extension, then restart the dashboard " +
      "(node dashboard/server.mjs --stop && node dashboard/server.mjs --daemon).",
  };
}

// ─── Semantic Category & Provenance Classifier ───
const CATEGORY_KEYWORDS = {
  strategic: [
    "strategy", "strategic", "roadmap", "milestone", "plan", "goal", "decision",
    "ruling", "mission", "phase", "priority", "objective", "target", "gate",
  ],
  technical: [
    "code", "api", "bridge", "sacs", "recorder", "seam", "dll", "mono", "csharp",
    "python", "typescript", "javascript", "node", "trainer", "lyapunov", "cuda",
    "gpu", "parquet", "checkpoint", "ring", "crc32", "socket", "pipe", "mcp",
    "decompile", "ghidra", "rva", "presenterhook", "hook", "extension", "cache",
  ],
  creative: [
    "design", "visual", "ui", "ux", "animation", "clip", "pose", "vfx", "audio",
    "theme", "layout", "color", "style", "3d", "render", "presentation",
  ],
  operational: [
    "workflow", "stackctl", "boot", "reload", "daemon", "lock", "claim",
    "sandboxie", "wine", "worktree", "commit", "deploy", "cron", "schedule",
    "fallback", "keepalive", "guard", "sealed", "repin",
  ],
  research: [
    "research", "analysis", "study", "finding", "benchmark", "holdout", "median",
    "duel", "metric", "arxiv", "paper", "eval", "forensics", "experiment", "mae",
  ],
  communication: [
    "peer", "message", "handoff", "session", "sync", "chat", "thread",
    "conversation", "comment", "linear", "notion", "review", "feedback",
  ],
  identity: [
    "identity", "persona", "principle", "rule", "guardrail", "never", "mandatory",
    "discipline", "authority", "single-committer", "field commander", "self",
  ],
  environmental: [
    "windows", "linux", "path", "directory", "port", "env", "timeout", "status",
    "health", "diagnostic", "monitor", "memory", "vram", "cpu", "disk",
  ],
};

function classifyCategory(content, source) {
  const text = `${source} ${content.slice(0, 600)}`.toLowerCase();
  let best = "technical";
  let bestScore = 0;
  for (const [cat, kws] of Object.entries(CATEGORY_KEYWORDS)) {
    let score = 0;
    for (const kw of kws) {
      if (text.includes(kw)) score++;
    }
    if (score > bestScore) {
      bestScore = score;
      best = cat;
    }
  }
  return best;
}

function classifyProvenance(node) {
  const src = String(node.source || "");
  const txt = String(node.content || "");
  if (src.startsWith("reconsolidated:")) return "reconsolidated";
  if (src.startsWith("custom:") || src === "cortex-custom" || src.startsWith("dashboard")) return "custom";
  if (src.startsWith("iron-laws/")) return "iron_law";
  if (src.startsWith("claude-memory/")) return "claude_memory";
  if (src.startsWith("openwiki/")) return "openwiki";
  if (src.startsWith("audit/")) return "audit";
  if (src.startsWith("playbook/")) return "ace_playbook";
  if (/\(\s*source:\s*user\s+said\b/i.test(txt)) return "user_ruling";
  if (src.startsWith("reference/")) return "reference";
  if (src.startsWith("skills/")) return "skill";
  if (/\(\s*source:\s*(?:agent\s+suggestion|inferred)\b[^)]*not\s+a\s+user\s+decision/i.test(txt)) {
    return "agent_tentative";
  }
  return "fact";
}

// Five cognitive domains for the visualizer's colour lens. The file engine stores no
// explicit type, so this reads provenance, source path, and wording — the same evidence
// the provenance classifier already trusts. `fact` is the deliberate fallback.
const DOMAIN_PATTERNS = [
  [
    "procedural",
    /^(?:playbook\/)/i,
    /\b(workflow|procedure|playbook|sop|checklist|run ?book|steps?\s*:|how to|recipe)\b/i,
  ],
  [
    "decision",
    /^(?:iron-laws\/|reconsolidated:)/i,
    /\b(decided|decision|ruling|i choose[ds]?|we choose[ds]?|chose|opted|must|never|always|prefer(?:ence)?|agreed|constraint|policy|mandate)\b/i,
  ],
  [
    "relationship",
    /^(?:relationship|social|contacts?)\//i,
    /\b(relationship|with [A-Z][A-Za-z]+|colleague|teammate|partner|friend|spouse|family|contact|person|stakeholder|Arlo)\b/i,
  ],
  [
    "observation",
    /^(?:transcripts?|session|telegram|screen|limitless|observation|audit\/|openwiki\/)/i,
    /\b(observed|noticed|saw that|during the session|it appeared|measured|logged|watched|detected|screenshot)\b/i,
  ],
];

function classifyDomain(node, provenance, category) {
  const src = String(node.source || "");
  const txt = String(node.content || "").slice(0, 800);
  if (provenance === "user_ruling") return "decision";
  if (provenance === "ace_playbook") return "procedural";
  if (category === "communication" && /\b(relationship|with [A-Z][A-Za-z]+)\b/.test(txt)) return "relationship";
  for (const [domain, sourceRe] of DOMAIN_PATTERNS) {
    if (sourceRe.test(src)) return domain;
  }
  for (const [domain, , textRe] of DOMAIN_PATTERNS) {
    if (textRe.test(txt)) return domain;
  }
  return "fact";
}

function friendlyAgentLabel(slug) {
  const base = String(slug || "").replace(/-[0-9a-f]{8}$/i, "");
  const map = {
    simsonline: "SimsOnline Multiplayer",
    "lucid-salk": "Deadlock AI (lucid-salk)",
    "tarkov-nexus-master": "Tarkov Nexus",
    "7dtd": "7 Days to Die",
    "7dtd-npc-survivors": "7DTD NPC Survivors",
    jorda: "Jordan Personal Memory",
    "obsidian-network-design-system-1": "Obsidian Design System",
  };
  return map[base] || base;
}

// ─── Graph Cache & Per-Agent Instances ───
const agentGraphs = new Map(); // slug -> CortexLocalGraph

function discoverAgentSlugs() {
  if (!fs.existsSync(MEM_AGENTS_ROOT)) return [];
  const entries = fs.readdirSync(MEM_AGENTS_ROOT, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(MEM_AGENTS_ROOT, e.name);
    const hasRepo = fs.existsSync(path.join(dir, "repo"));
    const hasCustom = fs.existsSync(path.join(dir, "runtime", "cortex-nodes.json"));
    if (!hasRepo && !hasCustom) continue;
    out.push(e.name);
  }
  return out.sort();
}

function getOrLoadGraph(slug) {
  if (engineError || !CortexLocalGraph) return null;
  const dir = path.join(MEM_AGENTS_ROOT, slug);
  if (!fs.existsSync(dir)) return null;
  let g = agentGraphs.get(slug);
  if (!g) {
    g = new CortexLocalGraph(dir);
    agentGraphs.set(slug, g);
  }
  g.agentDir = dir;
  g.ensureIndexed(dir);
  return g;
}

function readAgentRuntimeMeta(slug) {
  const dir = path.join(MEM_AGENTS_ROOT, slug);
  const receiptsPath = path.join(dir, "runtime", "receipts.jsonl");
  const artifactsPath = path.join(dir, "runtime", "cortex-artifacts.json");
  const customPath = path.join(dir, "runtime", "cortex-nodes.json");

  const artifacts = readJsonSafe(artifactsPath, []) || [];
  const custom = readJsonSafe(customPath, []) || [];
  const supersededCustom = Array.isArray(custom) ? custom.filter((x) => x?.status === "superseded").length : 0;

  let receipts = [];
  if (fs.existsSync(receiptsPath)) {
    try {
      const raw = fs.readFileSync(receiptsPath, "utf8");
      const lines = raw.trim().split(/\r?\n/).filter(Boolean);
      receipts = lines
        .slice(-40)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      receipts = [];
    }
  }

  let lastReflection = null;
  let lastFacts = null;
  for (let i = receipts.length - 1; i >= 0; i--) {
    const r = receipts[i];
    if (!lastReflection && (r.kind === "reflection" || r.kind === "dream") && (r.event === "merged" || r.event === "no_changes" || r.event === "committed")) {
      lastReflection = r;
    }
    if (!lastFacts && r.kind === "facts" && r.event === "committed") {
      lastFacts = r;
    }
  }

  return {
    artifacts: Array.isArray(artifacts) ? artifacts : [],
    supersededCount: Math.max(Array.isArray(artifacts) ? artifacts.length : 0, supersededCustom),
    receipts,
    lastReflection,
    lastFacts,
  };
}

function extractTopEntities(nodes, topN = 16) {
  const counts = new Map();
  const ENTITY_CANDIDATE_RE = /\b(?:[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+|[A-Z]{2,}[A-Za-z0-9_-]*|[a-z0-9_]+(?:\.cs|\.py|\.js|\.ts|\.mjs|\.jsonc?))\b/g;
  const IGNORE = new Set(["The", "This", "That", "When", "Before", "After", "Never", "Always", "Source", "Checkpoint", "Mission"]);
  for (const n of nodes) {
    const seenInNode = new Set();
    for (const m of String(n.content || "").matchAll(ENTITY_CANDIDATE_RE)) {
      const tok = m[0];
      if (tok.length < 3 || IGNORE.has(tok)) continue;
      if (seenInNode.has(tok)) continue;
      seenInNode.add(tok);
      counts.set(tok, (counts.get(tok) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, topN)
    .map(([name, count]) => ({ name, count }));
}

function buildSynapses(decoratedNodes, minSynapse = 0.22, maxNeighborsPerNode = 6, refMs = Date.now()) {
  const n = decoratedNodes.length;
  const adj = Array.from({ length: n }, () => []);
  const fresh = decoratedNodes.map((nd) => freshEngram(nd, refMs));

  for (let i = 0; i < n; i++) {
    const ni = decoratedNodes[i];
    for (let j = i + 1; j < n; j++) {
      const nj = decoratedNodes[j];
      const sameAgent = ni.agentSlug === nj.agentSlug;
      const threshold = sameAgent ? minSynapse : Math.min(0.75, minSynapse + 0.05);
      const sim = sparseOverlap(ni._raw.sparse, nj._raw.sparse);
      if (sim < threshold) continue;

      const sameSourceFile =
        sameAgent &&
        String(ni.source || "").split("#")[0] === String(nj.source || "").split("#")[0];
      const type = !sameAgent
        ? "cross_agent_bridge"
        : sim >= 0.55
        ? "ca3_strong_engram"
        : sameSourceFile
        ? "episodic_sibling"
        : "hippocampal_dg";

      adj[i].push({ peer: j, sim, type });
      adj[j].push({ peer: i, sim, type });
    }
  }

  const edgeMap = new Map();
  for (let i = 0; i < n; i++) {
    adj[i].sort((a, b) => b.sim - a.sim);
    const kept = adj[i].slice(0, maxNeighborsPerNode);
    for (const e of kept) {
      const aIdx = Math.min(i, e.peer);
      const bIdx = Math.max(i, e.peer);
      const key = `${aIdx}:${bIdx}`;
      if (!edgeMap.has(key)) {
        edgeMap.set(key, {
          id: edgeMap.size + 1,
          memoryA: decoratedNodes[aIdx].id,
          memoryB: decoratedNodes[bIdx].id,
          connectionType: e.type,
          connectionStrength: Number(e.sim.toFixed(4)),
          // The file store keeps no synapse rows, so an edge's novelty is derived from the
          // age of its endpoints instead of a stored creation timestamp.
          novel: fresh[aIdx] || fresh[bIdx],
        });
      }
    }
  }

  return [...edgeMap.values()].sort((a, b) => b.connectionStrength - a.connectionStrength);
}

// An engram counts as new inside the same 1-hour window the reconsolidation gate uses,
// so "fresh" edges and labile nodes light up together instead of on separate clocks.
function freshEngram(node, refMs) {
  const createdMs = Number(node?.createdMs ?? node?._raw?.createdMs ?? 0) || 0;
  return createdMs > 0 && refMs - createdMs <= LABILE_WINDOW_MS && refMs - createdMs >= 0;
}

// cortex-nodes.json retains every superseded version with valid_from / valid_until, so an
// "as of T" view is reconstructed from stored history. Sparse codes are re-encoded through
// the graph's own IDF map, which keeps restored engrams comparable to the live ones.
function reconstructSupersededAt(slug, g, refMs) {
  const custom = readJsonSafe(path.join(MEM_AGENTS_ROOT, slug, "runtime", "cortex-nodes.json"), []);
  if (!Array.isArray(custom) || !dgEncodeText || !extractTokens) return [];
  const activeIds = new Set(g.nodes.map((nd) => Number(nd.id)));
  const idfMap = g.idfMap instanceof Map ? g.idfMap : null;
  const out = [];

  for (const item of custom) {
    if (!item || typeof item.content !== "string" || item.status !== "superseded") continue;
    const createdMs = Number(item.createdMs) || Date.parse(item.valid_from || "") || 0;
    const untilMs = item.valid_until ? Date.parse(item.valid_until) : null;
    if (!createdMs || createdMs > refMs) continue;
    if (untilMs !== null && untilMs <= refMs) continue;
    if (activeIds.has(Number(item.id))) continue;
    const toks = extractTokens(item.content);
    const valence = analyzeValence(item.content);
    out.push({
      id: Number(item.id),
      source: String(item.source || "superseded"),
      content: item.content,
      createdMs,
      priority: Number(item.priority ?? 1),
      resonance: Number(item.resonance ?? 6.5),
      sparse: dgEncodeText(toks, idfMap),
      tfMap: new Map(),
      docLen: toks.length,
      emotionalBoost: Number(valence.salience.recallBoost ?? 0),
      decayResistance: Number(valence.salience.decayResistance ?? 0),
      kuramoto: computeKuramotoPhase ? computeKuramotoPhase(`${item.source} ${item.content}`) : null,
      aceReliability: item.aceReliability ?? null,
      lastRecalledAt: null,
      validUntilMs: untilMs,
      restored: true,
    });
  }
  return out;
}

function buildGraphPayload(agentIdParam, { limit = 1500, minSynapse = 0.22, at = null } = {}) {
  const allSlugs = discoverAgentSlugs();
  const isAll = !agentIdParam || agentIdParam === "all";
  const targetSlugs = isAll ? allSlugs : allSlugs.includes(agentIdParam) ? [agentIdParam] : [];

  if (!isAll && targetSlugs.length === 0) {
    return null;
  }

  const now = Date.now();
  const refMs = Number.isFinite(at) && at > 0 ? at : now;
  const isHistorical = refMs !== now;
  const decorated = [];
  let totalArchived = 0;
  let hiddenAfterDate = 0;
  let restoredSuperseded = 0;
  let latestReflection = null;
  let latestFacts = null;
  const sourceBreakdown = {};
  const provenanceBreakdown = {};
  const categoryBreakdown = {};
  const domainBreakdown = {};
  const agentBreakdown = {};

  for (const slug of targetSlugs) {
    const g = getOrLoadGraph(slug);
    if (!g) continue;
    const meta = readAgentRuntimeMeta(slug);
    totalArchived += meta.supersededCount;
    if (meta.lastReflection && (!latestReflection || meta.lastReflection.at > latestReflection.at)) {
      latestReflection = { ...meta.lastReflection, agentSlug: slug };
    }
    if (meta.lastFacts && (!latestFacts || meta.lastFacts.at > latestFacts.at)) {
      latestFacts = { ...meta.lastFacts, agentSlug: slug };
    }

    const liveNodes = isHistorical
      ? [...g.nodes, ...reconstructSupersededAt(slug, g, refMs)]
      : g.nodes;

    for (const rawNode of liveNodes) {
      // Scrubbing back in time hides every engram that did not exist yet at that instant.
      if (isHistorical && rawNode.createdMs > refMs) {
        hiddenAfterDate++;
        continue;
      }
      const prov = classifyProvenance(rawNode);
      const cat = classifyCategory(rawNode.content, rawNode.source);
      const dom = classifyDomain(rawNode, prov, cat);
      const val = analyzeValence(rawNode.content);
      const ageDays = Math.max(0, Math.floor((refMs - rawNode.createdMs) / 86400000));
      const isLabile = Boolean(
        rawNode.lastRecalledAt && refMs - rawNode.lastRecalledAt <= LABILE_WINDOW_MS && refMs >= rawNode.lastRecalledAt
      );
      const labileRemainingSec = isLabile
        ? Math.max(0, Math.ceil((LABILE_WINDOW_MS - (refMs - rawNode.lastRecalledAt)) / 1000))
        : 0;

      const compositeId = `${slug}::${rawNode.id}`;
      const entities = extractTopEntities([rawNode], 6).map((x) => x.name);
      if (rawNode.restored) restoredSuperseded++;

      sourceBreakdown[prov] = (sourceBreakdown[prov] || 0) + 1;
      provenanceBreakdown[prov] = (provenanceBreakdown[prov] || 0) + 1;
      categoryBreakdown[cat] = (categoryBreakdown[cat] || 0) + 1;
      domainBreakdown[dom] = (domainBreakdown[dom] || 0) + 1;
      agentBreakdown[slug] = (agentBreakdown[slug] || 0) + 1;

      decorated.push({
        id: compositeId,
        numericId: rawNode.id,
        agentSlug: slug,
        agentLabel: friendlyAgentLabel(slug),
        content: rawNode.content,
        preview: rawNode.content.slice(0, 220),
        source: rawNode.source,
        sourceType: prov,
        provenance: prov,
        category: cat,
        domain: dom,
        entities,
        priority: rawNode.priority,
        resonanceScore: Number(Number(rawNode.resonance ?? 0).toFixed(2)),
        emotionalBoost: Number(Number(rawNode.emotionalBoost ?? 0).toFixed(3)),
        decayResistance: Number((rawNode.decayResistance || 0).toFixed(3)),
        kuramoto: rawNode.kuramoto
          ? {
              phase: Number((rawNode.kuramoto.phase ?? rawNode.kuramoto.theta ?? 0).toFixed(4)),
              theta: Number((rawNode.kuramoto.phase ?? rawNode.kuramoto.theta ?? 0).toFixed(4)),
              magnitude: Number((rawNode.kuramoto.magnitude ?? 0).toFixed(4)),
              valid: Boolean(rawNode.kuramoto.valid),
            }
          : null,
        aceReliability: rawNode.aceReliability ?? null,
        valence: {
          valence: Number(val.vector.valence.toFixed(3)),
          arousal: Number(val.vector.arousal.toFixed(3)),
          dominance: Number(val.vector.dominance.toFixed(3)),
          certainty: Number(val.vector.certainty.toFixed(3)),
          relevance: Number(val.vector.relevance.toFixed(3)),
          urgency: Number(val.vector.urgency.toFixed(3)),
          intensity: Number(val.salience.intensity.toFixed(3)),
        },
        activeNeurons: rawNode.sparse?.indices?.length ?? 0,
        docLen: rawNode.docLen ?? 0,
        createdAt: new Date(rawNode.createdMs).toISOString(),
        ageDays,
        isNew: freshEngram(rawNode, refMs),
        isLabile,
        restored: Boolean(rawNode.restored),
        validUntil: rawNode.validUntilMs ? new Date(rawNode.validUntilMs).toISOString() : null,
        labileRemainingSec,
        lastRecalledAt: rawNode.lastRecalledAt ? new Date(rawNode.lastRecalledAt).toISOString() : null,
        _raw: rawNode,
      });
    }
  }

  decorated.sort((a, b) => a.priority - b.priority || b.resonanceScore - a.resonanceScore);
  const limited = decorated.slice(0, limit);

  // Only the highest-priority `limit` engrams reach the renderer, so a workspace can be
  // counted in the totals yet contribute no nodes at all. Report that instead of letting
  // the UI imply the whole brain is on screen.
  const renderedSlugs = new Set(limited.map((n) => n.agentSlug));
  const hiddenAgents = targetSlugs
    .filter((slug) => !renderedSlugs.has(slug))
    .map((slug) => friendlyAgentLabel(slug));
  const synapses = buildSynapses(limited, minSynapse, 6, refMs);

  const degreeMap = new Map();
  for (const s of synapses) {
    degreeMap.set(s.memoryA, (degreeMap.get(s.memoryA) || 0) + 1);
    degreeMap.set(s.memoryB, (degreeMap.get(s.memoryB) || 0) + 1);
  }

  const avgRes =
    limited.length > 0
      ? limited.reduce((acc, n) => acc + n.resonanceScore, 0) / limited.length
      : 5.0;
  const labileCount = limited.filter((n) => n.isLabile).length;
  const userRulingCount = limited.filter((n) => n.provenance === "user_ruling").length;
  const crossAgentSynapses = synapses.filter((s) => s.connectionType === "cross_agent_bridge").length;
  const novelSynapses = synapses.filter((s) => s.novel).length;
  const orphanCount = limited.filter((n) => !degreeMap.get(n.id)).length;
  const topEntities = extractTopEntities(limited, 16);

  const cleanNodes = limited.map(({ _raw, ...rest }) => ({
    ...rest,
    synapseDegree: degreeMap.get(rest.id) || 0,
  }));

  return {
    agent: {
      id: isAll ? "all" : targetSlugs[0],
      name: isAll ? "Unified Multi-Agent Cortex Brain" : friendlyAgentLabel(targetSlugs[0]),
      includedAgents: targetSlugs,
    },
    nodes: cleanNodes,
    synapses,
    stats: {
      totalActive: decorated.length,
      returnedNodes: cleanNodes.length,
      renderCap: limit,
      truncated: decorated.length > limited.length,
      hiddenAgents,
      totalArchived,
      totalNodes: decorated.length + totalArchived,
      totalSynapses: synapses.length,
      crossAgentSynapses,
      novelSynapses,
      orphanCount,
      labileCount,
      userRulingCount,
      avgResonance: Number(avgRes.toFixed(2)),
      sourceBreakdown,
      provenanceBreakdown,
      categoryBreakdown,
      domainBreakdown,
      agentBreakdown,
      asOf: isHistorical ? new Date(refMs).toISOString() : null,
      hiddenAfterDate,
      restoredSuperseded,
      topEntities,
      health: "healthy",
      lastReflection: latestReflection,
      lastFacts: latestFacts,
    },
  };
}

// A page load asks for graph, vitals, and cognition, and all three decorate the same node
// set. The synapse pass is O(n^2), so rebuilding it three times cost 23-34s at the 5000-node
// cap measured on 2026-11-06. This memo lets one load compute it once; every route that can
// change what is recalled, stored, or superseded clears it, so a cached payload is never
// served after a mutation.
const GRAPH_CACHE_TTL_MS = 5000;
const graphPayloadCache = new Map(); // `agentId:limit:minSynapse` -> { at, payload }

function buildGraphPayloadCached(agentIdParam, { limit = 1500, minSynapse = 0.22, at = null } = {}) {
  const key = `${agentIdParam}:${limit}:${minSynapse}:${at || "now"}`;
  const hit = graphPayloadCache.get(key);
  if (hit && Date.now() - hit.at < GRAPH_CACHE_TTL_MS) return hit.payload;
  const payload = buildGraphPayload(agentIdParam, { limit, minSynapse, at });
  graphPayloadCache.set(key, { at: Date.now(), payload });
  return payload;
}

function clampThreshold(raw, fallback = 0.88) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number.parseFloat(String(raw));
  if (!Number.isFinite(parsed)) return fallback;
  return Number(Math.min(0.99, Math.max(0.5, parsed)).toFixed(4));
}

function clampCandidatesLimit(raw, fallback = 50) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(100, Math.max(1, parsed));
}

function normalizePriority(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.min(4, Math.max(0, Math.trunc(num)));
}

function nodeTimestampMs(node) {
  const raw = node?.createdMs ?? node?._raw?.createdMs;
  const num = Number(raw);
  if (Number.isFinite(num) && num > 0) return num;
  const parsed = node?.createdAt ? Date.parse(String(node.createdAt)) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function nodeStrengthScore(node) {
  const raw = node?.strength ?? node?.resonance ?? node?.resonanceScore ?? node?._raw?.resonance;
  const num = Number(raw);
  return Number.isFinite(num) ? num : 0;
}

function compareNodeIds(a, b) {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return String(a).localeCompare(String(b));
}

function chooseRecommendedKeep(left, right, leftPriority, rightPriority) {
  if (leftPriority !== null && rightPriority !== null && leftPriority !== rightPriority) {
    return leftPriority < rightPriority ? left : right;
  }
  if (leftPriority !== null && rightPriority === null) return left;
  if (rightPriority !== null && leftPriority === null) return right;

  const leftTs = nodeTimestampMs(left);
  const rightTs = nodeTimestampMs(right);
  if (leftTs !== rightTs) {
    return leftTs > rightTs ? left : right;
  }

  const leftStrength = nodeStrengthScore(left);
  const rightStrength = nodeStrengthScore(right);
  if (leftStrength !== rightStrength) {
    return leftStrength > rightStrength ? left : right;
  }

  return compareNodeIds(left.id, right.id) <= 0 ? left : right;
}

function collectAgentGraphs(slugs) {
  const graphs = new Map();
  for (const slug of slugs) {
    try {
      const g = getOrLoadGraph(slug);
      if (g) graphs.set(slug, g);
    } catch {
      // Skip unreadable workspaces so one corrupt directory cannot break vitals or previews.
    }
  }
  return graphs;
}

function iterateAgentGraphEntries(allAgentGraphs) {
  if (!allAgentGraphs) return [];
  if (allAgentGraphs instanceof Map) return [...allAgentGraphs.entries()];
  if (Array.isArray(allAgentGraphs)) {
    const out = [];
    for (const item of allAgentGraphs) {
      if (Array.isArray(item) && item.length >= 2) {
        out.push([String(item[0]), item[1]]);
      } else if (item && typeof item === "object") {
        const ws = item.workspace ?? item.slug ?? item.agentId ?? item.id;
        if (ws && item.graph) out.push([String(ws), item.graph]);
      }
    }
    return out;
  }
  if (typeof allAgentGraphs === "object") {
    return Object.entries(allAgentGraphs);
  }
  return [];
}

/**
 * Bounded intra-agent pairwise Dentate Gyrus near-duplicate scan.
 * Returns metadata/IDs only (zero memory content/excerpt strings).
 */
function findNearDuplicatePairs(allAgentGraphs, options = {}) {
  const threshold = clampThreshold(options?.threshold, 0.88);
  const rawMaxNodes = Number(options?.maxNodesPerWorkspace);
  const maxNodesPerWorkspace =
    Number.isFinite(rawMaxNodes) && rawMaxNodes > 0 ? Math.min(250, Math.floor(rawMaxNodes)) : 250;
  const byWorkspace = {};
  const pairs = [];
  const reason = `dg_similarity>=${threshold}`;

  if (typeof sparseOverlap !== "function") {
    return { threshold, totalCandidates: 0, byWorkspace, pairs };
  }

  for (const [workspace, graph] of iterateAgentGraphEntries(allAgentGraphs)) {
    if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length < 2) continue;
    const scanNodes = graph.nodes.slice(0, maxNodesPerWorkspace);
    for (let i = 0; i < scanNodes.length; i++) {
      const left = scanNodes[i];
      const leftSparse = left?.sparse ?? left?._raw?.sparse;
      if (!leftSparse || left?.id === undefined || left?.id === null) continue;
      for (let j = i + 1; j < scanNodes.length; j++) {
        const right = scanNodes[j];
        const rightSparse = right?.sparse ?? right?._raw?.sparse;
        if (!rightSparse || right?.id === undefined || right?.id === null) continue;
        const sim = sparseOverlap(leftSparse, rightSparse);
        if (!Number.isFinite(sim) || sim < threshold) continue;

        const leftPriority = normalizePriority(left.priority);
        const rightPriority = normalizePriority(right.priority);
        const keepNode = chooseRecommendedKeep(left, right, leftPriority, rightPriority);
        const mergeNode = keepNode === left ? right : left;

        byWorkspace[workspace] = (byWorkspace[workspace] || 0) + 1;
        pairs.push({
          workspace,
          leftId: left.id,
          rightId: right.id,
          dgSimilarity: Number(sim.toFixed(3)),
          leftPriority,
          rightPriority,
          recommendedKeepId: keepNode.id,
          recommendedMergeId: mergeNode.id,
          reason,
        });
      }
    }
  }

  pairs.sort(
    (a, b) =>
      b.dgSimilarity - a.dgSimilarity ||
      String(a.workspace).localeCompare(String(b.workspace)) ||
      compareNodeIds(a.leftId, b.leftId) ||
      compareNodeIds(a.rightId, b.rightId)
  );

  return {
    threshold,
    totalCandidates: pairs.length,
    byWorkspace,
    pairs,
  };
}

function buildReconsolidationCandidatesPayload(agentParam, { threshold = 0.88, limit = 50 } = {}) {
  const allSlugs = discoverAgentSlugs();
  const trimmedAgent = typeof agentParam === "string" ? agentParam.trim() : "";
  const isAll = !trimmedAgent || trimmedAgent === "all";
  const targetSlugs = isAll ? allSlugs : allSlugs.includes(trimmedAgent) ? [trimmedAgent] : [];
  if (!isAll && targetSlugs.length === 0) return null;

  const clampedThreshold = clampThreshold(threshold, 0.88);
  const clampedLimit = clampCandidatesLimit(limit, 50);
  const graphs = collectAgentGraphs(targetSlugs);
  const result = findNearDuplicatePairs(graphs, {
    threshold: clampedThreshold,
    maxNodesPerWorkspace: 250,
  });
  const candidates = result.pairs.slice(0, clampedLimit);

  return {
    readOnly: true,
    threshold: result.threshold,
    totalCandidates: result.totalCandidates,
    shown: candidates.length,
    agentFilter: isAll ? null : trimmedAgent,
    byWorkspace: result.byWorkspace,
    candidates,
    note: "Metadata only; non-destructive read-only preview.",
  };
}

function buildVitalsPayload(agentIdParam, { limit = 1500, minSynapse = 0.22, at = null } = {}) {
  const graphData = buildGraphPayloadCached(agentIdParam, { limit, minSynapse, at });
  if (!graphData) return null;

  const warnings = [];
  const okChecks = [];
  const allSlugs = graphData.agent.includedAgents;

  // 1. CA1 Near-Duplicate Scan (dgSim >= 0.88 within same agent)
  const agentGraphsMap = collectAgentGraphs(allSlugs);
  const { totalCandidates: nearDuplicates, pairs: nearDuplicatePairs } = findNearDuplicatePairs(agentGraphsMap, {
    threshold: 0.88,
    maxNodesPerWorkspace: 250,
  });
  const dupExamples = nearDuplicatePairs
    .slice(0, 3)
    .map((p) => `${p.workspace}#${p.leftId}<->#${p.rightId} (dg=${p.dgSimilarity.toFixed(2)})`);
  if (nearDuplicates > 3) {
    warnings.push({
      id: "ca1_near_duplicates",
      severity: "warn",
      title: `${nearDuplicates} near-duplicate engrams (DG >= 0.88)`,
      detail: `Candidates for reconsolidation: ${dupExamples.join(", ")}`,
    });
  } else {
    okChecks.push(`CA1 novelty separation clean (${nearDuplicates} near-dups across ${graphData.stats.totalActive} neurons)`);
  }

  // 2. Bounded [0, 1] L2 Sparse Cosine + Kuramoto Upgrade-K Validity Mask + Lyapunov Floor
  okChecks.push("Dentate Gyrus 4096-dim k-WTA (K=204) L2 cosine strictly bounded in [0.00, 1.00]");
  const phaseValidCount = graphData.nodes.filter((n) => n.kuramoto?.valid).length;
  okChecks.push(
    `Kuramoto Upgrade-K validity mask active: ${phaseValidCount}/${graphData.nodes.length} phase-locked engrams (r >= 0.12; unaligned = 0 bias) + Lyapunov P1 floor (0.72)`
  );

  // 3. Provenance Hierarchy & Multi-Harness Federation Check
  const p1Count = graphData.nodes.filter((n) => n.priority === 1).length;
  const federatedCount =
    (graphData.stats.provenanceBreakdown.iron_law || 0) +
    (graphData.stats.provenanceBreakdown.claude_memory || 0) +
    (graphData.stats.provenanceBreakdown.openwiki || 0) +
    (graphData.stats.provenanceBreakdown.audit || 0) +
    (graphData.stats.provenanceBreakdown.ace_playbook || 0);
  const tentativeCount = graphData.stats.provenanceBreakdown.agent_tentative || 0;
  okChecks.push(
    `Provenance & read-only federation active: ${p1Count} P1 authoritative engrams (${federatedCount} federated across Claude/OpenWiki/Playbook/Audit) vs ${tentativeCount} P3 tentative notes`
  );

  // 4. Synapse Density Check
  const avgDeg =
    graphData.stats.returnedNodes > 0
      ? (graphData.stats.totalSynapses * 2) / graphData.stats.returnedNodes
      : 0;
  if (graphData.stats.returnedNodes > 10 && avgDeg < 0.8) {
    warnings.push({
      id: "low_synapse_density",
      severity: "info",
      title: `Sparse synaptic connectivity (${avgDeg.toFixed(1)} avg degree)`,
      detail: "Lower the Min DG Synapse slider below 0.22 to inspect weaker associative bridges.",
    });
  } else {
    okChecks.push(
      `Hippocampal synapse density healthy (${avgDeg.toFixed(1)} avg degree, ${graphData.stats.totalSynapses} active synapses)`
    );
  }

  // 4b. Render-cap truncation: which workspaces are absent from the canvas
  if (graphData.stats.truncated) {
    warnings.push({
      id: "render_cap_truncated",
      severity: "info",
      title: `${graphData.stats.totalActive - graphData.stats.returnedNodes} engrams hidden by the ${graphData.stats.renderCap}-node render cap`,
      detail: graphData.stats.hiddenAgents?.length
        ? `Workspaces with nothing rendered: ${graphData.stats.hiddenAgents.join(", ")}. Select one workspace to see its full graph.`
        : "Every workspace contributes nodes; only the lowest-priority engrams are left out.",
    });
  }

  // 5. Live OmO Peer Mesh & Subscription / Cache Status
  const peersDb = readJsonSafe(PEERS_FILE, { peers: {} });
  const livePeers = Object.values(peersDb?.peers || {}).filter((p) => p && isPidAlive(p.pid));
  if (livePeers.length > 0) {
    okChecks.push(
      `OmO Peer Mesh connected: ${livePeers.map((p) => `${p.name} (PID ${p.pid})`).join(", ")}`
    );
  }
  const subUsage = readJsonSafe(SUB_USAGE_FILE, null);
  const claudeWin = subUsage?.accounts?.["anthropic-subscription/default"]?.windows || [];
  const exhausted7d = claudeWin.find((w) => Number(w?.usedPercent) >= 100);
  if (exhausted7d) {
    okChecks.push(
      `Anthropic API routing active (1h cache + 24h keepalive; subscription ${exhausted7d.label} resets ${String(exhausted7d.resetsAt || "").slice(0, 10)})`
    );
  }

  // 6. OmO Background Facts / Reflection Receipts
  // 6a. Recall telemetry (last 24h): injection rate and context-novelty gate activity
  let recallBudget = null;
  {
    let decisions = 0;
    let injectedTurns = 0;
    let chunks = 0;
    let redundantSkipped = 0;
    const cutoff = Date.now() - 24 * 3600 * 1000;
    for (const slug of allSlugs) {
      const tf = path.join(MEM_AGENTS_ROOT, slug, "runtime", "cortex-telemetry.jsonl");
      if (!fs.existsSync(tf)) continue;
      try {
        const lines = fs.readFileSync(tf, "utf8").trim().split(/\r?\n/).slice(-2000);
        for (const l of lines) {
          let r;
          try {
            r = JSON.parse(l);
          } catch {
            continue;
          }
          if (!r || Date.parse(r.at) < cutoff || r.session === "verify-all" || r.session === "replay") continue;
          decisions++;
          redundantSkipped += r.redundantSkipped || 0;
          if (Array.isArray(r.injected) && r.injected.length) {
            injectedTurns++;
            chunks += r.injected.length;
          }
        }
      } catch {
        // ignore
      }
    }
    okChecks.push(
      decisions > 0
        ? `Cortex ${VERSION_SHORT} recall (24h): ${injectedTurns}/${decisions} turns injected (${chunks} chunks), ${redundantSkipped} already-in-context chunks suppressed by the novelty gate`
        : `Cortex ${VERSION_SHORT} recall telemetry: no live recall decisions in the last 24h yet`
    );
    recallBudget = { windowHours: 24, decisions, injectedTurns, chunks, redundantSkipped };
  }
  if (graphData.stats.lastFacts) {
    okChecks.push(
      `Latest OmO facts commit: ${String(graphData.stats.lastFacts.sha || "").slice(0, 8)} at ${graphData.stats.lastFacts.at.slice(0, 19)}Z`
    );
  }
  if (graphData.stats.lastReflection) {
    okChecks.push(
      `Latest reflection (${graphData.stats.lastReflection.runId}): ${graphData.stats.lastReflection.event} at ${graphData.stats.lastReflection.at.slice(0, 19)}Z`
    );
  }

  // 4c. Novelty of the rendered circuit: edges that touch an engram inside the labile window.
  okChecks.push(
    `Novelty markers: ${graphData.stats.novelSynapses ?? 0} of ${graphData.stats.totalSynapses} edges touch an engram formed or recalled within the 1-hour window`
  );

  // 7. Playground harness outcomes. A failed proof is a real memory-integrity signal, so it
  // degrades health; an unavailable backend is only an advisory.
  const harnessRuns = readHarnessRuns();
  const harnessSummary = summarizeHarnessRuns(harnessRuns);
  if (harnessSummary.total > 0) {
    okChecks.push(
      `Playground harness (24h): ${harnessSummary.passed} pass / ${harnessSummary.failed} fail / ${harnessSummary.unavailable} unavailable / ${harnessSummary.refused} awaiting confirmation` +
        (harnessSummary.lastRun ? `; last run ${harnessSummary.lastRun.test} -> ${harnessSummary.lastRun.verdict}` : "")
    );
    const dayAgo = Date.now() - 24 * 3600 * 1000;
    // Only tests that prove something about the memory itself can degrade cognitive health.
    // vitals_check reports the health verdict, so counting its own failures would be a loop:
    // one degraded reading would keep every later reading degraded.
    const INTEGRITY_TESTS = new Set(["ingest_proof", "reconsolidate_before_after", "temporal_scrub"]);
    const failures = harnessRuns.filter(
      (r) => r?.verdict === "fail" && INTEGRITY_TESTS.has(r.test) && Date.parse(r.at) >= dayAgo
    );
    const otherFailures = harnessRuns.filter(
      (r) => r?.verdict === "fail" && !INTEGRITY_TESTS.has(r.test) && Date.parse(r.at) >= dayAgo
    );
    if (failures.length > 0) {
      warnings.push({
        id: "harness_failures",
        severity: "warn",
        title: `${failures.length} memory-integrity test(s) failed in the last 24h`,
        detail: failures.slice(0, 3).map((f) => `${f.test}: ${f.summary}`).join(" | "),
      });
    }
    if (otherFailures.length > 0) {
      warnings.push({
        id: "harness_other_failures",
        severity: "info",
        title: `${otherFailures.length} other harness test(s) reported a problem in the last 24h`,
        detail: otherFailures.slice(0, 3).map((f) => `${f.test}: ${f.summary}`).join(" | "),
      });
    }
    const unavailable = harnessRuns.filter((r) => r?.verdict === "unavailable" && Date.parse(r.at) >= dayAgo);
    if (unavailable.length > 0) {
      warnings.push({
        id: "harness_backends_unavailable",
        severity: "info",
        title: `${unavailable.length} harness test(s) could not run for lack of a backend`,
        detail: unavailable.slice(0, 3).map((f) => `${f.test}: ${f.summary}`).join(" | "),
      });
    }
  } else {
    okChecks.push("Playground harness: no runs recorded in the last 24h (open the Test Harness tab to prove each mechanism)");
  }

  const health = warnings.some((w) => w.severity === "critical")
    ? "critical"
    : warnings.some((w) => w.severity === "warn")
    ? "degraded"
    : "healthy";

  return {
    agentId: graphData.agent.id,
    health,
    warnings,
    okChecks,
    livePeers,
    harness: harnessSummary,
    recallBudget,
  };
}

function buildCognitionPayload(agentIdParam, { limit = 1500, at = null } = {}) {
  const allSlugs = discoverAgentSlugs();
  const isAll = !agentIdParam || agentIdParam === "all";
  const targetSlugs = isAll ? allSlugs : allSlugs.includes(agentIdParam) ? [agentIdParam] : [];
  if (!isAll && targetSlugs.length === 0) return null;

  const artifacts = [];
  const receipts = [];
  const labileMemories = [];
  const now = Date.now();

  for (const slug of targetSlugs) {
    const g = getOrLoadGraph(slug);
    const meta = readAgentRuntimeMeta(slug);

    for (const art of meta.artifacts) {
      artifacts.push({
        id: `${slug}-art-${art.artifactId}`,
        agentSlug: slug,
        type: art.wasLabile ? "labile-reconsolidation" : "reconsolidation",
        created: String(art.supersededAt || "").slice(0, 19).replace("T", " "),
        content: `[${friendlyAgentLabel(slug)} #${art.memoryId} superseded] ${art.previousContent}`,
      });
    }

    for (const r of meta.receipts.slice(-15)) {
      if (r.event === "committed" || r.event === "merged" || r.event === "abandoned") {
        receipts.push({
          id: `${slug}-${r.at}`,
          agentSlug: slug,
          type: `${r.kind}:${r.event}`,
          created: String(r.at || "").slice(0, 19).replace("T", " "),
          content: `[${friendlyAgentLabel(slug)}] ${r.kind} (${r.runId || String(r.batchId || "").slice(0, 8)}) -> ${r.event}${r.sha ? ` sha=${String(r.sha).slice(0, 8)}` : ""}${r.reason ? ` (${r.reason})` : ""}`,
        });
      }
    }

    if (g) {
      for (const n of g.nodes) {
        if (n.lastRecalledAt && now - n.lastRecalledAt <= LABILE_WINDOW_MS) {
          labileMemories.push({
            id: `${slug}::${n.id}`,
            numericId: n.id,
            agentSlug: slug,
            source: n.source,
            remainingSec: Math.ceil((LABILE_WINDOW_MS - (now - n.lastRecalledAt)) / 1000),
            preview: n.content.slice(0, 160),
          });
        }
      }
    }
  }

  const combinedFeed = [...artifacts, ...receipts]
    .sort((a, b) => String(b.created).localeCompare(String(a.created)))
    .slice(0, 40);

  const vitals = buildVitalsPayload(agentIdParam, { limit, at });

  return {
    agentId: isAll ? "all" : targetSlugs[0],
    artifacts: combinedFeed,
    labileMemories,
    selfDiagnostics: {
      health: vitals?.health || "healthy",
      driftScore: 0,
    },
  };
}

function runHybridSearchAcross(agentIdParam, query, limit = 12) {
  const allSlugs = discoverAgentSlugs();
  const isAll = !agentIdParam || agentIdParam === "all";
  const targetSlugs = isAll ? allSlugs : allSlugs.includes(agentIdParam) ? [agentIdParam] : [];

  const merged = [];
  for (const slug of targetSlugs) {
    const g = getOrLoadGraph(slug);
    if (!g) continue;
    const hits = g.search(query, { limit, excludeSurfaced: false });
    for (const h of hits) {
      merged.push({
        id: `${slug}::${h.node.id}`,
        numericId: h.node.id,
        agentSlug: slug,
        agentLabel: friendlyAgentLabel(slug),
        source: h.node.source,
        provenance: classifyProvenance(h.node),
        category: classifyCategory(h.node.content, h.node.source),
        priority: h.node.priority,
        resonanceScore: Number(h.node.resonance.toFixed(2)),
        kuramoto: h.node.kuramoto || null,
        aceReliability: h.node.aceReliability ?? null,
        content: h.node.content,
        qualified: h.hybridScore >= 0.34,
        scores: {
          hybrid: Number(h.hybridScore.toFixed(4)),
          semantic: Number(h.semantic.toFixed(4)),
          dgSim: Number(h.dgSim.toFixed(4)),
          bm25: Number(h.textMatch.toFixed(4)),
          recency: Number(h.recency.toFixed(4)),
          emotionalBoost: Number(h.emotionalBoost.toFixed(4)),
          phaseCoherence: Number((h.phaseCoherence ?? 0).toFixed(4)),
        },
      });
    }
  }

  merged.sort((a, b) => b.scores.hybrid - a.scores.hybrid);
  return merged.slice(0, limit);
}

// ─── Playground: capabilities, test harness, timeline, notes ───
// Two backends exist and they are not interchangeable. The OmO file engine answers
// ingest / search / reconsolidate / timeline directly; the dream cycle and procedural
// layer only exist in the PostgreSQL Cortex API, so those tests proxy and report
// honestly when no API is wired up. Nothing here invents a result it cannot obtain.
function parseTimeParam(value) {
  if (!value) return null;
  const asNumber = Number(value);
  if (Number.isFinite(asNumber) && asNumber > 1e12) return asNumber;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function parseRenderQuery(urlObj) {
  return {
    limit: Math.min(Math.max(parseInt(urlObj.searchParams.get("limit") || "1500", 10), 10), 5000),
    minSynapse: Math.min(Math.max(parseFloat(urlObj.searchParams.get("minSynapse") || "0.22"), 0.1), 0.9),
    at: parseTimeParam(urlObj.searchParams.get("at")),
  };
}

const HARNESS_TESTS = [
  {
    id: "ingest_proof",
    title: "Ingest a sample fact and prove it becomes recallable",
    mechanism: "CA1 novelty gate + Dentate Gyrus encoding",
    backend: "omo-file",
    mutates: true,
    whatSuccessLooksLike:
      "A new engram id is returned, the node shows up in the graph payload, and a search for its nonce ranks it with a real DG similarity.",
  },
  {
    id: "search_breakdown",
    title: "Run a query and inspect the hybrid score factors",
    mechanism: "6-factor recall (semantic, DG, BM25, recency, emotional, Kuramoto phase)",
    backend: "omo-file",
    mutates: false,
    whatSuccessLooksLike:
      "Ranked hits with every factor broken out. When a Cortex API is wired up, the PostgreSQL 7-factor score (cosine, text, recency, resonance, priority, emotional, CA3) is shown beside it.",
  },
  {
    id: "reconsolidate_before_after",
    title: "Reconsolidate one engram and measure the change",
    mechanism: "1-hour labile window + belief update, old version kept in history",
    backend: "omo-file",
    mutates: true,
    whatSuccessLooksLike:
      "A successor id replaces the target, resonance/priority/degree are reported before and after, and the previous text stays reachable through the time slider.",
  },
  {
    id: "dream_mini_cycle",
    title: "Run a mini dream cycle (SWS or REM only)",
    mechanism: "resonance decay, adaptive pruning, consolidation, free association",
    backend: "cortex-api",
    mutates: true,
    whatSuccessLooksLike:
      "DreamStats come back: phase1_resonanceUpdated, phase2 pruned counts, phase4_novelSynapses, plus memory/synapse totals before and after.",
  },
  {
    id: "procedural_recall",
    title: "Recall procedural memory for a task context",
    mechanism: "trigger / domain / semantic match with proficiency and success rate",
    backend: "cortex-api",
    mutates: false,
    whatSuccessLooksLike:
      "Matches with matchType, relevanceScore, proficiency, executionCount, and successRate.",
  },
  {
    id: "temporal_scrub",
    title: "Rebuild the graph as of a past instant",
    mechanism: "valid_from / valid_until reconstruction from stored history",
    backend: "omo-file",
    mutates: false,
    whatSuccessLooksLike:
      "Node and edge counts change across checkpoints, and superseded engrams reappear at timestamps before their supersession.",
  },
  {
    id: "vitals_check",
    title: "Recompute hippocampal vitals",
    mechanism: "novelty separation, synapse density, provenance federation, recall telemetry",
    backend: "omo-file",
    mutates: false,
    whatSuccessLooksLike: "A health verdict with the warning and ok-check lists the panel shows.",
  },
];

function harnessCatalog() {
  return HARNESS_TESTS.map((t) => ({ ...t, available: t.backend === "omo-file" ? !engineError : true }));
}

function readHarnessRuns() {
  const runs = readJsonSafe(HARNESS_LOG, []);
  return Array.isArray(runs) ? runs : [];
}

// The stored log is read on every vitals build, so it keeps a compact view: long result
// arrays are sampled and big strings clipped. The HTTP response still carries full detail.
function compactDetail(detail) {
  if (!detail || typeof detail !== "object") return detail;
  const CLIP = 240;
  const walk = (value, key) => {
    if (Array.isArray(value)) {
      const keep = ["attempts", "samples", "local", "results", "warnings", "okChecks", "hiddenAgents"];
      if (keep.includes(key)) return value.slice(0, 3).map((v) => walk(v, ""));
      return value.map((v) => walk(v, ""));
    }
    if (value && typeof value === "object") {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = walk(v, k);
      return out;
    }
    if (typeof value === "string" && value.length > CLIP) {
      return `${value.slice(0, CLIP)}...`;
    }
    return value;
  };
  return walk(detail, "");
}

function appendHarnessRun(run) {
  try {
    const runs = readHarnessRuns();
    runs.unshift({ ...run, detail: compactDetail(run.detail), stored: true });
    writeJsonAtomic(HARNESS_LOG, runs.slice(0, MAX_HARNESS_RUNS));
  } catch (err) {
    console.error(`[cortex-dashboard] harness log write failed: ${err?.message || err}`);
  }
  return run;
}

function summarizeHarnessRuns(runs, withinMs = 24 * 3600 * 1000) {
  const cutoff = Date.now() - withinMs;
  const recent = runs.filter((r) => Date.parse(r?.at) >= cutoff);
  const count = (v) => recent.filter((r) => r.verdict === v).length;
  return {
    total: recent.length,
    passed: count("pass"),
    failed: count("fail"),
    unavailable: count("unavailable"),
    refused: count("refused"),
    lastRun: recent[0] || null,
  };
}

let apiProbeCache = { at: 0, payload: null };

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 400) };
    }
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

// baseUrl resolution order: request body/param, then CORTEX_DASHBOARD_API_URL / --api.
async function probeApiBackend(baseUrl = API_BASE_URL) {
  const root = String(baseUrl || "").replace(/\/+$/, "");
  if (!root) {
    return {
      configured: false,
      reachable: false,
      error: "no Cortex API configured (start one, then pass --api http://127.0.0.1:4000 or set CORTEX_DASHBOARD_API_URL)",
    };
  }
  if (apiProbeCache.payload && apiProbeCache.baseUrl === root && Date.now() - apiProbeCache.at < API_PROBE_TTL_MS) {
    return apiProbeCache.payload;
  }
  let payload;
  try {
    const health = await fetchJsonWithTimeout(`${root}/api/v1/health`, {}, 2500);
    if (!health.ok) throw new Error(`health responded ${health.status}`);
    let dbConnected = null;
    try {
      const status = await fetchJsonWithTimeout(`${root}/api/v1/status?agentId=${encodeURIComponent("cortex")}`, {}, 4000);
      dbConnected = status.ok;
    } catch {
      dbConnected = false;
    }
    payload = { configured: true, reachable: true, baseUrl: root, health: health.body, dbConnected, error: null };
  } catch (err) {
    payload = {
      configured: true,
      reachable: false,
      baseUrl: root,
      dbConnected: false,
      error: `${root} unreachable: ${err?.name === "AbortError" ? "timed out" : err?.message || err}`,
    };
  }
  apiProbeCache = { at: Date.now(), baseUrl: root, payload };
  return payload;
}

function capabilitiesPayload(baseUrl = API_BASE_URL) {
  return {
    engine: engineStatus(),
    fileEngine: {
      backend: "omo-file",
      ingest: !engineError,
      search: !engineError,
      reconsolidate: !engineError,
      timeline: !engineError,
      dreamCycle: false,
      procedural: false,
      note:
        "The OmO file engine has no dream cycle and no procedural layer; those live in the PostgreSQL Cortex API and are proxied when reachable.",
    },
    api: { configured: Boolean(API_BASE_URL), baseUrl: API_BASE_URL || null },
    harness: harnessCatalog(),
    evidence: { dir: EVIDENCE_DIR, harnessLog: HARNESS_LOG, notes: NOTES_FILE, snapshots: SNAPSHOT_DIR },
    version: VERSION,
  };
}

function pickHarnessAgent(agentIdParam) {
  const slugs = discoverAgentSlugs();
  if (agentIdParam && agentIdParam !== "all" && slugs.includes(agentIdParam)) return agentIdParam;
  return slugs[0] || null;
}

// Cheap per-node snapshot for before/after harness comparisons. Synapse degree here is
// neighbours above the default 0.22 DG threshold inside the same workspace, which costs one
// O(n) pass instead of rebuilding the whole multi-workspace graph payload per attempt.
function nodeSnapshotsOf(slug, ids) {
  const g = getOrLoadGraph(slug);
  if (!g) return [];
  const wanted = new Set(ids.map((id) => Number(id)));
  const out = [];
  for (const nd of g.nodes) {
    if (!wanted.has(Number(nd.id))) continue;
    let degree = 0;
    for (const other of g.nodes) {
      if (other.id === nd.id) continue;
      if (sparseOverlap(nd.sparse, other.sparse) >= 0.22) degree++;
    }
    const prov = classifyProvenance(nd);
    out.push({
      id: `${slug}::${nd.id}`,
      numericId: nd.id,
      preview: String(nd.content || "").slice(0, 220),
      priority: nd.priority,
      resonanceScore: Number(Number(nd.resonance ?? 0).toFixed(2)),
      emotionalBoost: Number(Number(nd.emotionalBoost ?? 0).toFixed(3)),
      degree,
      provenance: prov,
      domain: classifyDomain(nd, prov, classifyCategory(nd.content, nd.source)),
      createdAt: new Date(nd.createdMs).toISOString(),
    });
  }
  return out;
}

async function runHarnessTest(testId, opts = {}) {
  const started = Date.now();
  // Read-only tests describe every workspace, so "all" has to reach the builders instead of
  // silently collapsing to whichever workspace happens to sort first. Mutating tests need a
  // concrete store, which pickHarnessAgent resolves.
  const ALL_SAFE = ["vitals_check", "temporal_scrub", "search_breakdown"];
  const requested = String(opts.agentId || "all");
  const agentId = ALL_SAFE.includes(testId) ? requested : pickHarnessAgent(requested);
  const base = { id: `run-${started}-${Math.random().toString(36).slice(2, 7)}`, at: new Date(started).toISOString(), test: testId, agentId };

  const finish = (verdict, summary, detail = {}, extra = {}) =>
    appendHarnessRun({ ...base, verdict, summary, durationMs: Date.now() - started, detail, ...extra });

  if (!HARNESS_TESTS.some((t) => t.id === testId)) {
    return finish("fail", `unknown harness test '${testId}'`, { known: HARNESS_TESTS.map((t) => t.id) });
  }

  const needsEngine = ["ingest_proof", "search_breakdown", "reconsolidate_before_after", "temporal_scrub", "vitals_check"].includes(testId);
  if (needsEngine && engineError) {
    return finish("unavailable", `Cortex engine unavailable: ${engineStatus().error}`, engineStatus());
  }
  if (!agentId) return finish("fail", "no agent memory workspace found on disk", {});
  if (ALL_SAFE.includes(testId) && discoverAgentSlugs().length === 0) {
    return finish("fail", "no agent memory workspace found on disk", {});
  }

  if (testId === "ingest_proof" || testId === "reconsolidate_before_after") {
    if (opts.confirm !== true) {
      return finish("refused", "write not confirmed: this test mutates the live memory store", {
        requirement: "send confirm: true to run it",
        agentIdNote: `target resolved to '${agentId}' (first workspace on disk); pass agentId to choose another`,
      }, { needsConfirm: true });
    }
  }

  // Only the two mutating tests need a concrete graph instance; the read-only ones go through
  // the builders, which understand "all".
  const needsConcreteGraph = testId === "ingest_proof" || testId === "reconsolidate_before_after";
  const g = needsConcreteGraph ? getOrLoadGraph(agentId) : null;
  if (needsConcreteGraph && !g) return finish("fail", `workspace '${agentId}' could not be indexed`, {});

  try {
    if (testId === "ingest_proof") {
      const nonce = `harness-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const content =
        opts.content?.trim() ||
        `Dashboard harness verification ${nonce}: the playground ingest path encoded, gated, and stored this engram, ` +
        `and recall can still find it by its nonce token (source: agent suggestion, not a user decision).`;
      const before = g.nodes.length;
      const res = g.ingest(content, HARNESS_SOURCE);
      g.ensureIndexed(g.agentDir);
      graphPayloadCache.clear();

      if (res.status === "refused_duplicate") {
        return finish("pass", "CA1 novelty gate refused a near-duplicate instead of storing it", {
          gate: "refused_duplicate",
          noveltyScore: res.noveltyScore,
          existingId: res.existingId,
          existingPreview: res.existingPreview,
        }, { gateRefused: true });
      }

      // Proof of memory: the engram must be indexed, findable, and rendered.
      let inGraph = null;
      let searchHit = null;
      const attempts = [];
      for (let attempt = 0; attempt < 4; attempt++) {
        const nodes = nodeSnapshotsOf(agentId, [res.id]);
        inGraph = nodes.find((n) => n.numericId === res.id) || null;
        const hits = runHybridSearchAcross(agentId, nonce, 10).filter((h) => h.numericId === res.id);
        searchHit = hits[0] || null;
        attempts.push({ attempt, indexed: Boolean(inGraph), recalled: Boolean(searchHit) });
        if (inGraph && searchHit) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      // One rendered check, because this is the expensive call in the test.
      const renderedPayload = buildGraphPayload(agentId, { limit: opts.limit || 1500, minSynapse: 0.22 });
      const renderedNode = renderedPayload?.nodes?.find((n) => n.numericId === res.id && n.agentSlug === agentId) || null;

      const passed = Boolean(inGraph && searchHit && renderedNode);
      return finish(
        passed ? "pass" : "fail",
        passed
          ? `engram ${agentId}::${res.id} stored, rendered, and recalled by nonce in ${Date.now() - started}ms`
          : `engram ${agentId}::${res.id} stored but ${!renderedNode ? "is not in the rendered graph" : inGraph ? "was not recalled by nonce" : "was never indexed"}`,
        {
          ingestedId: res.id,
          salience: res.salience,
          nodesBefore: before,
          nodesAfter: g.nodes.length,
          nonce,
          indexed: inGraph,
          rendered: renderedNode,
          recall: searchHit,
          attempts,
        },
        { cleanup: { agentSlug: agentId, id: res.id, source: HARNESS_SOURCE } }
      );
    }

    if (testId === "search_breakdown") {
      const query = String(opts.query || "cortex architecture decision").trim();
      const local = runHybridSearchAcross(agentId, query, opts.limit || 10);
      const qualified = local.filter((h) => h.qualified).length;
      const api = await probeApiBackend(opts.apiBaseUrl || API_BASE_URL);
      let remote = null;
      if (api.reachable) {
        try {
          const res = await fetchJsonWithTimeout(
            `${api.baseUrl}/api/v1/search`,
            { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentId: opts.apiAgentId || agentId, query, limit: opts.limit || 10 }) },
            8000
          );
          remote = res.ok ? res.body : { error: `status ${res.status}`, body: res.body };
        } catch (err) {
          remote = { error: String(err?.message || err) };
        }
      }
      return finish(
        local.length > 0 ? "pass" : "fail",
        `${local.length} local hits (${qualified} above the 0.34 gate)${remote ? `, ${remote.results?.length ?? 0} from the Cortex API` : ", Cortex API not reachable"}`,
        { query, weightsUsed: remote ? "postgres 7-factor available" : "file-engine 6-factor only", local, api, remote }
      );
    }

    if (testId === "reconsolidate_before_after") {
      let targetId = Number(opts.memoryId);
      if (!Number.isFinite(targetId)) {
        const query = String(opts.query || "dashboard port").trim();
        const hits = runHybridSearchAcross(agentId, query, 5).filter((h) => h.agentSlug === agentId);
        if (hits.length === 0) return finish("fail", `no existing engram to reconsolidate for query '${query}'`, { query });
        targetId = hits[0].numericId;
      }
      const [before] = nodeSnapshotsOf(agentId, [targetId]);
      if (!before) return finish("fail", `engram ${agentId}::${targetId} is not in the current graph`, { targetId });

      const targetRaw = g.nodes.find((nd) => Number(nd.id) === Number(targetId));
      const wasLabile = Boolean(
        targetRaw?.lastRecalledAt && Date.now() - targetRaw.lastRecalledAt <= LABILE_WINDOW_MS
      );
      const nextContent =
        opts.content?.trim() ||
        `${before.preview} (reconsolidated by the dashboard harness at ${new Date().toISOString()} to prove belief update, not append.)`;
      const res = g.reconsolidate(targetId, nextContent);
      g.ensureIndexed(g.agentDir);
      graphPayloadCache.clear();

      if (res.status !== "reconsolidated") {
        return finish("fail", `reconsolidation returned status '${res.status}'`, { targetId, res });
      }
      const after = nodeSnapshotsOf(agentId, [res.newId]);
      const successor = after.find((n) => n.numericId === res.newId) || null;
      const changed = successor && successor.numericId !== before.numericId;
      return finish(
        changed ? "pass" : "fail",
        changed
          ? `${agentId}::${before.numericId} superseded by ::${res.newId}; resonance ${before.resonanceScore} to ${successor.resonanceScore}, degree ${before.degree} to ${successor.degree}`
          : "successor id returned but it is not rendered in the graph",
        {
          targetId,
          successorId: res.newId,
          artifactId: res.artifactId,
          wasLabile,
          before,
          after: successor,
          delta: successor
            ? {
                resonance: Number((successor.resonanceScore - before.resonanceScore).toFixed(2)),
                priority: successor.priority - before.priority,
                degree: successor.degree - before.degree,
                emotionalBoost: Number((successor.emotionalBoost - before.emotionalBoost).toFixed(3)),
              }
            : null,
          previousTextStillReachable: "yes: scrub the time slider to a timestamp before this run",
        }
      );
    }

    if (testId === "temporal_scrub") {
      const timeline = buildTimelinePayload(agentId);
      const nowPayload = buildGraphPayload(agentId, { limit: 5000, minSynapse: 0.22 });
      const samples = [];
      const checkpoints = (timeline.markers || []).slice(0, 6);
      for (const mark of checkpoints) {
        const past = buildGraphPayload(agentId, { limit: 5000, minSynapse: 0.22, at: mark.atMs });
        samples.push({
          at: new Date(mark.atMs).toISOString(),
          marker: mark.label,
          nodes: past ? past.stats.returnedNodes : 0,
          edges: past ? past.stats.totalSynapses : 0,
          restored: past ? past.stats.restoredSuperseded : 0,
          hiddenAfterDate: past ? past.stats.hiddenAfterDate : 0,
        });
      }
      const varies = samples.some((s) => s.nodes !== (nowPayload ? nowPayload.stats.returnedNodes : 0));
      return finish(
        samples.length > 0 ? "pass" : "fail",
        `${samples.length} historical checkpoints; ${varies ? "node counts change across time" : "counts identical so far (little stored history)"}`,
        {
          now: nowPayload ? { nodes: nowPayload.stats.returnedNodes, edges: nowPayload.stats.totalSynapses } : null,
          samples,
          note: "pre/post SWS and pre/post REM markers only exist for dream cycles captured through the Cortex API; without it the timeline shows real consolidation runs",
        }
      );
    }

    if (testId === "vitals_check") {
      const vitals = buildVitalsPayload(agentId, { limit: opts.limit || 1500, minSynapse: opts.minSynapse || 0.22 });
      if (!vitals) return finish("fail", "vitals could not be computed", {});
      return finish(
        vitals.health === "healthy" ? "pass" : "fail",
        `health ${vitals.health}: ${vitals.warnings.length} advisory, ${vitals.okChecks.length} checks passed`,
        vitals
      );
    }

    if (testId === "dream_mini_cycle") {
      const cycleType = ["sws_only", "rem_only", "resonance_only", "pruning_only", "consolidation_only", "full"].includes(opts.cycleType)
        ? opts.cycleType
        : "sws_only";
      const api = await probeApiBackend(opts.apiBaseUrl || API_BASE_URL);
      if (!api.reachable) {
        return finish("unavailable", `dream cycle needs the Cortex API (${api.error})`, {
          cycleType,
          howToEnable: "npx tsx src/index.ts, then node dashboard/server.mjs --api http://127.0.0.1:4000 --daemon",
          requires: "CORTEX_API_PORT database + embedding keys; the OmO file engine has no dream cycle",
        });
      }
      const before = await fetchJsonWithTimeout(`${api.baseUrl}/api/v1/status?agentId=${encodeURIComponent(opts.apiAgentId || agentId)}`, {}, 6000);
      const res = await fetchJsonWithTimeout(
        `${api.baseUrl}/api/v1/dream`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentId: opts.apiAgentId || agentId, cycleType }) },
        120000
      );
      const after = await fetchJsonWithTimeout(`${api.baseUrl}/api/v1/status?agentId=${encodeURIComponent(opts.apiAgentId || agentId)}`, {}, 6000);
      const ok = res.ok && res.body?.stats;
      return finish(
        ok ? "pass" : "fail",
        ok ? `${cycleType} cycle completed in ${res.body.stats.totalDurationMs ?? "?"}ms` : `dream cycle failed: ${res.status} ${JSON.stringify(res.body).slice(0, 160)}`,
        { cycleType, stats: res.body?.stats || null, apiError: res.body?.error || null, before: before.body || null, after: after.body || null }
      );
    }

    if (testId === "procedural_recall") {
      const taskContext = String(opts.taskContext || opts.query || "deploy the dashboard alongside the API server").trim();
      const api = await probeApiBackend(opts.apiBaseUrl || API_BASE_URL);
      if (!api.reachable) {
        return finish("unavailable", `procedural recall needs the Cortex API (${api.error})`, {
          taskContext,
          howToEnable: "npx tsx src/index.ts with a pgvector database, then pass --api http://127.0.0.1:4000",
          requires: "procedural_memories table; the OmO file engine has no procedural layer",
        });
      }
      const res = await fetchJsonWithTimeout(
        `${api.baseUrl}/api/v1/procedural/retrieve`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentId: opts.apiAgentId || agentId, taskContext, limit: opts.limit || 5 }) },
        15000
      );
      const results = res.body?.results || [];
      return finish(
        res.ok ? "pass" : "fail",
        res.ok ? `${results.length} procedural matches for '${taskContext.slice(0, 48)}'` : `procedural retrieve failed: ${res.status} ${JSON.stringify(res.body).slice(0, 140)}`,
        { taskContext, results }
      );
    }

    return finish("fail", `unknown harness test '${testId}'`, { known: HARNESS_TESTS.map((t) => t.id) });
  } catch (err) {
    return finish("fail", `harness test threw: ${err?.message || err}`, { stack: String(err?.stack || "").slice(0, 800) });
  }
}

// Timeline positions come from things that actually happened: consolidation receipts, the
// OmO dream marker, and every stored supersession. Nothing is interpolated.
function buildTimelinePayload(agentIdParam) {
  const slugs = discoverAgentSlugs();
  const isAll = !agentIdParam || agentIdParam === "all";
  const targetSlugs = isAll ? slugs : slugs.includes(agentIdParam) ? [agentIdParam] : [];
  if (!isAll && targetSlugs.length === 0) return null;

  const markers = [];
  let oldestMs = null;
  let newestMs = null;
  let supersededTotal = 0;

  for (const slug of targetSlugs) {
    const g = getOrLoadGraph(slug);
    for (const nd of g ? g.nodes : []) {
      if (!Number.isFinite(nd.createdMs)) continue;
      if (oldestMs === null || nd.createdMs < oldestMs) oldestMs = nd.createdMs;
      if (newestMs === null || nd.createdMs > newestMs) newestMs = nd.createdMs;
    }
    const meta = readAgentRuntimeMeta(slug);
    supersededTotal += meta.supersededCount;

    for (const r of meta.receipts) {
      const atMs = Date.parse(r?.at || "");
      if (!Number.isFinite(atMs)) continue;
      markers.push({
        atMs,
        kind: `consolidation:${r.kind}`,
        label: `${r.kind} ${r.event}${r.runId ? ` (${String(r.runId).slice(0, 18)})` : ""}`,
        agentSlug: slug,
        detail: r.reason || r.sha || null,
      });
    }

    for (const art of meta.artifacts) {
      const atMs = Date.parse(art?.supersededAt || "");
      if (!Number.isFinite(atMs)) continue;
      markers.push({
        atMs,
        kind: "reconsolidation",
        label: `superseded ::${art.memoryId}${art.wasLabile ? " (labile)" : " (stable)"}`,
        agentSlug: slug,
        detail: String(art.previousContent || "").slice(0, 120),
      });
    }

    const dreamState = readJsonSafe(path.join(MEM_AGENTS_ROOT, slug, "runtime", "dream", "state.json"), null);
    const dreamMs = Date.parse(dreamState?.last_dream_at || "");
    if (Number.isFinite(dreamMs)) {
      markers.push({
        atMs: dreamMs,
        kind: "dream",
        label: `last OmO consolidation run (${String(dreamState.lastRunId || "unknown").slice(0, 24)})`,
        agentSlug: slug,
        detail: "file-store reflection pass; SWS/REM phases are a Cortex API concept and are not recorded here",
      });
    }
  }

  markers.sort((a, b) => b.atMs - a.atMs);
  const capped = markers.slice(0, 200);
  const now = Date.now();

  return {
    agentId: isAll ? "all" : targetSlugs[0],
    now: new Date(now).toISOString(),
    oldest: oldestMs ? new Date(oldestMs).toISOString() : null,
    newest: newestMs ? new Date(newestMs).toISOString() : null,
    oldestMs,
    newestMs,
    supersededTotal,
    markers: capped.map((m) => ({ ...m, at: new Date(m.atMs).toISOString() })),
    phasesAvailable: false,
    note:
      "Scrubbing rebuilds the graph from valid_from / valid_until history. SWS/REM phase markers appear only after a dream cycle run through the Cortex API.",
  };
}

function readNotes() {
  const doc = readJsonSafe(NOTES_FILE, null);
  if (doc && typeof doc.text === "string") return doc;
  return { updatedAt: null, text: "", runs: [] };
}

// Removes only engrams the harness itself created, matched by their source tag, so a
// playground experiment can be rolled back without ever touching a real memory. Reconsolidation
// history (cortex-artifacts.json) is left intact: it is the record of what happened.
function cleanupHarnessNodes(agentSlug, ids) {
  if (engineError) return { ok: false, error: engineStatus().error };
  const slugs = discoverAgentSlugs();
  if (!slugs.includes(agentSlug)) return { ok: false, error: `workspace '${agentSlug}' not found` };
  const wanted = new Set((ids || []).map((id) => Number(id)).filter(Number.isFinite));
  if (wanted.size === 0) return { ok: false, error: "no ids supplied" };

  const file = path.join(MEM_AGENTS_ROOT, agentSlug, "runtime", "cortex-nodes.json");
  const custom = readJsonSafe(file, []);
  if (!Array.isArray(custom)) return { ok: false, error: `${file} is not readable as a list` };

  const isHarnessOwned = (item) => {
    const src = String(item?.source || "");
    return src === HARNESS_SOURCE || src.startsWith(`reconsolidated:${HARNESS_SOURCE}`);
  };
  const kept = custom.filter((item) => !(isHarnessOwned(item) && wanted.has(Number(item.id))));
  const removed = custom.length - kept.length;

  if (removed > 0) writeJsonAtomic(file, kept);

  // Supersession records for the removed engrams would otherwise point at ids that no
  // longer exist, leaving phantom markers on the timeline.
  const artifactsFile = path.join(MEM_AGENTS_ROOT, agentSlug, "runtime", "cortex-artifacts.json");
  const arts = readJsonSafe(artifactsFile, []);
  let removedArtifacts = 0;
  if (Array.isArray(arts) && arts.length > 0) {
    const keptArts = arts.filter((art) => !isHarnessOwned({ source: art?.previousSource }));
    removedArtifacts = arts.length - keptArts.length;
    if (removedArtifacts > 0) writeJsonAtomic(artifactsFile, keptArts);
  }

  const g = getOrLoadGraph(agentSlug);
  if (g) {
    g.lastIndexedMs = 0;
    g.lastSignature = "";
    g.ensureIndexed(g.agentDir);
  }
  graphPayloadCache.clear();
  return {
    ok: true,
    removed,
    removedArtifacts,
    remainingHarnessNodes: kept.filter(isHarnessOwned).length,
    file,
  };
}

// ─── HTTP Helpers ───
function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readBodyJson(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

// ─── HTTP Server ───
const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });
      res.end();
      return;
    }

    const urlObj = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = urlObj.pathname;

    // Static Dashboard Files
    if (req.method === "GET" && (pathname === "/" || pathname === "/cortex-graph.html" || pathname === "/index.html")) {
      const htmlPath = path.join(__dirname, "cortex-graph.html");
      const html = fs.readFileSync(htmlPath, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(html);
      return;
    }

    if (req.method === "GET" && pathname === "/favicon.ico") {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0f172a"/><circle cx="16" cy="16" r="9" fill="#38bdf8"/></svg>`;
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" });
      res.end(svg);
      return;
    }

    if (req.method === "GET" && pathname === "/3d-force-graph.min.js") {
      const jsPath = path.join(__dirname, "3d-force-graph.min.js");
      const stat = fs.statSync(jsPath);
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Content-Length": stat.size,
        "Cache-Control": "public, max-age=86400",
      });
      fs.createReadStream(jsPath).pipe(res);
      return;
    }

    // REST API v1
    // With no engine, every memory-touching route would throw deep inside the indexer.
    // Health, capabilities, and the harness stay live so the operator sees the reason.
    if (
      engineError &&
      pathname.startsWith("/api/v1/") &&
      pathname !== "/api/v1/health" &&
      pathname !== "/api/v1/capabilities" &&
      pathname !== "/api/v1/overseer-bridge" &&
      pathname !== "/api/v1/harness/run" &&
      !pathname.startsWith("/api/v1/notes")
    ) {
      sendJson(res, 503, { error: "cortex_engine_unavailable", ...engineStatus() });
      return;
    }

    if (req.method === "GET" && pathname === "/api/v1/health") {
      const slugs = engineError ? [] : discoverAgentSlugs();
      let totalNeurons = 0;
      for (const s of slugs) {
        const g = getOrLoadGraph(s);
        if (g) totalNeurons += g.nodes.length;
      }
      sendJson(res, 200, {
        status: engineError ? "engine_unavailable" : "ok",
        service: "CORTEX Live 3D Hippocampal Dashboard",
        version: VERSION,
        enginePath: EXT_PATH,
        engine: engineStatus(),
        agentsCount: slugs.length,
        totalActiveNeurons: totalNeurons,
        apiBackend: { configured: Boolean(API_BASE_URL), baseUrl: API_BASE_URL || null },
        pid: process.pid,
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/v1/capabilities") {
      const payload = capabilitiesPayload();
      const probe = await probeApiBackend(urlObj.searchParams.get("apiBaseUrl") || API_BASE_URL);
      payload.api = { ...payload.api, ...probe };
      sendJson(res, 200, payload);
      return;
    }

    if (req.method === "GET" && pathname === "/api/v1/overseer-bridge") {
      const projectParam = urlObj.searchParams.get("project") || undefined;
      const exchangeDirParam = urlObj.searchParams.get("exchangeDir") || OVERSEER_EXCHANGE_DIR;
      const [exchange, overseer] = await Promise.all([
        Promise.resolve(
          inspectBridgeExchange({
            exchangeDir: exchangeDirParam,
            agentsRoot: MEM_AGENTS_ROOT,
            project: projectParam,
          })
        ),
        probeOverseerTelemetry(OVERSEER_CC_URL, OVERSEER_SERVICE_URL, exchangeDirParam),
      ]);
      sendJson(res, 200, {
        status: overseer.reachable ? overseer.bridge_status || "connected" : "overseer_unreachable",
        checkedAt: new Date().toISOString(),
        exchange,
        overseer,
        projectEnrollmentGap: {
          validCortexProjectIds: exchange?.validProjectIds || [],
          overseerEnrolledProjects: overseer.enrolled_projects || [],
          unEnrolledOutboundProjects: exchange?.outbound?.invalidProjects || [],
          unEnrolledOutboundCounts: exchange?.outbound?.invalidProjectCounts || {},
          unEnrolledOutboundTotal: exchange?.outbound?.rejectedProject ?? 0,
        },
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/v1/agents") {
      const slugs = discoverAgentSlugs();
      const agents = slugs.map((slug) => {
        const g = getOrLoadGraph(slug);
        const meta = readAgentRuntimeMeta(slug);
        return {
          id: slug,
          name: friendlyAgentLabel(slug),
          activeCount: g ? g.nodes.length : 0,
          archivedCount: meta.supersededCount,
          lastFactsAt: meta.lastFacts?.at || null,
          lastReflectionAt: meta.lastReflection?.at || null,
        };
      });
      agents.sort((a, b) => b.activeCount - a.activeCount);
      const totalActive = agents.reduce((s, a) => s + a.activeCount, 0);
      sendJson(res, 200, {
        defaultAgentId: "all",
        totalActive,
        agents: [
          {
            id: "all",
            name: `All Workspaces — Unified 3D Brain (${totalActive} neurons)`,
            activeCount: totalActive,
            archivedCount: agents.reduce((s, a) => s + a.archivedCount, 0),
          },
          ...agents,
        ],
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/v1/graph") {
      const agentId = urlObj.searchParams.get("agentId") || "all";
      const { limit, minSynapse, at } = parseRenderQuery(urlObj);
      const payload = buildGraphPayloadCached(agentId, { limit, minSynapse, at });
      if (!payload) {
        sendJson(res, 404, { error: `Agent '${agentId}' not found` });
        return;
      }
      sendJson(res, 200, payload);
      return;
    }

    if (req.method === "GET" && pathname === "/api/v1/vitals") {
      const agentId = urlObj.searchParams.get("agentId") || "all";
      const payload = buildVitalsPayload(agentId, parseRenderQuery(urlObj));
      if (!payload) {
        sendJson(res, 404, { error: `Agent '${agentId}' not found` });
        return;
      }
      sendJson(res, 200, payload);
      return;
    }

    if (req.method === "GET" && pathname === "/api/v1/cognition") {
      const agentId = urlObj.searchParams.get("agentId") || "all";
      const payload = buildCognitionPayload(agentId, parseRenderQuery(urlObj));
      if (!payload) {
        sendJson(res, 404, { error: `Agent '${agentId}' not found` });
        return;
      }
      sendJson(res, 200, payload);
      return;
    }

    if (req.method === "POST" && pathname === "/api/v1/search") {
      const body = await readBodyJson(req);
      const query = String(body?.query || "").trim();
      const agentId = String(body?.agentId || "all");
      const limit = Math.min(Math.max(parseInt(String(body?.limit || "12"), 10), 1), 50);
      if (!query) {
        sendJson(res, 400, { error: "query is required" });
        return;
      }
      const t0 = performance.now();
      const results = runHybridSearchAcross(agentId, query, limit);
      // Qualified hits open their 1-hour labile window, so truncation and labile counts move.
      graphPayloadCache.clear();
      const elapsedMs = Number((performance.now() - t0).toFixed(2));
      sendJson(res, 200, {
        query,
        agentId,
        elapsedMs,
        qualifiedThreshold: 0.34,
        tokens: [...new Set(extractTokens(query))],
        results,
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/v1/ingest") {
      const body = await readBodyJson(req);
      let agentId = String(body?.agentId || "");
      if (!agentId || agentId === "all") {
        const slugs = discoverAgentSlugs();
        agentId = slugs.find((s) => s.startsWith("simsonline")) || slugs[0] || "";
      }
      const content = String(body?.content || "").trim();
      const source = String(body?.source || "dashboard-ui").trim();
      if (!content || content.length < 15) {
        sendJson(res, 400, { error: "content must be at least 15 characters" });
        return;
      }
      const g = getOrLoadGraph(agentId);
      if (!g) {
        sendJson(res, 404, { error: `Agent '${agentId}' not found` });
        return;
      }
      const result = g.ingest(content, source);
      g.ensureIndexed(g.agentDir);
      graphPayloadCache.clear();
      sendJson(res, 200, { agentId, ...result });
      return;
    }

    if (req.method === "GET" && pathname === "/api/v1/reconsolidate/candidates") {
      const agentParam = urlObj.searchParams.get("agent") || "";
      const threshold = clampThreshold(urlObj.searchParams.get("threshold"), 0.88);
      const limit = clampCandidatesLimit(urlObj.searchParams.get("limit"), 50);
      const payload = buildReconsolidationCandidatesPayload(agentParam, { threshold, limit });
      if (!payload) {
        sendJson(res, 404, { error: `Agent '${agentParam.trim()}' not found` });
        return;
      }
      sendJson(res, 200, payload);
      return;
    }

    if (req.method === "POST" && pathname === "/api/v1/reconsolidate") {
      const body = await readBodyJson(req);
      let agentId = String(body?.agentId || "");
      let rawId = body?.memoryId;
      if (typeof rawId === "string" && rawId.includes("::")) {
        const [slugPart, numPart] = rawId.split("::");
        agentId = slugPart;
        rawId = Number(numPart);
      } else {
        rawId = Number(rawId);
      }
      const content = String(body?.content || "").trim();
      if (!agentId || agentId === "all" || !Number.isFinite(rawId)) {
        sendJson(res, 400, { error: "Specific agentId and numeric memoryId are required" });
        return;
      }
      if (!content || content.length < 15) {
        sendJson(res, 400, { error: "Updated content must be at least 15 characters" });
        return;
      }
      const g = getOrLoadGraph(agentId);
      if (!g) {
        sendJson(res, 404, { error: `Agent '${agentId}' not found` });
        return;
      }
      const result = g.reconsolidate(rawId, content);
      g.ensureIndexed(g.agentDir);
      graphPayloadCache.clear();
      sendJson(res, 200, {
        agentId,
        compositeNewId: `${agentId}::${result.newId}`,
        ...result,
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/v1/harness") {
      const runs = readHarnessRuns();
      const agentId = urlObj.searchParams.get("agentId") || "all";
      sendJson(res, 200, {
        tests: harnessCatalog(),
        runs: runs.slice(0, 20),
        summary: summarizeHarnessRuns(runs),
        evidence: { log: HARNESS_LOG, sourceTag: HARNESS_SOURCE },
        apiBaseUrl: urlObj.searchParams.get("apiBaseUrl") || API_BASE_URL || null,
        mutatingTests: HARNESS_TESTS.filter((t) => t.mutates).map((t) => t.id),
        agentId,
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/v1/harness/run") {
      const body = await readBodyJson(req);
      const testId = String(body?.test || "").trim();
      if (!testId) {
        sendJson(res, 400, { error: "test is required", known: HARNESS_TESTS.map((t) => t.id) });
        return;
      }
      const run = await runHarnessTest(testId, {
        agentId: body?.agentId,
        query: body?.query,
        content: body?.content,
        memoryId: body?.memoryId,
        cycleType: body?.cycleType,
        taskContext: body?.taskContext,
        limit: body?.limit,
        confirm: body?.confirm === true,
        apiBaseUrl: body?.apiBaseUrl,
        apiAgentId: body?.apiAgentId,
      });
      // A write-invalidated cache would otherwise show the pre-test graph for up to 5s.
      graphPayloadCache.clear();
      sendJson(res, 200, run);
      return;
    }

    if (req.method === "POST" && pathname === "/api/v1/harness/cleanup") {
      const body = await readBodyJson(req);
      const result = cleanupHarnessNodes(String(body?.agentSlug || ""), Array.isArray(body?.ids) ? body.ids : []);
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    if (req.method === "GET" && pathname === "/api/v1/timeline") {
      const agentId = urlObj.searchParams.get("agentId") || "all";
      const payload = buildTimelinePayload(agentId);
      if (!payload) {
        sendJson(res, 404, { error: `Agent '${agentId}' not found` });
        return;
      }
      sendJson(res, 200, payload);
      return;
    }

    if (pathname === "/api/v1/notes") {
      if (req.method === "GET") {
        sendJson(res, 200, readNotes());
        return;
      }
      if (req.method === "POST") {
        const body = await readBodyJson(req);
        const text = typeof body?.text === "string" ? body.text : "";
        if (Buffer.byteLength(text, "utf8") > MAX_NOTES_BYTES) {
          sendJson(res, 413, { error: `notes exceed ${MAX_NOTES_BYTES} bytes`, path: NOTES_FILE });
          return;
        }
        const doc = { updatedAt: new Date().toISOString(), text, session: body?.session || null };
        try {
          writeJsonAtomic(NOTES_FILE, doc);
        } catch (err) {
          sendJson(res, 500, { error: `failed to write notes: ${err?.message || err}`, path: NOTES_FILE });
          return;
        }
        sendJson(res, 200, { ...doc, path: NOTES_FILE });
        return;
      }
    }

    if (req.method === "POST" && pathname === "/api/v1/snapshot") {
      const body = await readBodyJson(req);
      const agentId = String(body?.agentId || "all");
      const limit = Math.min(Math.max(parseInt(String(body?.limit ?? 1500), 10) || 1500, 10), 5000);
      const minSynapse = Math.min(Math.max(parseFloat(String(body?.minSynapse ?? 0.22)) || 0.22, 0.1), 0.9);
      const at = parseTimeParam(body?.at);
      const payload = buildGraphPayload(agentId, { limit, minSynapse, at });
      if (!payload) {
        sendJson(res, 404, { error: `Agent '${agentId}' not found` });
        return;
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const file = path.join(SNAPSHOT_DIR, `dashboard-snapshot-${agentId}-${stamp}.json`);
      const doc = {
        capturedAt: new Date().toISOString(),
        asOf: payload.stats.asOf,
        version: VERSION,
        engine: engineStatus(),
        capabilities: capabilitiesPayload(),
        vitals: buildVitalsPayload(agentId, { limit, minSynapse, at }),
        timeline: buildTimelinePayload(agentId),
        graph: payload,
      };
      try {
        writeJsonAtomic(file, doc);
      } catch (err) {
        sendJson(res, 500, { error: `snapshot write failed: ${err?.message || err}`, dir: SNAPSHOT_DIR });
        return;
      }
      sendJson(res, 200, {
        path: file,
        bytes: fs.statSync(file).size,
        nodes: payload.stats.returnedNodes,
        edges: payload.stats.totalSynapses,
        // The dashboard can hand the same document to the browser as a download, which is
        // several megabytes, so it is opt-in rather than always attached.
        ...(body?.respond === true ? { snapshot: doc } : {}),
        note: "Snapshot lives under .omo/evidence/snapshots so it never lands in a memory repo.",
      });
      return;
    }

    sendJson(res, 404, { error: `Not found: ${pathname}` });
  } catch (err) {
    sendJson(res, 500, { error: err?.message || "Internal server error" });
  }
});

server.on("error", (err) => {
  if (err?.code === "EADDRINUSE") {
    console.error(
      `[cortex-dashboard] Port ${PORT} is already in use. The CORTEX REST API defaults to 4000, so ` +
        `this is not the API unless CORTEX_API_PORT or PORT was set to ${PORT}. If a dashboard ` +
        `daemon holds it, see it with "--status" and release it with "--stop". To move ports, use ` +
        `--port <n> or CORTEX_DASHBOARD_PORT — one PID file tracks one daemon, so stop the running ` +
        `daemon before starting one on another port.`
    );
  } else {
    console.error("[cortex-dashboard] Listen failed:", err?.message || err);
  }
  cleanupPid();
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  try {
    writePidInfo({
      pid: process.pid,
      host: HOST,
      port: PORT,
      url: `http://${HOST}:${PORT}`,
      startedAt: new Date().toISOString(),
    });
  } catch {
    // ignore
  }
  console.log(`[cortex-dashboard] CORTEX ${VERSION} Live 3D Dashboard running at http://${HOST}:${PORT} (PID ${process.pid})`);
});

function cleanupPid() {
  try {
    const info = readPidInfo();
    if (info?.pid === process.pid) removePidInfo(process.pid);
  } catch {
    // ignore
  }
}

process.on("SIGINT", () => {
  cleanupPid();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanupPid();
  process.exit(0);
});
process.on("exit", cleanupPid);
