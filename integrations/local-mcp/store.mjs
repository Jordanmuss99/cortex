import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const extension = path.join(os.homedir(), ".omo", "agent", "extensions", "cortex-memory.js");
const { CortexLocalGraph, resolveAgentMemoryDir } = await import(pathToFileURL(extension).href);
const files = ["cortex-nodes.json", "cortex-artifacts.json"];
const journal = ".cortex-local-pending.json";
const legacyJournal = ".codex-cortex-pending.json";
const ingestSource = process.env.CORTEX_LOCAL_MCP_SOURCE?.trim() || "local-mcp";
const digest = (text) => crypto.createHash("sha256").update(text).digest("hex");
const fingerprint = (node) => digest(JSON.stringify([node.source, node.content]));

function readOptional(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function parse(name, text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON in ${name}`);
  }
}

function validate(name, text) {
  if (text === null) return;
  const value = parse(name, text);
  const contentKey = name === files[0] ? "content" : "previousContent";
  if (!Array.isArray(value) || !value.every(row => row && typeof row[contentKey] === "string")) {
    throw new Error(`Invalid OmO data in ${name}`);
  }
  if (name === files[0]) {
    const ids = value.filter(row => row.id != null).map(row => Number(row.id));
    if (ids.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length) {
      throw new Error(`Invalid OmO memory IDs in ${name}`);
    }
  }
}

function saveAtomic(file, text) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, text, { flag: "wx", flush: true });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// A killed process can leave a two-file reconsolidation half published.
// Replay only known file versions; external edits must survive recovery.
function finish(runtime, changes, journalFile = journal) {
  if (!changes || typeof changes !== "object" || !Object.keys(changes).length ||
      Object.keys(changes).some(name => !files.includes(name))) {
    throw new Error("Invalid Cortex recovery record");
  }
  const writes = [];
  for (const name of files) {
    if (!Object.hasOwn(changes, name)) continue;
    const { previous, next } = changes[name];
    if (typeof next !== "string") throw new Error("Invalid Cortex recovery record");
    validate(name, next);
    const file = path.join(runtime, name);
    const current = readOptional(file);
    if (current === next) continue;
    if ((current === null ? null : digest(current)) !== previous) {
      throw new Error(`Concurrent OmO edit in ${name}; Cortex recovery record retained`);
    }
    writes.push([file, next]);
  }
  for (const [file, next] of writes) saveAtomic(file, next);
  fs.unlinkSync(path.join(runtime, journalFile));
}

function edit(graph, method, args) {
  const runtime = path.join(graph.agentDir, "runtime");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-local-edit-"));
  const staged = path.join(scratch, "runtime");
  const originals = new Map();
  try {
    fs.mkdirSync(staged);
    for (const name of files) {
      const original = readOptional(path.join(runtime, name));
      validate(name, original);
      originals.set(name, original);
      if (original !== null) fs.writeFileSync(path.join(staged, name), original);
    }
    // Keep the actual graph and its novelty scores, stage only its file writes.
    graph.agentDir = scratch;
    const result = graph[method](...args);
    if (!["ingested", "reconsolidated"].includes(result.status)) return result;
    const changes = {};
    for (const [name, original] of originals) {
      const next = readOptional(path.join(staged, name));
      if (next === original) continue;
      validate(name, next);
      changes[name] = { previous: original === null ? null : digest(original), next };
    }
    fs.mkdirSync(runtime, { recursive: true });
    saveAtomic(path.join(runtime, journal), JSON.stringify(changes));
    finish(runtime, changes);
    return result;
  } finally {
    for (const name of files) fs.rmSync(path.join(staged, name), { force: true });
    if (fs.existsSync(staged)) fs.rmdirSync(staged);
    fs.rmdirSync(scratch);
  }
}

const recallTimes = new Map();

export function run(tool, args) {
  if (!path.isAbsolute(args.workspace) || !fs.statSync(args.workspace).isDirectory()) {
    throw new Error("An existing absolute workspace directory is required");
  }
  const workspace = fs.realpathSync(args.workspace);
  const resolved = resolveAgentMemoryDir(workspace);
  if (!resolved) throw new Error("No OmO Cortex namespace is mapped to this workspace");
  const dir = fs.realpathSync(resolved);
  const agents = fs.realpathSync(path.join(os.homedir(), ".omo", "memory", "agents"));
  if (path.relative(agents, path.dirname(dir)) !== "") throw new Error("Invalid OmO namespace");
  const runtime = path.join(dir, "runtime");
  if (fs.existsSync(runtime) && path.relative(runtime, fs.realpathSync(runtime)) !== "") {
    throw new Error("Unexpected OmO runtime link");
  }
  const identity = process.platform === "win32" ? dir.toLowerCase() : dir;
  // SQLite is used solely as a cross-process OS lock. Memory stays in native OmO files.
  const lock = new DatabaseSync(path.join(os.tmpdir(), `cortex-local-${digest(identity)}.lock.sqlite`));
  try {
    lock.exec("PRAGMA busy_timeout = 10000");
    lock.exec("BEGIN IMMEDIATE");
    for (const journalFile of [journal, legacyJournal]) {
      const pending = readOptional(path.join(runtime, journalFile));
      if (pending !== null) finish(runtime, parse(journalFile, pending), journalFile);
    }
    for (const name of files) validate(name, readOptional(path.join(runtime, name)));
    const graph = new CortexLocalGraph(dir);
    graph.ensureIndexed(workspace);
    const namespace = path.basename(dir);
    if (tool === "cortex_init" || tool === "cortex_self_check") {
      return { status: "ready", workspace, namespace, memoryDirectory: dir, indexedNodes: graph.nodes.length };
    }
    const recentKey = node => `${namespace}:${fingerprint(node)}`;
    const cutoff = Date.now() - 3600000;
    for (const [key, stamp] of recallTimes) if (stamp < cutoff) recallTimes.delete(key);
    if (tool === "cortex_search" || tool === "cortex_recall") {
      const hits = graph.search(args.query, { limit: args.limit ?? 5 });
      const memories = hits.filter(hit => hit.hybridScore > 0).map(({ node, hybridScore }) => {
        if (node.lastRecalledAt) recallTimes.set(recentKey(node), node.lastRecalledAt);
        return { id: node.id, fingerprint: fingerprint(node), source: node.source,
          content: node.content.slice(0, 2000), truncated: node.content.length > 2000, score: hybridScore };
      });
      return { namespace, memories };
    }
    if (tool === "cortex_ingest") return { namespace, ...edit(graph, "ingest", [args.content, ingestSource]) };
    if (tool === "cortex_reconsolidate") {
      const matches = graph.nodes.filter(node => node.id === args.id);
      if (matches.length !== 1 || fingerprint(matches[0]) !== args.fingerprint) {
        throw new Error("Memory changed or is missing; search again before reconsolidation");
      }
      const target = matches[0];
      target.lastRecalledAt = recallTimes.get(recentKey(target)) ?? target.lastRecalledAt;
      return { namespace, ...edit(graph, "reconsolidate", [args.id, args.content]) };
    }
    throw new Error("Unknown local Cortex tool");
  } finally {
    lock.close();
  }
}
