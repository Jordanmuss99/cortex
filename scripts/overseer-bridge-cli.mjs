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

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_EXPORT_FILENAME = "overseer-export.jsonl";
export const DEFAULT_IMPORT_FILENAME = "cortex-export.jsonl";
export const DEFAULT_INBOUND_STAGED_FILENAME = "overseer-inbound-staged.jsonl";

export const VALID_PROJECT_IDS = Object.freeze([
  "deadlock-ai",
  "simsonline",
  "spaces-project-tracker",
  "tooling",
]);
export const VALID_PROJECT_SET = new Set(VALID_PROJECT_IDS);
export const VALID_BRIDGE_MODES = Object.freeze(["both", "inbound", "outbound"]);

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

function isCortexProvenance(provenance, tags = [], source = "", externalId = "") {
  const lower = String(provenance || "").trim().toLowerCase();
  if (lower === "cortex" || lower.startsWith("cortex:")) return true;
  const srcLower = String(source || "").trim().toLowerCase();
  if (srcLower.startsWith("cortex:")) return true;
  const extLower = String(externalId || "").trim().toLowerCase();
  if (extLower.startsWith("cortex:")) return true;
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

const CORTEX_REPO_ROOT = path.resolve(__dirname, "..");

function defaultCortexStagingDir() {
  if (process.env.CORTEX_BRIDGE_STAGING_DIR) {
    return path.resolve(process.env.CORTEX_BRIDGE_STAGING_DIR);
  }
  return path.join(CORTEX_REPO_ROOT, ".omo", "evidence", "overseer-bridge");
}

function defaultOverseerRepoDir() {
  if (process.env.CORTEX_OVERSEER_REPO_DIR) {
    return path.resolve(process.env.CORTEX_OVERSEER_REPO_DIR);
  }
  const sibling = path.resolve(CORTEX_REPO_ROOT, "..", "overseer");
  if (fs.existsSync(path.join(sibling, "config", "memory.toml"))) {
    return sibling;
  }
  const workspaceFallback = path.join(os.homedir(), "Workspace", "Tools", "overseer");
  if (fs.existsSync(path.join(workspaceFallback, "config", "memory.toml"))) {
    return workspaceFallback;
  }
  return sibling;
}

function defaultServiceDataDir() {
  if (process.env.CORTEX_OVERSEER_SERVICE_DATA_DIR) {
    return path.resolve(process.env.CORTEX_OVERSEER_SERVICE_DATA_DIR);
  }
  return path.join(process.env.ProgramData || "C:\\ProgramData", "Overseer");
}

export function defaultSharedExchangeDir() {
  if (process.platform === "win32") {
    return path.resolve(process.env.PUBLIC || "C:\\Users\\Public", "overseer-cortex-exchange");
  }
  return path.resolve(__dirname, "..", "..", "overseer", "cortex-exchange");
}

export function defaultExchangeDir() {
  const envDir =
    typeof process.env.CORTEX_OVERSEER_EXCHANGE_DIR === "string"
      ? process.env.CORTEX_OVERSEER_EXCHANGE_DIR.trim()
      : "";
  if (envDir) {
    return path.resolve(envDir);
  }
  return defaultSharedExchangeDir();
}

function defaultAgentsRoot() {
  if (process.env.CORTEX_OMO_AGENTS_ROOT) {
    return path.resolve(process.env.CORTEX_OMO_AGENTS_ROOT);
  }
  return path.join(os.homedir(), ".omo", "memory", "agents");
}

function normalizeForCompare(p) {
  const resolved = path.resolve(String(p || ""));
  const slashed = resolved.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? slashed.toLowerCase() : slashed;
}

function isSubpath(parentDir, targetPath) {
  const parentNorm = normalizeForCompare(parentDir);
  const targetNorm = normalizeForCompare(targetPath);
  return targetNorm === parentNorm || targetNorm.startsWith(`${parentNorm}/`);
}

function isProgramDataOverseerPath(targetPath) {
  const raw = String(targetPath || "").replace(/\\/g, "/");
  if (/(?:^|\/|:)programdata\/overseer(?:\/|$)/i.test(raw)) return true;
  const svcDir = defaultServiceDataDir();
  if (isSubpath(svcDir, targetPath)) return true;
  const canonicalSvc = "C:\\ProgramData\\Overseer";
  return isSubpath(canonicalSvc, targetPath);
}

function findGitRepoRoot(targetPath) {
  let current = path.resolve(String(targetPath || ""));
  while (true) {
    if (fs.existsSync(path.join(current, ".git"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function matchesSimpleGitignore(repoRoot, targetPath) {
  const gitignorePath = path.join(repoRoot, ".gitignore");
  if (!fs.existsSync(gitignorePath)) return false;
  const rel = path.relative(repoRoot, path.resolve(targetPath)).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!rel || rel.startsWith("..")) return false;
  const segments = rel.split("/").filter(Boolean);
  let ignored = false;
  for (const rawLine of fs.readFileSync(gitignorePath, "utf8").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const negated = trimmed.startsWith("!");
    const pattern = (negated ? trimmed.slice(1) : trimmed).trim();
    if (!pattern) continue;
    const anchored = pattern.startsWith("/");
    const clean = pattern.replace(/^\/+|\/+$/g, "");
    if (!clean) continue;
    const matched = anchored
      ? rel === clean || rel.startsWith(`${clean}/`)
      : rel === clean || rel.startsWith(`${clean}/`) || segments.includes(clean);
    if (matched) {
      ignored = !negated;
    }
  }
  return ignored;
}

function isGitIgnoredPath(repoRoot, targetPath) {
  const resolved = path.resolve(String(targetPath || ""));
  if (isSubpath(path.join(repoRoot, ".git"), resolved)) return false;
  try {
    execFileSync("git", ["-C", repoRoot, "check-ignore", "-q", resolved], { stdio: "ignore" });
    return true;
  } catch (err) {
    if (err && err.status === 1) {
      return false;
    }
    // Fallback for synthetic test repositories where `.git` is a directory without `git init`.
    return matchesSimpleGitignore(repoRoot, resolved);
  }
}

function isCanonicalPublicExchangePath(targetPath) {
  const resolved = path.resolve(String(targetPath || ""));
  const candidates = [path.resolve("C:\\Users\\Public\\overseer-cortex-exchange")];
  if (process.env.PUBLIC) {
    candidates.push(path.resolve(process.env.PUBLIC, "overseer-cortex-exchange"));
  }
  const norm = normalizeForCompare(resolved);
  for (const dir of candidates) {
    const dirNorm = normalizeForCompare(dir);
    if (norm === dirNorm) return true;
    const parentNorm = normalizeForCompare(path.dirname(resolved));
    if (parentNorm === dirNorm && path.basename(resolved).toLowerCase() === DEFAULT_IMPORT_FILENAME) {
      return true;
    }
  }
  return false;
}

function isInsideCortexExchangeDir(targetPath) {
  const resolved = path.resolve(String(targetPath || ""));
  const base = path.basename(resolved).toLowerCase();
  if (base === "cortex-exchange" || base === "overseer-cortex-exchange") return true;
  const parentBase = path.basename(path.dirname(resolved)).toLowerCase();
  if (parentBase === "cortex-exchange") return true;
  return parentBase === "overseer-cortex-exchange" && base === DEFAULT_IMPORT_FILENAME;
}

export function isCortexOwnedWritePath(targetPath) {
  if (!targetPath || typeof targetPath !== "string") return false;
  const resolved = path.resolve(targetPath);
  if (isProgramDataOverseerPath(resolved)) return false;

  const overseerSibling = path.resolve(CORTEX_REPO_ROOT, "..", "overseer");
  const overseerWorkspace = path.join(os.homedir(), "Workspace", "Tools", "overseer");
  if (isSubpath(overseerSibling, resolved) || isSubpath(overseerWorkspace, resolved)) {
    return false;
  }

  const repoRoot = findGitRepoRoot(resolved);
  if (repoRoot) {
    if (isSubpath(path.join(repoRoot, ".git"), resolved)) return false;
    if (!isGitIgnoredPath(repoRoot, resolved)) return false;
    return isSubpath(CORTEX_REPO_ROOT, resolved);
  }

  if (isSubpath(CORTEX_REPO_ROOT, resolved)) return true;
  if (isSubpath(os.tmpdir(), resolved)) return true;
  return false;
}

export function assertCortexOwnedWritePath(targetPath) {
  const resolved = path.resolve(String(targetPath || ""));
  if (isProgramDataOverseerPath(resolved)) {
    throw new Error(
      `Refusing --apply write to forbidden Overseer service path "${resolved}" (C:\\ProgramData\\Overseer is strictly read-only for Cortex CLI). Use --dry-run or omit --exchange-dir to stage under Cortex-owned "${defaultCortexStagingDir()}".`,
    );
  }
  if (!isCortexOwnedWritePath(resolved)) {
    throw new Error(
      `Refusing --apply write outside Cortex-owned paths: "${resolved}". Allowed roots: "${CORTEX_REPO_ROOT}" (gitignored e.g. .omo/evidence/overseer-bridge) or temp test directories.`,
    );
  }
  return resolved;
}

export function isAlignedOutboundWritePath(targetPath) {
  if (!targetPath || typeof targetPath !== "string") return false;
  const resolved = path.resolve(targetPath);
  if (isProgramDataOverseerPath(resolved)) return false;

  const repoRoot = findGitRepoRoot(resolved);
  if (repoRoot) {
    if (isSubpath(path.join(repoRoot, ".git"), resolved)) return false;
    if (!isGitIgnoredPath(repoRoot, resolved)) return false;
    return isCortexOwnedWritePath(resolved) || isInsideCortexExchangeDir(resolved);
  }

  if (isSubpath(os.tmpdir(), resolved)) return true;
  return isCanonicalPublicExchangePath(resolved) || isInsideCortexExchangeDir(resolved);
}

export function assertAlignedOutboundWritePath(targetPath) {
  const resolved = path.resolve(String(targetPath || ""));
  if (isProgramDataOverseerPath(resolved)) {
    throw new Error(
      `Refusing --apply write to forbidden Overseer service path "${resolved}" (C:\\ProgramData\\Overseer is strictly read-only for Cortex CLI). Use --dry-run or omit --exchange-dir to stage under Cortex-owned "${defaultCortexStagingDir()}".`,
    );
  }
  if (!isAlignedOutboundWritePath(resolved)) {
    throw new Error(
      `Refusing --apply outbound write to unaligned or tracked path: "${resolved}". Outbound --apply requires a Cortex-owned path (e.g. .omo/evidence/overseer-bridge), "${defaultSharedExchangeDir()}", or an aligned external/gitignored "cortex-exchange" directory outside C:\\ProgramData\\Overseer.`,
    );
  }
  return resolved;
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

export function validateProjectId(rawProject) {
  const trimmed = typeof rawProject === "string" ? rawProject.trim() : "";
  if (!trimmed) {
    return { valid: false, project: "", reason: "missing project ID" };
  }
  if (!VALID_PROJECT_SET.has(trimmed)) {
    return {
      valid: false,
      project: trimmed,
      reason: `invalid project ID "${trimmed}" (valid: ${VALID_PROJECT_IDS.join(", ")})`,
    };
  }
  return { valid: true, project: trimmed };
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
  for (const [prefix, canonical] of Object.entries(OMO_AGENT_PROJECT_MAP)) {
    if (base.startsWith(`${prefix}-`)) {
      return canonical;
    }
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
    "";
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

function clipExcerpt(text, maxLen = 120) {
  const collapsed = String(text || "").trim().replace(/\s+/g, " ");
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 3)}...`;
}

function normalizeOverseerProvenance(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "overseer";
  const lower = trimmed.toLowerCase();
  if (lower === "overseer") return "overseer";
  if (lower.startsWith("overseer:")) {
    const suffix = trimmed.slice("overseer:".length).trim();
    return suffix ? `overseer:${suffix}` : "overseer";
  }
  return `overseer:${trimmed}`;
}

export function inspectInboundExchange(exportFilePath, projectFilter, options = {}) {
  const exists = fs.existsSync(exportFilePath);
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 0;
  const previewLimit = Number.isInteger(options.previewLimit) && options.previewLimit >= 0 ? options.previewLimit : 10;
  const validateProjects = options.validateProjects !== false;
  const includeRecords = Boolean(options.includeRecords);

  const result = {
    path: exportFilePath,
    exists,
    read: 0,
    eligible: 0,
    swarmEpisodes: 0,
    duplicates: 0,
    skippedEmpty: 0,
    skippedSuperseded: 0,
    skippedEcho: 0,
    rejectedPriority: 0,
    rejectedSecret: 0,
    rejectedProject: 0,
    skippedProjectFilter: 0,
    invalidJson: 0,
    truncatedByLimit: false,
    projects: [],
    invalidProjects: [],
    invalidProjectCounts: {},
    byProject: {},
    agents: [],
    preview: [],
    skippedItems: [],
  };
  if (includeRecords) {
    result.records = [];
  }
  if (!exists) return result;

  const text = fs.readFileSync(exportFilePath, "utf8");
  const { records, invalidJson } = parseJsonl(text);
  result.invalidJson = invalidJson;
  result.read = records.length;

  const projects = new Set();
  const invalidProjects = new Set();
  const agents = new Set();
  const seenBatchKeys = new Set();
  const nowIso = new Date().toISOString();

  const recordSkip = (idx, reason, rec, safeExcerpt) => {
    if (result.skippedItems.length >= 25) return;
    result.skippedItems.push({
      recordIndex: idx + 1,
      reason,
      project: typeof rec?.project === "string" && rec.project.trim() ? rec.project.trim() : "(missing)",
      agent: String(rec?.agent || rec?.agent_id || "").trim() || "(unknown)",
      excerpt: safeExcerpt,
    });
  };

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const tags = [
      ...(Array.isArray(rec.tags) ? rec.tags.map(String) : []),
      ...(Array.isArray(rec.semantic_tags) ? rec.semantic_tags.map(String) : []),
    ];
    if (isCortexProvenance(rec.provenance, tags, rec.source, rec.external_id)) {
      result.skippedEcho++;
      recordSkip(i, "originated from Cortex (echo prevented)", rec, clipExcerpt(rec.content));
      continue;
    }

    const status = String(rec.status || "active").trim().toLowerCase();
    const validUntil = rec.valid_until != null ? String(rec.valid_until).trim() : "";
    if (status === "superseded" || status === "deleted" || validUntil) {
      result.skippedSuperseded++;
      recordSkip(i, `non-active status (${status || "valid_until"})`, rec, clipExcerpt(rec.content));
      continue;
    }

    const priority = rec.priority == null ? 2 : Number(rec.priority);
    if (!Number.isInteger(priority) || priority <= 0 || priority >= 4 || hasAlwaysFollow(tags)) {
      result.rejectedPriority++;
      recordSkip(i, hasAlwaysFollow(tags) ? "always_follow stays local" : `priority P${priority} rejected`, rec, clipExcerpt(rec.content));
      continue;
    }

    const content = typeof rec.content === "string" ? rec.content.trim() : "";
    if (!content) {
      result.skippedEmpty++;
      recordSkip(i, "empty content", rec, "");
      continue;
    }

    if (containsSecretPayload(rec)) {
      result.rejectedSecret++;
      recordSkip(i, "secret or credential filename blocked", rec, "[redacted secret payload]");
      continue;
    }

    const rawProject = typeof rec.project === "string" ? rec.project.trim() : "";
    let recProject = rawProject;
    if (validateProjects) {
      const projCheck = validateProjectId(rawProject);
      if (!projCheck.valid) {
        result.rejectedProject++;
        const badProj = projCheck.project || "(missing)";
        invalidProjects.add(badProj);
        result.invalidProjectCounts[badProj] = (result.invalidProjectCounts[badProj] || 0) + 1;
        recordSkip(i, projCheck.reason, rec, clipExcerpt(content));
        continue;
      }
      recProject = projCheck.project;
    } else if (!recProject) {
      result.rejectedProject++;
      invalidProjects.add("(missing)");
      result.invalidProjectCounts["(missing)"] = (result.invalidProjectCounts["(missing)"] || 0) + 1;
      recordSkip(i, "missing project ID", rec, clipExcerpt(content));
      continue;
    }

    if (projectFilter && recProject !== projectFilter) {
      result.skippedProjectFilter++;
      continue;
    }

    const agent = String(rec.agent || rec.agent_id || "").trim() || "overseer";
    const contentSha = computeContentSha(content);
    const externalId = typeof rec.external_id === "string" && rec.external_id.trim() ? rec.external_id.trim() : undefined;
    const shaKey = `${recProject}::${agent}::sha::${contentSha}`;
    const extKey = externalId ? `${recProject}::${agent}::ext::${externalId}` : null;
    if (seenBatchKeys.has(shaKey) || (extKey && seenBatchKeys.has(extKey))) {
      result.duplicates++;
      recordSkip(i, "duplicate record in batch", rec, clipExcerpt(content));
      continue;
    }
    seenBatchKeys.add(shaKey);
    if (extKey) seenBatchKeys.add(extKey);

    if (limit > 0 && result.eligible >= limit) {
      result.truncatedByLimit = true;
      break;
    }

    const isSwarmEpisode =
      rec.source_type === "swarm_episode" ||
      tags.some((t) => t.trim().toLowerCase() === "swarm_episode") ||
      (/\[done\]/i.test(content) && /\bswarm\b/i.test(content));

    result.eligible++;
    if (isSwarmEpisode) result.swarmEpisodes++;
    projects.add(recProject);
    result.byProject[recProject] = (result.byProject[recProject] || 0) + 1;
    agents.add(agent);

    const rawConf = Number(rec.confidence ?? rec.resonance ?? 0.65);
    const normalizedConfidence = Number(
      Math.min(1.0, Math.max(0.05, Number.isFinite(rawConf) ? (rawConf > 1.0 ? rawConf / 10.0 : rawConf) : 0.65)).toFixed(4),
    );
    const sourceType = isSwarmEpisode
      ? "swarm_episode"
      : String(rec.source_type || "overseer_note").trim() || "overseer_note";

    if (result.preview.length < previewLimit) {
      result.preview.push({
        project: recProject,
        agent,
        provenance: normalizeOverseerProvenance(rec.provenance),
        source_type: sourceType,
        priority,
        confidence: normalizedConfidence,
        external_id: externalId ?? null,
        content_sha: contentSha,
        excerpt: clipExcerpt(content),
      });
    }

    if (includeRecords) {
      const normalized = {
        project: recProject,
        agent,
        provenance: normalizeOverseerProvenance(rec.provenance),
        external_id: externalId,
        content,
        content_sha: contentSha,
        summary: typeof rec.summary === "string" && rec.summary.trim() ? rec.summary.trim() : undefined,
        source: typeof rec.source === "string" && rec.source.trim() ? rec.source.trim() : `overseer:${recProject}/${externalId ?? contentSha.slice(0, 16)}`,
        source_type: sourceType,
        chunk_index: Number.isInteger(rec.chunk_index) ? rec.chunk_index : 0,
        priority,
        resonance: normalizedConfidence,
        confidence: normalizedConfidence,
        entities: Array.isArray(rec.entities) ? rec.entities.map(String) : [],
        tags: tags.filter((t) => !t.toLowerCase().startsWith("provenance:")),
        status: "active",
        created_at: toIso(rec.created_at) || nowIso,
      };
      const validFrom = toIso(rec.valid_from);
      if (validFrom) normalized.valid_from = validFrom;
      if (rec.worktree && typeof rec.worktree === "object") normalized.worktree = rec.worktree;
      if (typeof rec.session === "string" && rec.session.trim()) normalized.session = rec.session.trim();
      if (typeof rec.prompt_uuid === "string" && rec.prompt_uuid.trim()) normalized.prompt_uuid = rec.prompt_uuid.trim();
      result.records.push(normalized);
    }
  }

  result.projects = Array.from(projects).sort();
  result.invalidProjects = Array.from(invalidProjects).sort();
  result.agents = Array.from(agents).sort();
  return result;
}

function collectOutboundOmONodes({ agentsRoot, agentFilter, project, projectFilter, limit, validateProjects = true }) {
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
    rejectedProject: 0,
    skippedProjectFilter: 0,
    truncatedByLimit: false,
    unreadableFiles: [],
    invalidProjects: [],
    invalidProjectCounts: {},
    invalidProjectByAgent: {},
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
  const invalidProjects = new Set();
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
      if (!Number.isInteger(priority) || priority <= 0 || priority >= 4 || hasAlwaysFollow(tags)) {
        summary.rejectedPriority++;
        continue;
      }

      if (containsSecretPayload({ content, source: node.source, entities: node.entities, tags })) {
        summary.rejectedSecret++;
        continue;
      }

      const rec = buildOutboundRecord(slug, node, { project, nowIso });
      if (validateProjects) {
        const projCheck = validateProjectId(rec.project);
        if (!projCheck.valid) {
          summary.rejectedProject++;
          const badProj = projCheck.project || "(missing)";
          invalidProjects.add(badProj);
          summary.invalidProjectCounts[badProj] = (summary.invalidProjectCounts[badProj] || 0) + 1;
          summary.invalidProjectByAgent[slug] = summary.invalidProjectByAgent[slug] || {};
          summary.invalidProjectByAgent[slug][badProj] = (summary.invalidProjectByAgent[slug][badProj] || 0) + 1;
          continue;
        }
      }
      if (projectFilter && rec.project !== projectFilter) {
        summary.skippedProjectFilter++;
        continue;
      }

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

  summary.invalidProjects = Array.from(invalidProjects).sort();
  return summary;
}

export function parseMemoryTomlCortexSync(tomlText) {
  const result = {
    enabled: null,
    auto_pull_on_session_start: null,
    auto_push_approved: null,
    exchange_dir: null,
    export_file: null,
    import_file: null,
    sync_interval_minutes: null,
    bridge_omo_memory: null,
  };
  let inSection = false;
  for (const rawLine of String(tomlText || "").split(/\r?\n/)) {
    const noComment = rawLine.replace(/#.*$/, "").trim();
    if (!noComment) continue;
    const secMatch = noComment.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      inSection = secMatch[1].trim() === "cortex_sync";
      continue;
    }
    if (!inSection) continue;
    const kv = noComment.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1].trim();
    const rawVal = kv[2].trim();
    if (!Object.hasOwn(result, key)) continue;
    if (rawVal === "true") result[key] = true;
    else if (rawVal === "false") result[key] = false;
    else if (/^\d+$/.test(rawVal)) result[key] = parseInt(rawVal, 10);
    else {
      const strMatch = rawVal.match(/^"(.*)"$/) || rawVal.match(/^'(.*)'$/);
      if (strMatch) result[key] = strMatch[1];
    }
  }
  return result;
}

export function runBridgeDoctor(options = {}) {
  const overseerRepoDir = path.resolve(options.overseerRepoDir || defaultOverseerRepoDir());
  const memoryTomlPath = path.resolve(
    options.memoryTomlPath || path.join(overseerRepoDir, "config", "memory.toml"),
  );
  const serviceDataDir = path.resolve(options.serviceDataDir || defaultServiceDataDir());
  const cortexCliDefaultDir = path.resolve(options.exchangeDir || defaultExchangeDir());
  const cortexApplyStagingDir = path.resolve(options.applyDir || defaultCortexStagingDir());

  const memoryTomlExists = fs.existsSync(memoryTomlPath);
  let parsed = parseMemoryTomlCortexSync("");
  if (memoryTomlExists) {
    parsed = parseMemoryTomlCortexSync(fs.readFileSync(memoryTomlPath, "utf8"));
  }

  const exchangeDirRaw = parsed.exchange_dir;
  const exportFile = parsed.export_file || DEFAULT_EXPORT_FILENAME;
  const importFile = parsed.import_file || DEFAULT_IMPORT_FILENAME;
  const isRelative = exchangeDirRaw ? !path.isAbsolute(exchangeDirRaw) : null;

  const canonicalSharedDir = defaultSharedExchangeDir();
  const serviceDefaultExchangeDir = path.join(serviceDataDir, "cortex-exchange");
  const serviceResolvedExchangeDir = exchangeDirRaw
    ? (path.isAbsolute(exchangeDirRaw) ? path.resolve(exchangeDirRaw) : path.join(serviceDataDir, exchangeDirRaw))
    : serviceDefaultExchangeDir;
  const repoLocalStagingDir = path.join(overseerRepoDir, "cortex-exchange");
  const repoLocalResolvedFromToml = exchangeDirRaw
    ? (path.isAbsolute(exchangeDirRaw) ? path.resolve(exchangeDirRaw) : path.join(overseerRepoDir, exchangeDirRaw))
    : repoLocalStagingDir;

  const svcNorm = normalizeForCompare(serviceResolvedExchangeDir);
  const repoNorm = normalizeForCompare(repoLocalStagingDir);
  const repoTomlNorm = normalizeForCompare(repoLocalResolvedFromToml);
  const cliNorm = normalizeForCompare(cortexCliDefaultDir);
  const canonicalNorm = normalizeForCompare(canonicalSharedDir);
  const svcVsRepoDiverge = svcNorm !== repoTomlNorm;
  const svcVsCliDiverge = svcNorm !== cliNorm;
  const repoVsCliDiverge = repoNorm !== cliNorm;
  const isWorktreeRelativeMismatch =
    !process.env.CORTEX_OVERSEER_EXCHANGE_DIR &&
    !options.exchangeDir &&
    process.platform !== "win32" &&
    repoVsCliDiverge;

  const divergences = [];
  if (!memoryTomlExists) {
    divergences.push(`memory.toml not found at ${memoryTomlPath}`);
  } else if (!exchangeDirRaw) {
    divergences.push(`memory.toml [cortex_sync].exchange_dir is unset; live Overseer sync requires an explicit exchange_dir`);
  } else if (isRelative) {
    divergences.push(
      `memory.toml sets relative exchange_dir="${exchangeDirRaw}": Windows service mode (ov-daemon-memory) joins data_dir (${serviceDataDir}) -> "${serviceResolvedExchangeDir}", whereas repo-local staging uses "${repoLocalStagingDir}".`,
    );
  }
  if (svcVsCliDiverge) {
    divergences.push(
      `Cortex CLI/dashboard default (${cortexCliDefaultDir}) differs from Windows service path (${serviceResolvedExchangeDir}).`,
    );
  }
  if (isWorktreeRelativeMismatch) {
    divergences.push(
      `Running inside an isolated Cortex worktree shifts relative "../../overseer/cortex-exchange" to "${cortexCliDefaultDir}" instead of "${repoLocalStagingDir}".`,
    );
  }

  const aligned = memoryTomlExists && Boolean(exchangeDirRaw) && !svcVsRepoDiverge && !svcVsCliDiverge;

  const fixes = [];
  if (svcVsRepoDiverge || svcVsCliDiverge) {
    fixes.push({
      id: "set_cortex_env_read_only",
      title: "Point Cortex read-only inspection & dashboard to Windows service exchange dir",
      detail: `Set CORTEX_OVERSEER_EXCHANGE_DIR="${serviceResolvedExchangeDir}" (or pass --exchange-dir "${serviceResolvedExchangeDir}" with --dry-run / --mode inbound) so Cortex reads the live service's ${exportFile}. Never pass --apply against C:\\ProgramData\\Overseer.`,
    });
    fixes.push({
      id: "align_memory_toml_shared_dir",
      title: "Configure canonical shared absolute exchange_dir in Overseer memory.toml",
      detail: `Set [cortex_sync].exchange_dir = "${canonicalSharedDir.replace(/\\/g, "/")}" in C:\\ProgramData\\Overseer\\memory.toml (and Tools/overseer/config/memory.toml for repo parity) pointing to the shared folder outside ProgramData, and align CORTEX_OVERSEER_EXCHANGE_DIR (or unset it to use the default "${canonicalSharedDir}").`,
    });
  }
  if (isWorktreeRelativeMismatch) {
    fixes.push({
      id: "pass_exchange_dir_in_worktree",
      title: "Pass --exchange-dir explicitly from git worktrees",
      detail: `In worktrees, always pass --exchange-dir "${repoLocalStagingDir}" (or "${serviceResolvedExchangeDir}") for --dry-run, and use --apply only with Cortex-owned paths such as "${cortexApplyStagingDir}".`,
    });
  }
  if (fixes.length === 0) {
    fixes.push({
      id: "aligned",
      title: "Paths are aligned",
      detail: `Overseer service, memory.toml, and Cortex exchange_dir all resolve to "${serviceResolvedExchangeDir}".`,
    });
  }

  const inspectDirFiles = (dir) => ({
    exists: fs.existsSync(dir),
    exportFileExists: fs.existsSync(path.join(dir, exportFile)),
    importFileExists: fs.existsSync(path.join(dir, importFile)),
  });

  const recommendedExchangeDir = options.sharedExchangeDir
    ? path.resolve(options.sharedExchangeDir)
    : exchangeDirRaw && path.isAbsolute(exchangeDirRaw) && !isProgramDataOverseerPath(exchangeDirRaw)
      ? path.resolve(exchangeDirRaw)
      : canonicalSharedDir;
  const serviceMemoryTomlPath = path.join(serviceDataDir, "memory.toml");
  const tomlExchangeDir = recommendedExchangeDir.replace(/\\/g, "/");

  const report = {
    mode: "doctor",
    readOnly: true,
    checkedAt: new Date().toISOString(),
    aligned,
    status: aligned ? "aligned" : "diverged",
    reason: isRelative
      ? `Windows service mode resolves relative exchange_dir="${exchangeDirRaw}" against service data_dir (${serviceDataDir} -> ${serviceResolvedExchangeDir}), while repo-local staging resolves relative to the Overseer repo (${repoLocalStagingDir}).`
      : aligned
        ? `Windows service memory.toml, Overseer repo config, and Cortex CLI all resolve to shared exchange_dir "${serviceResolvedExchangeDir}".`
        : `Service resolved path (${serviceResolvedExchangeDir}), repo-local staging (${repoLocalStagingDir}), and Cortex CLI default (${cortexCliDefaultDir}) comparison.`,
    divergences,
    memoryToml: {
      path: memoryTomlPath,
      exists: memoryTomlExists,
      enabled: parsed.enabled,
      exchangeDirRaw,
      isRelative,
      exportFile,
      importFile,
      autoPullOnSessionStart: parsed.auto_pull_on_session_start,
      autoPushApproved: parsed.auto_push_approved,
      bridgeOmoMemory: parsed.bridge_omo_memory,
      syncIntervalMinutes: parsed.sync_interval_minutes,
    },
    paths: {
      windowsService: {
        dataDir: serviceDataDir,
        exchangeDir: serviceResolvedExchangeDir,
        defaultRelativeTarget: serviceDefaultExchangeDir,
        ...inspectDirFiles(serviceResolvedExchangeDir),
      },
      repoLocalStaging: {
        overseerRepoDir,
        exchangeDir: repoLocalStagingDir,
        resolvedFromToml: repoLocalResolvedFromToml,
        ...inspectDirFiles(repoLocalStagingDir),
      },
      cortexCliDefault: {
        exchangeDir: cortexCliDefaultDir,
        envOverride: process.env.CORTEX_OVERSEER_EXCHANGE_DIR || null,
        isWorktreeRelativeMismatch,
        ...inspectDirFiles(cortexCliDefaultDir),
      },
      cortexOwnedApplyStaging: {
        exchangeDir: cortexApplyStagingDir,
        exists: fs.existsSync(cortexApplyStagingDir),
      },
    },
    fixes,
    validProjectIds: [...VALID_PROJECT_IDS],
  };

  if (options.fixPlan) {
    const memoryTomlSnippet = [
      "[cortex_sync]",
      `enabled = ${parsed.enabled ?? true}`,
      `auto_pull_on_session_start = ${parsed.auto_pull_on_session_start ?? true}`,
      `auto_push_approved = ${parsed.auto_push_approved ?? true}`,
      `exchange_dir = "${tomlExchangeDir}"`,
      `export_file = "${exportFile}"`,
      `import_file = "${importFile}"`,
      `sync_interval_minutes = ${parsed.sync_interval_minutes ?? 15}`,
      `bridge_omo_memory = ${parsed.bridge_omo_memory ?? true}`,
    ].join("\n");

    const isCanonicalDefault = normalizeForCompare(recommendedExchangeDir) === canonicalNorm;
    const powershellSnippet = [
      `# 1. Ensure shared exchange directory exists outside C:\\ProgramData\\Overseer`,
      `New-Item -ItemType Directory -Force -Path "${recommendedExchangeDir}" | Out-Null`,
      `# 2. Point Cortex CLI and dashboard to the shared exchange_dir${isCanonicalDefault ? " (matches Windows CLI default)" : ""}`,
      `$env:CORTEX_OVERSEER_EXCHANGE_DIR = "${recommendedExchangeDir}"`,
      `[Environment]::SetEnvironmentVariable("CORTEX_OVERSEER_EXCHANGE_DIR", "${recommendedExchangeDir}", "User")`,
      `# 3. Verify alignment (read-only) and stage outbound cortex-export.jsonl`,
      `node scripts/overseer-bridge-cli.mjs --doctor --fix-plan`,
      `node scripts/overseer-bridge-cli.mjs --outbound --apply --exchange-dir "${recommendedExchangeDir}"`,
    ].join("\n");

    const readOnlyFallbackPowershell = [
      `# Read-only inspection against live Windows service (never run --apply against ProgramData)`,
      `$env:CORTEX_OVERSEER_EXCHANGE_DIR = "${serviceResolvedExchangeDir}"`,
      `node scripts/overseer-bridge-cli.mjs --inbound --dry-run --exchange-dir "${serviceResolvedExchangeDir}"`,
    ].join("\n");

    report.fixPlan = {
      status: aligned ? "aligned" : "remediation_required",
      readOnly: true,
      requiresManualServiceUpdate: !aligned,
      recommendedExchangeDir,
      serviceMemoryTomlPath,
      repoMemoryTomlPath: memoryTomlPath,
      steps: aligned
        ? [
            {
              step: 1,
              id: "verify_alignment",
              actor: "user_or_cortex",
              target: recommendedExchangeDir,
              title: "Verify shared exchange_dir alignment",
              detail: `Service, memory.toml, and Cortex CLI all resolve to "${recommendedExchangeDir}".`,
              command: "node scripts/overseer-bridge-cli.mjs --doctor --fix-plan",
            },
            {
              step: 2,
              id: "stage_outbound",
              actor: "user_or_cortex",
              target: path.join(recommendedExchangeDir, importFile),
              title: "Stage outbound Cortex memories into shared exchange_dir",
              detail: `Writes ${importFile} atomically into the aligned shared exchange directory.`,
              command: isCanonicalDefault
                ? "node scripts/overseer-bridge-cli.mjs --outbound --apply"
                : `node scripts/overseer-bridge-cli.mjs --outbound --apply --exchange-dir "${recommendedExchangeDir}"`,
            },
          ]
        : [
            {
              step: 1,
              id: "update_service_memory_toml",
              actor: "human_or_admin",
              target: serviceMemoryTomlPath,
              title: "Set shared absolute exchange_dir in Windows service memory.toml",
              detail: `Agents must never modify ${serviceDataDir}. A human/admin should set [cortex_sync].exchange_dir = "${tomlExchangeDir}" in "${serviceMemoryTomlPath}" (takes effect without an Inbox tap) and ensure both NT AUTHORITY\\INTERACTIVE and NT SERVICE\\Overseer have modify permissions on "${recommendedExchangeDir}".`,
              command: `notepad "${serviceMemoryTomlPath}"`,
            },
            {
              step: 2,
              id: "align_repo_memory_toml",
              actor: "overseer_lead",
              target: memoryTomlPath,
              title: "Keep Tools/overseer/config/memory.toml in parity",
              detail: `Update [cortex_sync].exchange_dir in "${memoryTomlPath}" to "${tomlExchangeDir}" via the Overseer repo workflow.`,
              command: null,
            },
            {
              step: 3,
              id: "set_cortex_exchange_env",
              actor: "user_or_cortex",
              target: "CORTEX_OVERSEER_EXCHANGE_DIR",
              title: "Set CORTEX_OVERSEER_EXCHANGE_DIR for Cortex CLI and dashboard",
              detail: `Point Cortex CLI and dashboard/server.mjs to "${recommendedExchangeDir}" (Cortex CLI defaults to "${canonicalSharedDir}" when unset).`,
              command: `$env:CORTEX_OVERSEER_EXCHANGE_DIR = "${recommendedExchangeDir}"`,
            },
            {
              step: 4,
              id: "verify_and_stage_outbound",
              actor: "user_or_cortex",
              target: path.join(recommendedExchangeDir, importFile),
              title: "Re-run doctor and stage outbound Cortex JSONL",
              detail: `Confirm status=aligned, inspect inbound records with --dry-run, and run --outbound --apply into "${recommendedExchangeDir}".`,
              command: `node scripts/overseer-bridge-cli.mjs --doctor --fix-plan && node scripts/overseer-bridge-cli.mjs --outbound --apply --exchange-dir "${recommendedExchangeDir}"`,
            },
          ],
      snippets: {
        memoryToml: memoryTomlSnippet,
        powershell: powershellSnippet,
        readOnlyFallbackPowershell,
      },
    };
  }

  return report;
}

function resolveBridgeMode(options = {}) {
  const rawMode = typeof options.mode === "string" ? options.mode.trim().toLowerCase() : "";
  if (rawMode) {
    if (!VALID_BRIDGE_MODES.includes(rawMode)) {
      throw new Error(`Invalid --mode "${options.mode}". Expected one of: ${VALID_BRIDGE_MODES.join(", ")}`);
    }
    return rawMode;
  }
  if (options.inbound && options.outbound) return "both";
  if (options.inbound) return "inbound";
  if (options.outbound) return "outbound";
  return "both";
}

export function runBridgeExchange(options = {}) {
  if (options.doctor || options.fixPlan) {
    return runBridgeDoctor(options);
  }

  const direction = resolveBridgeMode(options);
  const apply = Boolean(options.apply);
  const hasExplicitExchangeDir = typeof options.exchangeDir === "string" && options.exchangeDir.trim().length > 0;
  const exchangeDir = path.resolve(hasExplicitExchangeDir ? options.exchangeDir : defaultExchangeDir());
  const applyDir = path.resolve(
    options.applyDir || (hasExplicitExchangeDir ? exchangeDir : defaultCortexStagingDir()),
  );
  const outboundApplyDir = path.resolve(
    options.applyDir ||
      (hasExplicitExchangeDir
        ? exchangeDir
        : direction === "outbound"
          ? exchangeDir
          : defaultCortexStagingDir()),
  );
  const agentsRoot = path.resolve(options.agentsRoot || defaultAgentsRoot());
  const exportFile = options.exportFile || DEFAULT_EXPORT_FILENAME;
  const importFile = options.importFile || DEFAULT_IMPORT_FILENAME;
  const inboundStagedFile = options.inboundStagedFile || DEFAULT_INBOUND_STAGED_FILENAME;
  const validateProjects = options.validateProjects !== false;

  const rawProject = typeof options.project === "string" ? options.project.trim() : "";
  if (rawProject && validateProjects) {
    const check = validateProjectId(rawProject);
    if (!check.valid) {
      throw new Error(check.reason);
    }
  }
  const outboundProject = rawProject || undefined;
  const projectFilter =
    typeof options.projectFilter === "string" && options.projectFilter.trim()
      ? options.projectFilter.trim()
      : rawProject;
  if (projectFilter && validateProjects) {
    const check = validateProjectId(projectFilter);
    if (!check.valid) {
      throw new Error(check.reason);
    }
  }

  const agentFilter = typeof options.agent === "string" && options.agent.trim() ? options.agent.trim() : "all";
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 5000;
  const previewLimit = Number.isInteger(options.previewLimit) && options.previewLimit >= 0 ? options.previewLimit : 10;

  const runInbound = direction === "both" || direction === "inbound";
  const runOutbound = direction === "both" || direction === "outbound";

  if (apply) {
    if (runInbound) {
      assertCortexOwnedWritePath(applyDir);
    }
    if (runOutbound) {
      assertAlignedOutboundWritePath(outboundApplyDir);
    }
  }

  const inboundSourcePath = path.join(exchangeDir, exportFile);
  const inboundTargetPath = path.join(applyDir, inboundStagedFile);
  const outboundTargetPath = path.join(outboundApplyDir, importFile);

  let inbound = null;
  let inboundRecords = [];
  if (runInbound) {
    const inboundDetail = inspectInboundExchange(inboundSourcePath, projectFilter || null, {
      limit,
      previewLimit,
      validateProjects,
      includeRecords: Boolean(options.includeRecords || apply),
    });
    const { records: inRecs, ...inboundSummary } = inboundDetail;
    inboundRecords = inRecs || [];
    let inboundWroteFile = false;
    let inboundWroteBytes = 0;
    if (apply && inboundSummary.exists) {
      assertCortexOwnedWritePath(inboundTargetPath);
      const inboundJsonl = serializeJsonl(inboundRecords);
      writeFileAtomic(inboundTargetPath, inboundJsonl);
      inboundWroteFile = true;
      inboundWroteBytes = Buffer.byteLength(inboundJsonl, "utf8");
    }
    inbound = {
      ...inboundSummary,
      targetPath: inboundTargetPath,
      targetExists: fs.existsSync(inboundTargetPath),
      wroteFile: inboundWroteFile,
      wroteBytes: inboundWroteBytes,
      readyForApply: !apply && inboundSummary.eligible > 0,
    };
  }

  let outbound = null;
  let outboundRecords = [];
  if (runOutbound) {
    const outboundDetail = collectOutboundOmONodes({
      agentsRoot,
      agentFilter,
      project: outboundProject,
      projectFilter: projectFilter || null,
      limit,
      validateProjects,
    });
    const { records: outRecs, ...outboundSummary } = outboundDetail;
    outboundRecords = outRecs;
    let outboundWroteFile = false;
    let outboundWroteBytes = 0;
    if (apply) {
      assertAlignedOutboundWritePath(outboundTargetPath);
      const outboundJsonl = serializeJsonl(outboundRecords);
      writeFileAtomic(outboundTargetPath, outboundJsonl);
      outboundWroteFile = true;
      outboundWroteBytes = Buffer.byteLength(outboundJsonl, "utf8");
    }
    outbound = {
      ...outboundSummary,
      targetPath: outboundTargetPath,
      targetExists: fs.existsSync(outboundTargetPath),
      wroteFile: outboundWroteFile,
      wroteBytes: outboundWroteBytes,
      readyForApply: !apply && outboundSummary.eligible > 0,
    };
  }

  const result = {
    mode: apply ? "apply" : "dry_run",
    direction,
    dryRun: !apply,
    checkedAt: new Date().toISOString(),
    exchangeDir,
    exchangeDirExists: fs.existsSync(exchangeDir),
    applyDir: direction === "outbound" ? outboundApplyDir : applyDir,
    validProjectIds: [...VALID_PROJECT_IDS],
    inbound,
    outbound,
  };
  if (options.includeRecords) {
    if (runOutbound) result.records = outboundRecords;
    if (runInbound) result.inboundRecords = inboundRecords;
  }
  return result;
}

export function inspectBridgeExchange(options = {}) {
  return runBridgeExchange({ ...options, apply: false, includeRecords: false });
}

function parseCliArgs(argv) {
  const opts = { apply: false, json: false };
  const requireNext = (flag, i) => {
    if (i + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--dry-run") opts.apply = false;
    else if (arg === "--doctor") opts.doctor = true;
    else if (arg === "--fix-plan") opts.fixPlan = true;
    else if (arg === "--inbound") opts.inbound = true;
    else if (arg === "--outbound") opts.outbound = true;
    else if (arg === "--mode") {
      opts.mode = requireNext(arg, i);
      i++;
    } else if (arg.startsWith("--mode=")) opts.mode = arg.slice("--mode=".length);
    else if (arg === "--json") opts.json = true;
    else if (arg === "--exchange-dir") {
      opts.exchangeDir = requireNext(arg, i);
      i++;
    } else if (arg === "--apply-dir") {
      opts.applyDir = requireNext(arg, i);
      i++;
    } else if (arg === "--agents-root") {
      opts.agentsRoot = requireNext(arg, i);
      i++;
    } else if (arg === "--project") {
      opts.project = requireNext(arg, i);
      i++;
    } else if (arg === "--agent") {
      opts.agent = requireNext(arg, i);
      i++;
    } else if (arg === "--limit") {
      opts.limit = parseInt(requireNext(arg, i), 10);
      i++;
    } else if (arg === "--preview-limit") {
      opts.previewLimit = parseInt(requireNext(arg, i), 10);
      i++;
    } else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function printDoctorSummary(report) {
  const mt = report.memoryToml;
  const svc = report.paths.windowsService;
  const repo = report.paths.repoLocalStaging;
  const cli = report.paths.cortexCliDefault;
  const lines = [
    `Cortex <-> Overseer Bridge Doctor (read-only, status=${report.status})`,
    `Alignment    : ${report.aligned ? "ALIGNED" : "DIVERGED"}`,
    `Why          : ${report.reason}`,
    `memory.toml  : ${mt.path} (${mt.exists ? `enabled=${mt.enabled}, exchange_dir=${JSON.stringify(mt.exchangeDirRaw)}, relative=${mt.isRelative}, export=${mt.exportFile}, import=${mt.importFile}` : "NOT FOUND"})`,
    `Windows svc  : ${svc.exchangeDir} (${svc.exists ? "present" : "missing"}; ${mt.exportFile}=${svc.exportFileExists}, ${mt.importFile}=${svc.importFileExists})`,
    `Repo staging : ${repo.exchangeDir} (${repo.exists ? "present" : "missing"}; ${mt.exportFile}=${repo.exportFileExists}, ${mt.importFile}=${repo.importFileExists})`,
    `Cortex CLI   : ${cli.exchangeDir} (${cli.exists ? "present" : "missing"}${cli.isWorktreeRelativeMismatch ? "; worktree relative mismatch" : ""}${cli.envOverride ? `; CORTEX_OVERSEER_EXCHANGE_DIR=${cli.envOverride}` : ""})`,
    `Cortex apply : ${report.paths.cortexOwnedApplyStaging.exchangeDir} (Cortex-owned staging root)`,
  ];
  if (report.divergences.length > 0) {
    lines.push("Divergences  :");
    for (const d of report.divergences) {
      lines.push(`  - ${d}`);
    }
  }
  lines.push("Actionable fixes:");
  for (const f of report.fixes) {
    lines.push(`  - [${f.id}] ${f.title}: ${f.detail}`);
  }
  if (report.fixPlan) {
    const fp = report.fixPlan;
    lines.push(
      `\nFix Plan (status=${fp.status}, shared=${fp.recommendedExchangeDir}, manualServiceUpdate=${fp.requiresManualServiceUpdate}):`,
    );
    for (const step of fp.steps) {
      lines.push(`  ${step.step}. [${step.actor}] ${step.title}: ${step.detail}`);
      if (step.command) {
        lines.push(`     Command: ${step.command}`);
      }
    }
    lines.push("\n--- config/memory.toml ([cortex_sync]) snippet ---");
    lines.push(fp.snippets.memoryToml);
    lines.push("\n--- PowerShell remediation snippet ---");
    lines.push(fp.snippets.powershell);
    lines.push("\n--- Read-only service inspection fallback (PowerShell) ---");
    lines.push(fp.snippets.readOnlyFallbackPowershell);
  }
  console.log(lines.join("\n"));
}

function printHumanSummary(report) {
  if (report.mode === "doctor") {
    printDoctorSummary(report);
    return;
  }
  const lines = [
    `Cortex <-> Overseer JSONL Bridge (${report.mode}, direction=${report.direction})`,
    `Exchange dir : ${report.exchangeDir} (${report.exchangeDirExists ? "present" : "not created yet"})`,
  ];
  if (report.applyDir && report.mode === "apply") {
    const scopeLabel = isCortexOwnedWritePath(report.applyDir) ? "Cortex-owned" : "aligned shared cortex-exchange";
    lines.push(`Apply dir    : ${report.applyDir} (${scopeLabel})`);
  }
  if (report.outbound) {
    const out = report.outbound;
    lines.push(
      `Outbound OmO : scanned=${out.nodesScanned} across ${out.agentsScanned} agents -> eligible=${out.eligible} (superseded=${out.skippedSuperseded}, echo=${out.skippedEcho}, p0/p4=${out.rejectedPriority}, secret=${out.rejectedSecret}, bad_project=${out.rejectedProject})`,
    );
    if (out.invalidProjects?.length) {
      const formatted = out.invalidProjects
        .map((p) => (out.invalidProjectCounts?.[p] != null ? `${p} (${out.invalidProjectCounts[p]})` : p))
        .join(", ");
      lines.push(`Outbound bad projects: ${formatted}`);
    }
    lines.push(
      `Outbound file: ${out.targetPath} (${out.wroteFile ? `wrote ${out.wroteBytes} B` : out.targetExists ? "exists on disk (dry-run untouched)" : "not written (dry-run)"})`,
    );
  }
  if (report.inbound) {
    const inb = report.inbound;
    lines.push(
      `Inbound file : ${inb.path} (${inb.exists ? `read=${inb.read}, eligible=${inb.eligible}, swarm_episodes=${inb.swarmEpisodes}, dup=${inb.duplicates}, echo=${inb.skippedEcho}, p0/p4=${inb.rejectedPriority}, secret=${inb.rejectedSecret}, bad_project=${inb.rejectedProject}, invalid_json=${inb.invalidJson}` : "not present yet"})`,
    );
    if (inb.invalidProjects?.length) {
      const formatted = inb.invalidProjects
        .map((p) => (inb.invalidProjectCounts?.[p] != null ? `${p} (${inb.invalidProjectCounts[p]})` : p))
        .join(", ");
      lines.push(`Inbound bad projects : ${formatted}`);
    }
    if (inb.exists) {
      lines.push(
        `Inbound stage: ${inb.targetPath} (${inb.wroteFile ? `wrote ${inb.wroteBytes} B` : inb.targetExists ? "exists on disk (dry-run untouched)" : "not written (dry-run)"})`,
      );
    }
    if (inb.preview?.length) {
      lines.push(`Inbound preview (${inb.preview.length}/${inb.eligible}):`);
      for (const item of inb.preview) {
        lines.push(
          `  - [${item.project}/${item.agent}] (${item.source_type}, P${item.priority}) ${item.excerpt}`,
        );
      }
    }
  }
  console.log(lines.join("\n"));
}

const isDirectRun =
  typeof process.argv[1] === "string" &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        "Usage: node scripts/overseer-bridge-cli.mjs [--dry-run|--apply] [--mode <outbound|inbound|both>|--inbound|--outbound] [--doctor] [--fix-plan] [--exchange-dir <path>] [--apply-dir <path>] [--agents-root <path>] [--project <slug>] [--agent <slug>] [--limit <n>] [--preview-limit <n>] [--json]",
      );
      process.exit(0);
    }
    const report = runBridgeExchange(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printHumanSummary(report);
    }
  } catch (err) {
    console.error(`overseer-bridge-cli error: ${err?.message || err}`);
    process.exit(1);
  }
}
