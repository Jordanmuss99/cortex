#!/usr/bin/env node
/**
 * Cortex <-> Overseer JSONL Exchange CLI & Read-Only Bridge Inspector.
 *
 * Defaults strictly to `--dry-run` (read-only). Pass `--apply` explicitly to write
 * `<exchange-dir>/cortex-export.jsonl` atomically from active OmO Cortex nodes.
 *
 * Matches `src/sync/overseer-bridge.ts` and `Tools/overseer/crates/ov-memory/src/cortex_sync.rs`
 * schema and boundary guards (P1-P3 only, echo-loop suppression, secret/credential blocking).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_EXPORT_FILENAME = "overseer-export.jsonl";
export const DEFAULT_IMPORT_FILENAME = "cortex-export.jsonl";

export const BRIDGE_SECRET_PATTERNS = new RegExp(
  [
    "ghp_[A-Za-z0-9]{20,}",
    "github_pat_[A-Za-z0-9_]{20,}",
    "\\bsk-[A-Za-z0-9_-]{20,}",
    "AIza[0-9A-Za-z_-]{30,}",
    "xox[bap]-[A-Za-z0-9-]{10,}",
    "-----BEGIN [A-Z ]*PRIVATE KEY-----",
    "lin_(?:api|oauth)_[A-Za-z0-9]{20,}",
    "ya29\\.[0-9A-Za-z_-]{20,}",
    "\\bAKIA[0-9A-Z]{16}\\b",
    "eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*",
    "glpat-[A-Za-z0-9_-]{20,}",
    "\\bhf_[A-Za-z0-9]{30,}",
    "\\bbot\\d+:[A-Za-z0-9_-]{20,}",
  ].join("|"),
);

export const CREDENTIAL_FILENAMES = new Set([
  "secrets.toml",
  "auth.json",
  "opencode.json",
  ".env",
  ".env.local",
  "credentials.json",
  "token.json",
]);

const CONTENT_CREDENTIAL_REGEX =
  /(?:^|[\s/\\'"`])(secrets\.toml|auth\.json|opencode\.json|\.env(?:\.[A-Za-z0-9_-]+)?|[A-Za-z0-9_.-]+\.key)(?:$|[\s'"`,;:)\]])/i;

export function namesCredentialFile(raw) {
  if (!raw || typeof raw !== "string") return false;
  const cleaned = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^['"`]+|['"`]+$/g, "");
  if (!cleaned) return false;
  const tokens = cleaned.split(/[\s,;()[\]{}"'`]+/).filter(Boolean);
  for (const tok of [cleaned, ...tokens]) {
    const base = (tok.split("/").pop() ?? tok).split(":").pop()?.toLowerCase() ?? "";
    if (!base) continue;
    if (CREDENTIAL_FILENAMES.has(base)) return true;
    if (base.startsWith(".env.")) return true;
    if (base.length > 4 && base.endsWith(".key")) return true;
  }
  return false;
}

export function containsSecretPayload(input) {
  if (!input) return false;
  if (typeof input === "string") {
    return BRIDGE_SECRET_PATTERNS.test(input) || namesCredentialFile(input);
  }
  const fields = [
    input.content,
    input.summary,
    input.source,
    input.worktree?.root,
    input.worktree?.branch,
    input.worktree?.revision,
  ];
  for (const field of fields) {
    if (typeof field === "string" && BRIDGE_SECRET_PATTERNS.test(field)) return true;
  }
  if (namesCredentialFile(input.source) || namesCredentialFile(input.worktree?.root)) {
    return true;
  }
  if (typeof input.content === "string" && CONTENT_CREDENTIAL_REGEX.test(input.content)) {
    return true;
  }
  for (const ent of Array.isArray(input.entities) ? input.entities : []) {
    if (BRIDGE_SECRET_PATTERNS.test(String(ent)) || namesCredentialFile(String(ent))) return true;
  }
  const tags = [
    ...(Array.isArray(input.tags) ? input.tags : []),
    ...(Array.isArray(input.semantic_tags) ? input.semantic_tags : []),
  ];
  for (const tag of tags) {
    if (BRIDGE_SECRET_PATTERNS.test(String(tag)) || namesCredentialFile(String(tag))) return true;
  }
  return false;
}

export function computeContentSha(content) {
  const normalized = String(content).trim().replace(/\s+/g, " ").toLowerCase();
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

function toIso(value) {
  if (value == null || value === "") return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

function hasAlwaysFollow(tags = []) {
  return Array.isArray(tags) && tags.some((t) => String(t).trim().toLowerCase() === "always_follow");
}

function isCortexProvenance(provenance, tags = []) {
  const lower = String(provenance || "").trim().toLowerCase();
  if (lower === "cortex" || lower.startsWith("cortex:")) return true;
  return (
    Array.isArray(tags) &&
    tags.some((t) => {
      const tl = String(t).trim().toLowerCase();
      return tl === "provenance:cortex" || tl.startsWith("provenance:cortex:");
    })
  );
}

function isOverseerProvenance(provenance, source, tags = []) {
  const lower = String(provenance || "").trim().toLowerCase();
  if (lower === "overseer" || lower.startsWith("overseer:")) return true;
  const srcLower = String(source || "").trim().toLowerCase();
  if (srcLower.startsWith("overseer:")) return true;
  return (
    Array.isArray(tags) &&
    tags.some((t) => {
      const tl = String(t).trim().toLowerCase();
      return tl === "provenance:overseer" || tl.startsWith("provenance:overseer:");
    })
  );
}

export function parseJsonl(text) {
  const records = [];
  let invalidJson = 0;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        records.push(parsed);
      } else {
        invalidJson++;
      }
    } catch {
      invalidJson++;
    }
  }
  return { records, invalidJson };
}

export function serializeJsonl(records) {
  if (!records || records.length === 0) return "";
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

function defaultExchangeDir() {
  if (process.env.CORTEX_OVERSEER_EXCHANGE_DIR) {
    return path.resolve(process.env.CORTEX_OVERSEER_EXCHANGE_DIR);
  }
  return path.resolve(__dirname, "..", "..", "overseer", "cortex-exchange");
}

function defaultAgentsRoot() {
  if (process.env.CORTEX_OMO_AGENTS_ROOT) {
    return path.resolve(process.env.CORTEX_OMO_AGENTS_ROOT);
  }
  return path.join(os.homedir(), ".omo", "memory", "agents");
}

function writeFileAtomic(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx" });
    fs.renameSync(tmpPath, targetPath);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

const OMO_AGENT_PROJECT_MAP = {
  "lucid-salk": "deadlock-ai",
  "deadlock-ai": "deadlock-ai",
  simsonline: "simsonline",
  "spaces-project-tracker": "spaces-project-tracker",
  tools: "tooling",
  overseer: "tooling",
  cortex: "tooling",
};

export function inferProjectFromAgentSlug(slug) {
  const base = String(slug || "")
    .trim()
    .replace(/-[0-9a-f]{8}$/i, "")
    .toLowerCase();
  if (!base) return null;
  if (Object.hasOwn(OMO_AGENT_PROJECT_MAP, base)) {
    return OMO_AGENT_PROJECT_MAP[base];
  }
  return base;
}

export function buildOutboundRecord(slug, node, { project, nowIso } = {}) {
  const content = String(node.content || "").trim();
  const rawTags = Array.isArray(node.tags)
    ? node.tags.map(String)
    : Array.isArray(node.semantic_tags)
      ? node.semantic_tags.map(String)
      : [];
  const projectTag = rawTags.find((t) => t.startsWith("project:"));
  const resolvedProject =
    String(project || "").trim() ||
    (projectTag ? projectTag.slice("project:".length).trim() : "") ||
    (typeof node.project === "string" && node.project.trim() ? node.project.trim() : "") ||
    inferProjectFromAgentSlug(slug) ||
    "overseer";
  const publicTags = rawTags.filter(
    (t) =>
      !t.startsWith("provenance:") &&
      !t.startsWith("project:") &&
      !t.startsWith("external_id:") &&
      !t.startsWith("content_sha:"),
  );

  const priorityNum = Number(node.priority ?? 2);
  const priority = Math.min(3, Math.max(1, Math.trunc(Number.isFinite(priorityNum) ? priorityNum : 2)));
  const rawResonance = Number(node.resonance ?? node.resonance_score ?? 5.0);
  const norm = Number(
    Math.min(1.0, Math.max(0.05, (Number.isFinite(rawResonance) ? rawResonance : 5.0) / 10.0)).toFixed(4),
  );
  const sha = computeContentSha(content);
  const nodeId = node.id != null ? String(node.id) : sha.slice(0, 12);
  const createdAt = toIso(node.createdMs ?? node.created_at) || nowIso || new Date().toISOString();

  const record = {
    project: resolvedProject,
    agent: slug,
    provenance: "cortex",
    cortex_id: nodeId,
    external_id: `cortex:omo:${slug}:${nodeId}`,
    content,
    content_sha: sha,
    source: node.source ? String(node.source) : `cortex:omo:${slug}/${nodeId}`,
    source_type: node.source_type ? String(node.source_type) : "note",
    chunk_index: Number.isInteger(node.chunk_index) ? node.chunk_index : 0,
    priority,
    resonance: norm,
    confidence: norm,
    entities: Array.isArray(node.entities) ? node.entities.map(String) : [],
    tags: publicTags,
    status: "active",
    created_at: createdAt,
  };
  const validFrom = toIso(node.valid_from);
  if (validFrom) record.valid_from = validFrom;
  if (typeof node.summary === "string" && node.summary.trim()) {
    record.summary = node.summary.trim();
  }
  return record;
}

function inspectInboundExchange(exportFilePath, projectFilter) {
  const exists = fs.existsSync(exportFilePath);
  const result = {
    path: exportFilePath,
    exists,
    read: 0,
    eligible: 0,
    swarmEpisodes: 0,
    skippedEcho: 0,
    rejectedPriority: 0,
    rejectedSecret: 0,
    skippedProjectFilter: 0,
    invalidJson: 0,
    projects: [],
    agents: [],
  };
  if (!exists) return result;

  const text = fs.readFileSync(exportFilePath, "utf8");
  const { records, invalidJson } = parseJsonl(text);
  result.invalidJson = invalidJson;
  result.read = records.length;

  const projects = new Set();
  const agents = new Set();
  for (const rec of records) {
    const tags = [
      ...(Array.isArray(rec.tags) ? rec.tags : []),
      ...(Array.isArray(rec.semantic_tags) ? rec.semantic_tags : []),
    ];
    if (isCortexProvenance(rec.provenance, tags)) {
      result.skippedEcho++;
      continue;
    }
    const priority = Number(rec.priority ?? 2);
    if (!Number.isFinite(priority) || priority <= 0 || priority >= 4 || hasAlwaysFollow(tags)) {
      result.rejectedPriority++;
      continue;
    }
    if (typeof rec.content !== "string" || !rec.content.trim() || containsSecretPayload(rec)) {
      result.rejectedSecret++;
      continue;
    }
    const recProject = String(rec.project || "").trim() || "overseer";
    if (projectFilter && recProject !== projectFilter) {
      result.skippedProjectFilter++;
      continue;
    }
    result.eligible++;
    if (rec.source_type === "swarm_episode") result.swarmEpisodes++;
    projects.add(recProject);
    const agent = String(rec.agent || rec.agent_id || "").trim();
    if (agent) agents.add(agent);
  }
  result.projects = Array.from(projects).sort();
  result.agents = Array.from(agents).sort();
  return result;
}

function collectOutboundOmONodes({ agentsRoot, agentFilter, project, limit }) {
  const rootExists = fs.existsSync(agentsRoot);
  const summary = {
    agentsRoot,
    rootExists,
    agentsScanned: 0,
    nodesScanned: 0,
    eligible: 0,
    skippedSuperseded: 0,
    skippedEmpty: 0,
    skippedEcho: 0,
    rejectedPriority: 0,
    rejectedSecret: 0,
    truncatedByLimit: false,
    unreadableFiles: [],
    agentsWithEligible: [],
    byProject: {},
    records: [],
  };
  if (!rootExists) return summary;

  const dirs = fs
    .readdirSync(agentsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const seenContentSha = new Set();
  const nowIso = new Date().toISOString();

  for (const slug of dirs) {
    if (agentFilter && agentFilter !== "all" && slug !== agentFilter) continue;
    const runtimeDir = path.join(agentsRoot, slug, "runtime");
    const nodesPath = path.join(runtimeDir, "cortex-nodes.json");
    if (!fs.existsSync(nodesPath)) continue;

    summary.agentsScanned++;
    let nodes;
    try {
      nodes = JSON.parse(fs.readFileSync(nodesPath, "utf8"));
      if (!Array.isArray(nodes)) throw new Error("not an array");
    } catch (err) {
      summary.unreadableFiles.push(`${slug}: ${err.message}`);
      continue;
    }

    const supersededIds = new Set();
    const artifactsPath = path.join(runtimeDir, "cortex-artifacts.json");
    if (fs.existsSync(artifactsPath)) {
      try {
        const artifacts = JSON.parse(fs.readFileSync(artifactsPath, "utf8"));
        if (Array.isArray(artifacts)) {
          for (const a of artifacts) {
            if (a && a.memoryId != null) supersededIds.add(a.memoryId);
          }
        }
      } catch {
        // Ignore malformed optional artifacts metadata; status/valid_until still enforced.
      }
    }

    let agentEligible = 0;
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      summary.nodesScanned++;

      const status = String(node.status || "active").trim().toLowerCase();
      const validUntil = node.valid_until != null ? String(node.valid_until).trim() : "";
      if (status === "superseded" || (node.id != null && supersededIds.has(node.id)) || validUntil) {
        summary.skippedSuperseded++;
        continue;
      }

      const content = typeof node.content === "string" ? node.content.trim() : "";
      if (!content) {
        summary.skippedEmpty++;
        continue;
      }

      const tags = Array.isArray(node.tags)
        ? node.tags
        : Array.isArray(node.semantic_tags)
          ? node.semantic_tags
          : [];
      if (isOverseerProvenance(node.provenance, node.source, tags)) {
        summary.skippedEcho++;
        continue;
      }

      const priority = Number(node.priority ?? 2);
      if (!Number.isFinite(priority) || priority <= 0 || priority >= 4 || hasAlwaysFollow(tags)) {
        summary.rejectedPriority++;
        continue;
      }

      if (containsSecretPayload({ content, source: node.source, entities: node.entities, tags })) {
        summary.rejectedSecret++;
        continue;
      }

      const rec = buildOutboundRecord(slug, node, { project, nowIso });
      const dedupKey = `${slug}:${rec.content_sha}`;
      if (seenContentSha.has(dedupKey)) continue;
      seenContentSha.add(dedupKey);

      if (limit > 0 && summary.records.length >= limit) {
        summary.truncatedByLimit = true;
        break;
      }
      summary.records.push(rec);
      summary.byProject[rec.project] = (summary.byProject[rec.project] || 0) + 1;
      agentEligible++;
    }

    summary.eligible = summary.records.length;
    if (agentEligible > 0) {
      summary.agentsWithEligible.push({ agent: slug, eligible: agentEligible });
    }
    if (summary.truncatedByLimit) break;
  }

  return summary;
}

export function runBridgeExchange(options = {}) {
  const apply = Boolean(options.apply);
  const exchangeDir = path.resolve(options.exchangeDir || defaultExchangeDir());
  const agentsRoot = path.resolve(options.agentsRoot || defaultAgentsRoot());
  const exportFile = options.exportFile || DEFAULT_EXPORT_FILENAME;
  const importFile = options.importFile || DEFAULT_IMPORT_FILENAME;
  const projectFilter = typeof options.projectFilter === "string" ? options.projectFilter.trim() : "";
  const outboundProject =
    typeof options.project === "string" && options.project.trim() ? options.project.trim() : undefined;
  const agentFilter = typeof options.agent === "string" && options.agent.trim() ? options.agent.trim() : "all";
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 5000;

  const inboundPath = path.join(exchangeDir, exportFile);
  const outboundPath = path.join(exchangeDir, importFile);

  const inbound = inspectInboundExchange(inboundPath, projectFilter || null);
  const outboundDetail = collectOutboundOmONodes({
    agentsRoot,
    agentFilter,
    project: outboundProject,
    limit,
  });

  let wroteFile = false;
  let wroteBytes = 0;
  if (apply) {
    const jsonl = serializeJsonl(outboundDetail.records);
    writeFileAtomic(outboundPath, jsonl);
    wroteFile = true;
    wroteBytes = Buffer.byteLength(jsonl, "utf8");
  }

  const { records, ...outboundSummary } = outboundDetail;
  const result = {
    mode: apply ? "apply" : "dry_run",
    checkedAt: new Date().toISOString(),
    exchangeDir,
    exchangeDirExists: fs.existsSync(exchangeDir),
    inbound,
    outbound: {
      ...outboundSummary,
      targetPath: outboundPath,
      targetExists: fs.existsSync(outboundPath),
      wroteFile,
      wroteBytes,
      readyForApply: !apply && outboundSummary.eligible > 0,
    },
  };
  if (options.includeRecords) {
    result.records = records;
  }
  return result;
}

export function inspectBridgeExchange(options = {}) {
  return runBridgeExchange({ ...options, apply: false, includeRecords: false });
}

function parseCliArgs(argv) {
  const opts = { apply: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--dry-run") opts.apply = false;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--exchange-dir" && argv[i + 1]) opts.exchangeDir = argv[++i];
    else if (arg === "--agents-root" && argv[i + 1]) opts.agentsRoot = argv[++i];
    else if (arg === "--project" && argv[i + 1]) opts.project = argv[++i];
    else if (arg === "--agent" && argv[i + 1]) opts.agent = argv[++i];
    else if (arg === "--limit" && argv[i + 1]) opts.limit = parseInt(argv[++i], 10);
    else if (arg === "--help" || arg === "-h") opts.help = true;
  }
  return opts;
}

function printHumanSummary(report) {
  const lines = [
    `Cortex <-> Overseer JSONL Bridge (${report.mode})`,
    `Exchange dir : ${report.exchangeDir} (${report.exchangeDirExists ? "present" : "not created yet"})`,
    `Outbound OmO : scanned=${report.outbound.nodesScanned} across ${report.outbound.agentsScanned} agents -> eligible=${report.outbound.eligible} (superseded=${report.outbound.skippedSuperseded}, echo=${report.outbound.skippedEcho}, p0/p4=${report.outbound.rejectedPriority}, secret=${report.outbound.rejectedSecret})`,
    `Outbound file: ${report.outbound.targetPath} (${report.outbound.wroteFile ? `wrote ${report.outbound.wroteBytes} B` : report.outbound.targetExists ? "exists on disk (dry-run untouched)" : "not written (dry-run)"})`,
    `Inbound file : ${report.inbound.path} (${report.inbound.exists ? `read=${report.inbound.read}, eligible=${report.inbound.eligible}, swarm_episodes=${report.inbound.swarmEpisodes}, echo=${report.inbound.skippedEcho}, p0/p4=${report.inbound.rejectedPriority}, secret=${report.inbound.rejectedSecret}` : "not present yet"})`,
  ];
  console.log(lines.join("\n"));
}

const isDirectRun =
  typeof process.argv[1] === "string" &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "Usage: node scripts/overseer-bridge-cli.mjs [--dry-run|--apply] [--exchange-dir <path>] [--agents-root <path>] [--project <slug>] [--agent <slug>] [--limit <n>] [--json]",
    );
    process.exit(0);
  }
  const report = runBridgeExchange(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanSummary(report);
  }
}
