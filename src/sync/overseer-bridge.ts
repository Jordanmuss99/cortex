/**
 * Bidirectional Cortex <-> Overseer (`ov-memory`) & Swarm Episode Bridge.
 *
 * Responsibilities:
 * 1. `exportForOverseer(dbClient, options)`: exports eligible active P1–P3 Cortex engrams
 *    (`provenance = "cortex"`, preserving `cortex_id`, `confidence`, `entities`, `tags`),
 *    strictly skipping echo loops (`provenance = "overseer"`), P0/P4 nodes, and secret payloads.
 * 2. `importFromOverseer(dbClient, records, options)`: imports Overseer memory nodes and `[done]`
 *    swarm episodes (`source_type = "swarm_episode"`) with `provenance = "overseer"`, deduplicating
 *    idempotently, rejecting echo loops (`provenance = "cortex"`), P0/P4 priorities, and secret
 *    payloads, encoding DG sparse codes (`hippocampal_codes`), and forming Hebbian/CA3 synapses
 *    across co-occurring entities and repository file paths so 2-hop CA3 recall surfaces related
 *    swarm episodes.
 */

import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db as defaultDb, schema } from "../db/index.js";
import { embedTexts } from "../ingestion/embeddings.js";
import { extractEntities, extractSemanticTags } from "../ingestion/entities.js";
import { dgEncode } from "../hippocampus/dentate-gyrus.js";
import { analyzeValence } from "../valence/index.js";

export type CortexDbClient = typeof defaultDb;

export interface WorktreeBridgeContext {
  root: string;
  branch?: string;
  revision?: string;
}

export interface OverseerBridgeRecord {
  project: string;
  agent: string;
  agent_id?: string;
  provenance: string;
  cortex_id?: string | number;
  external_id?: string;
  content: string;
  content_sha?: string;
  summary?: string | null;
  source?: string | null;
  source_type?: string;
  chunk_index?: number;
  priority?: number;
  confidence?: number;
  resonance?: number;
  entities?: string[];
  tags?: string[];
  semantic_tags?: string[];
  worktree?: WorktreeBridgeContext | null;
  session?: string | null;
  prompt_uuid?: string | null;
  status?: string;
  valid_from?: string | null;
  valid_until?: string | null;
  superseded_by_sha?: string | null;
  created_at?: string;
}

export interface ExportForOverseerOptions {
  agentId?: string;
  project?: string;
  limit?: number;
}

export interface ExportForOverseerResult {
  records: OverseerBridgeRecord[];
  jsonl: string;
  exported: number;
  skippedEcho: number;
  skippedPriority: number;
  skippedSecret: number;
}

export interface ImportFromOverseerOptions {
  defaultAgentId?: string;
  defaultProject?: string;
  embedder?: (texts: string[]) => Promise<number[][]>;
}

export interface ImportFromOverseerResult {
  read: number;
  imported: number;
  importedIds: number[];
  duplicates: number;
  skippedEcho: number;
  rejectedPriority: number;
  rejectedSecret: number;
  synapsesFormed: number;
  swarmEpisodesImported: number;
}

/**
 * Secret token patterns rejected at the Cortex <-> Overseer federation boundary
 * (matches Overseer's `CORTEX_SECRET_PATTERNS` + credential filename blocklist).
 */
export const BRIDGE_SECRET_PATTERNS: RegExp = new RegExp(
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

const CREDENTIAL_FILENAMES = new Set([
  "secrets.toml",
  "auth.json",
  "opencode.json",
  ".env",
]);

function namesCredentialFile(raw: string | null | undefined): boolean {
  if (!raw) return false;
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

export function containsSecretPayload(
  input: string | Partial<OverseerBridgeRecord>,
): boolean {
  if (typeof input === "string") {
    return BRIDGE_SECRET_PATTERNS.test(input) || namesCredentialFile(input);
  }

  const textFields: Array<string | null | undefined> = [
    input.content,
    input.summary,
    input.source,
    input.worktree?.root,
    input.worktree?.branch,
    input.worktree?.revision,
  ];
  for (const field of textFields) {
    if (!field) continue;
    if (BRIDGE_SECRET_PATTERNS.test(field)) return true;
  }
  if (namesCredentialFile(input.source) || namesCredentialFile(input.worktree?.root)) {
    return true;
  }
  // Reject explicit references to credential filenames inside content or entities/tags.
  if (
    input.content &&
    /(?:^|[\s/\\'"`])(secrets\.toml|auth\.json|opencode\.json|\.env(?:\.[A-Za-z0-9_-]+)?|[A-Za-z0-9_.-]+\.key)(?:$|[\s'"`,;:)\]])/i.test(
      input.content,
    )
  ) {
    return true;
  }
  for (const ent of input.entities ?? []) {
    if (BRIDGE_SECRET_PATTERNS.test(ent) || namesCredentialFile(ent)) return true;
  }
  for (const tag of [...(input.tags ?? []), ...(input.semantic_tags ?? [])]) {
    if (BRIDGE_SECRET_PATTERNS.test(tag) || namesCredentialFile(tag)) return true;
  }
  return false;
}

export function computeContentSha(content: string): string {
  const normalized = content.trim().replace(/\s+/g, " ").toLowerCase();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

function isCortexProvenance(
  provenance: string | undefined,
  tags: string[] = [],
): boolean {
  const lower = (provenance ?? "").trim().toLowerCase();
  if (lower === "cortex" || lower.startsWith("cortex:")) return true;
  return tags.some((t) => {
    const tl = t.trim().toLowerCase();
    return tl === "provenance:cortex" || tl.startsWith("provenance:cortex:");
  });
}

function isOverseerProvenance(
  provenance: string | undefined,
  source: string | null | undefined,
  tags: string[] = [],
): boolean {
  const lower = (provenance ?? "").trim().toLowerCase();
  if (lower === "overseer" || lower.startsWith("overseer:")) return true;
  const srcLower = (source ?? "").trim().toLowerCase();
  if (srcLower.startsWith("overseer:")) return true;
  return tags.some((t) => {
    const tl = t.trim().toLowerCase();
    return tl === "provenance:overseer" || tl.startsWith("provenance:overseer:");
  });
}

const FILE_PATH_REGEX =
  /(?:^|[\s`'"([<])((?:[A-Za-z0-9_.-]+[\\/])+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10})(?=$|[\s`'")\]>.,;:!?])/g;
const STANDALONE_CODE_FILE_REGEX =
  /\b([A-Za-z0-9_-]+\.(?:rs|ts|tsx|js|mjs|cjs|py|go|toml|sql|json|yaml|yml))\b/g;
const ADR_DECISION_REGEX = /\b(ADR[-_ ]?\d+|Decision\s+\d+)\b/gi;

function normalizeFilePath(raw: string): string | null {
  const norm = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/:L?\d+(?:-L?\d+)?$/i, "");
  if (!norm || norm.includes("..") || norm.startsWith("http:") || norm.startsWith("https:")) {
    return null;
  }
  if (namesCredentialFile(norm)) return null;
  return norm;
}

/**
 * Extract normalized repository file paths (`crates/.../foo.rs`, `src/.../bar.ts`) and
 * architecture identifiers (`ADR 0010`, `Decision 12`) from text and explicit entity arrays.
 */
export function extractFilePathsAndKeys(
  content: string,
  source?: string | null,
  explicitEntities: string[] = [],
): { filePaths: string[]; mergedEntities: string[] } {
  const filePathsSet = new Set<string>();
  const entityMap = new Map<string, string>(); // lower -> canonical

  const addEntity = (val: string) => {
    const trimmed = val.trim();
    if (!trimmed || namesCredentialFile(trimmed)) return;
    const key = trimmed.toLowerCase();
    if (!entityMap.has(key)) {
      entityMap.set(key, trimmed);
    }
  };

  for (const rawEnt of explicitEntities) {
    if (!rawEnt || typeof rawEnt !== "string") continue;
    if (/[\\/]/.test(rawEnt) && /\.[A-Za-z0-9]{1,10}$/.test(rawEnt.trim())) {
      const fp = normalizeFilePath(rawEnt);
      if (fp) {
        filePathsSet.add(fp);
        addEntity(fp);
        continue;
      }
    }
    addEntity(rawEnt);
  }

  for (const candidateText of [content, source ?? ""]) {
    if (!candidateText) continue;
    const normalizedText = candidateText.replace(/\\/g, "/");
    for (const match of normalizedText.matchAll(FILE_PATH_REGEX)) {
      const fp = normalizeFilePath(match[1]);
      if (fp) {
        filePathsSet.add(fp);
        addEntity(fp);
      }
    }
    for (const match of normalizedText.matchAll(STANDALONE_CODE_FILE_REGEX)) {
      const fname = match[1].trim();
      if (!namesCredentialFile(fname)) {
        // Keep standalone filename only if no full path ending in `/fname` was already captured.
        const coveredByFullPath = Array.from(filePathsSet).some((fp) =>
          fp.toLowerCase().endsWith(`/${fname.toLowerCase()}`),
        );
        if (!coveredByFullPath) {
          addEntity(fname);
        }
      }
    }
    for (const match of normalizedText.matchAll(ADR_DECISION_REGEX)) {
      const canonical = match[1].replace(/\s+/g, " ").trim();
      addEntity(canonical);
    }
  }

  return {
    filePaths: Array.from(filePathsSet),
    mergedEntities: Array.from(entityMap.values()),
  };
}

export function serializeOverseerJsonl(records: OverseerBridgeRecord[]): string {
  if (records.length === 0) return "";
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

export function parseOverseerJsonl(jsonl: string): OverseerBridgeRecord[] {
  const out: OverseerBridgeRecord[] = [];
  const lines = jsonl.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const parsed = JSON.parse(trimmed) as OverseerBridgeRecord;
    out.push(parsed);
  }
  return out;
}

async function resolveOrCreateAgentId(
  dbClient: CortexDbClient,
  externalId: string,
  createIfMissing: boolean,
): Promise<number | null> {
  const cleanId = externalId.trim();
  const [existing] = await dbClient
    .select()
    .from(schema.agents)
    .where(eq(schema.agents.externalId, cleanId));

  if (existing) return existing.id;
  if (!createIfMissing) return null;

  const [created] = await dbClient
    .insert(schema.agents)
    .values({
      externalId: cleanId,
      name: cleanId.charAt(0).toUpperCase() + cleanId.slice(1),
      ownerId: "rez",
    })
    .returning();
  return created.id;
}

interface ExportQueryRow {
  id: number;
  agent_external_id: string;
  content: string;
  summary: string | null;
  source: string | null;
  source_type: string | null;
  chunk_index: number | null;
  priority: number | null;
  resonance_score: number | null;
  entities: string[] | null;
  semantic_tags: string[] | null;
  status: string;
  valid_from: string | Date | null;
  valid_until: string | Date | null;
  created_at: string | Date;
}

function toIso(val: string | Date | null | undefined): string | undefined {
  if (!val) return undefined;
  if (val instanceof Date) return val.toISOString();
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? String(val) : d.toISOString();
}

/**
 * Export eligible active Cortex memories (`P1`–`P3`) as Overseer-compatible records + JSONL.
 *
 * - Strictly skips echo loops (`provenance:overseer` or `source` starting with `overseer:`).
 * - Strictly excludes `P0` / `P4` / `always_follow` and any secret-matching payloads.
 */
export async function exportForOverseer(
  dbClient: CortexDbClient = defaultDb,
  options: ExportForOverseerOptions = {},
): Promise<ExportForOverseerResult> {
  const targetAgent = options.agentId?.trim();
  const defaultProject = options.project?.trim() || "cortex";
  const limit = Math.max(1, Math.min(options.limit ?? 500, 5000));

  const queryResult =
    targetAgent && targetAgent !== "*"
      ? await dbClient.execute(sql`
          SELECT
            mn.id,
            a.external_id AS agent_external_id,
            mn.content,
            mn.summary,
            mn.source,
            mn.source_type,
            mn.chunk_index,
            mn.priority,
            mn.resonance_score,
            mn.entities,
            mn.semantic_tags,
            mn.status,
            mn.valid_from,
            mn.valid_until,
            mn.created_at
          FROM memory_nodes mn
          JOIN agents a ON a.id = mn.agent_id
          WHERE a.external_id = ${targetAgent}
            AND mn.status = 'active'
            AND mn.valid_until IS NULL
            AND mn.superseded_by IS NULL
          ORDER BY mn.id ASC
          LIMIT ${limit}
        `)
      : await dbClient.execute(sql`
          SELECT
            mn.id,
            a.external_id AS agent_external_id,
            mn.content,
            mn.summary,
            mn.source,
            mn.source_type,
            mn.chunk_index,
            mn.priority,
            mn.resonance_score,
            mn.entities,
            mn.semantic_tags,
            mn.status,
            mn.valid_from,
            mn.valid_until,
            mn.created_at
          FROM memory_nodes mn
          JOIN agents a ON a.id = mn.agent_id
          WHERE mn.status = 'active'
            AND mn.valid_until IS NULL
            AND mn.superseded_by IS NULL
          ORDER BY mn.id ASC
          LIMIT ${limit}
        `);

  const rows = (queryResult.rows ?? []) as unknown as ExportQueryRow[];
  const records: OverseerBridgeRecord[] = [];
  let skippedEcho = 0;
  let skippedPriority = 0;
  let skippedSecret = 0;

  for (const row of rows) {
    const rawTags = Array.isArray(row.semantic_tags) ? row.semantic_tags : [];
    const rawEntities = Array.isArray(row.entities) ? row.entities : [];

    if (isOverseerProvenance(undefined, row.source, rawTags)) {
      skippedEcho++;
      continue;
    }

    const priority = Number(row.priority ?? 2);
    const isAlwaysFollow = rawTags.some((t) => t.toLowerCase() === "always_follow");
    if (priority <= 0 || priority >= 4 || isAlwaysFollow) {
      skippedPriority++;
      continue;
    }

    if (
      containsSecretPayload({
        content: row.content,
        summary: row.summary,
        source: row.source,
        entities: rawEntities,
        tags: rawTags,
      })
    ) {
      skippedSecret++;
      continue;
    }

    const projectTag = rawTags.find((t) => t.startsWith("project:"));
    const resolvedProject = projectTag
      ? projectTag.slice("project:".length) || defaultProject
      : defaultProject;

    if (options.project && resolvedProject !== options.project) {
      continue;
    }

    const publicTags = rawTags.filter(
      (t) =>
        !t.startsWith("provenance:") &&
        !t.startsWith("project:") &&
        !t.startsWith("external_id:") &&
        !t.startsWith("content_sha:"),
    );

    const normConfidence = Number(
      Math.min(1.0, Math.max(0.05, Number(row.resonance_score ?? 5.0) / 10.0)).toFixed(4),
    );

    records.push({
      project: resolvedProject,
      agent: row.agent_external_id,
      provenance: "cortex",
      cortex_id: String(row.id),
      external_id: `cortex:node:${row.id}`,
      content: row.content,
      content_sha: computeContentSha(row.content),
      summary: row.summary ?? undefined,
      source: row.source ?? `cortex:${row.agent_external_id}/${row.id}`,
      source_type: row.source_type ?? "note",
      chunk_index: Number(row.chunk_index ?? 0),
      priority,
      confidence: normConfidence,
      resonance: normConfidence,
      entities: rawEntities,
      tags: publicTags,
      status: "active",
      valid_from: toIso(row.valid_from),
      valid_until: toIso(row.valid_until),
      created_at: toIso(row.created_at) ?? new Date().toISOString(),
    });
  }

  return {
    records,
    jsonl: serializeOverseerJsonl(records),
    exported: records.length,
    skippedEcho,
    skippedPriority,
    skippedSecret,
  };
}

interface ExistingAgentNodeRow {
  id: number;
  content: string;
  source: string | null;
  entities: string[] | null;
  semantic_tags: string[] | null;
}

async function upsertBridgeSynapse(
  dbClient: CortexDbClient,
  nodeA: number,
  nodeB: number,
  connectionType: string,
  strength: number,
): Promise<void> {
  if (nodeA === nodeB) return;
  const memA = Math.min(nodeA, nodeB);
  const memB = Math.max(nodeA, nodeB);
  const clamped = Math.min(0.95, Math.max(0.4, strength));

  await dbClient
    .insert(schema.memorySynapses)
    .values({
      memoryA: memA,
      memoryB: memB,
      connectionType,
      connectionStrength: clamped,
      decayRate: 0.008,
    })
    .onConflictDoUpdate({
      target: [
        schema.memorySynapses.memoryA,
        schema.memorySynapses.memoryB,
        schema.memorySynapses.connectionType,
      ],
      set: {
        connectionStrength: sql`GREATEST(memory_synapses.connection_strength, ${clamped})`,
        activationCount: sql`memory_synapses.activation_count + 1`,
        lastActivatedAt: sql`NOW()`,
      },
    });
}

/**
 * Import Overseer memory nodes and `[done]` swarm episodes (`source_type = "swarm_episode"`)
 * into Cortex with `provenance = "overseer"`:
 *
 * - Strictly skips echo loops (`provenance === "cortex"` / `"cortex:*"`).
 * - Strictly rejects `P0` / `P4` / `always_follow` and any secret-matching payloads.
 * - Deduplicates idempotently per agent via `external_id` and `content_sha`.
 * - Encodes DG sparse codes (`hippocampal_codes`) and forms Hebbian/CA3 synapses
 *   (`connection_strength >= 0.60`) across co-occurring entities and file paths so
 *   2-hop CA3 recall (`patternComplete` / `cortex_search`) surfaces related swarm episodes.
 */
export async function importFromOverseer(
  dbClient: CortexDbClient = defaultDb,
  recordsInput: OverseerBridgeRecord[] | string,
  options: ImportFromOverseerOptions = {},
): Promise<ImportFromOverseerResult> {
  const rawRecords =
    typeof recordsInput === "string" ? parseOverseerJsonl(recordsInput) : recordsInput;

  const result: ImportFromOverseerResult = {
    read: rawRecords.length,
    imported: 0,
    importedIds: [],
    duplicates: 0,
    skippedEcho: 0,
    rejectedPriority: 0,
    rejectedSecret: 0,
    synapsesFormed: 0,
    swarmEpisodesImported: 0,
  };

  if (rawRecords.length === 0) {
    return result;
  }

  interface ValidatedCandidate {
    record: OverseerBridgeRecord;
    agentExternalId: string;
    project: string;
    content: string;
    contentSha: string;
    externalId?: string;
    source: string;
    sourceType: string;
    priority: number;
    resonanceScore: number;
    entities: string[];
    filePaths: string[];
    tags: string[];
    isSwarmEpisode: boolean;
  }

  const candidates: ValidatedCandidate[] = [];
  const seenBatchKeys = new Set<string>();

  for (const rec of rawRecords) {
    const incomingTags = [
      ...(Array.isArray(rec.tags) ? rec.tags : []),
      ...(Array.isArray(rec.semantic_tags) ? rec.semantic_tags : []),
    ];

    // 1. Echo-loop guard: never re-import Cortex-originated engrams.
    if (isCortexProvenance(rec.provenance, incomingTags)) {
      result.skippedEcho++;
      continue;
    }

    // 2. Priority & constitutional guardrail rejection (P0 and P4 strictly rejected).
    const priority = rec.priority ?? 2;
    const hasAlwaysFollow = incomingTags.some((t) => t.toLowerCase() === "always_follow");
    if (
      !Number.isInteger(priority) ||
      priority <= 0 ||
      priority >= 4 ||
      hasAlwaysFollow
    ) {
      result.rejectedPriority++;
      continue;
    }

    // 3. Secret & credential-file payload rejection BEFORE any embedding or DB write.
    if (containsSecretPayload(rec)) {
      result.rejectedSecret++;
      continue;
    }

    const content = (rec.content ?? "").trim();
    if (!content) continue;

    const agentExternalId = (
      rec.agent?.trim() ||
      rec.agent_id?.trim() ||
      options.defaultAgentId?.trim() ||
      "arlo"
    );
    const project = rec.project?.trim() || options.defaultProject?.trim() || "overseer";
    const contentSha =
      rec.content_sha?.trim() && rec.content_sha.trim().length >= 16
        ? computeContentSha(content)
        : computeContentSha(content);
    const externalId = rec.external_id?.trim() || undefined;

    const batchShaKey = `${agentExternalId}::sha::${contentSha}`;
    const batchExtKey = externalId ? `${agentExternalId}::ext::${externalId}` : null;
    if (seenBatchKeys.has(batchShaKey) || (batchExtKey && seenBatchKeys.has(batchExtKey))) {
      result.duplicates++;
      continue;
    }
    seenBatchKeys.add(batchShaKey);
    if (batchExtKey) seenBatchKeys.add(batchExtKey);

    const isSwarmEpisode =
      rec.source_type === "swarm_episode" ||
      incomingTags.some((t) => t.toLowerCase() === "swarm_episode") ||
      (/\[done\]/i.test(content) && /\bswarm\b/i.test(content));

    const sourceType = isSwarmEpisode
      ? "swarm_episode"
      : (rec.source_type?.trim() || "overseer_note").slice(0, 64);

    const source =
      rec.source?.trim() ||
      `overseer:${project}/${externalId ?? contentSha.slice(0, 16)}`;

    // Combine fast NER entities + explicit Overseer entities + repository file paths.
    const fastEntities = await extractEntities(content);
    const { filePaths, mergedEntities } = extractFilePathsAndKeys(content, source, [
      ...(rec.entities ?? []),
      ...fastEntities,
    ]);

    const autoTags = extractSemanticTags(content);
    const tagSet = new Set<string>([
      "provenance:overseer",
      `project:${project}`,
      `content_sha:${contentSha}`,
      ...incomingTags.filter((t) => !t.startsWith("provenance:")),
      ...autoTags,
    ]);
    if (rec.provenance && rec.provenance.trim().toLowerCase().startsWith("overseer:")) {
      tagSet.add(`provenance:${rec.provenance.trim()}`);
    }
    if (externalId) {
      tagSet.add(`external_id:${externalId}`);
    }
    if (isSwarmEpisode) {
      tagSet.add("swarm_episode");
    }

    // Map Overseer [0..1] resonance / confidence onto Cortex's [0..10] resonance_score scale.
    const rawConf = rec.confidence ?? rec.resonance ?? 0.65;
    const scaledResonance =
      rawConf <= 1.0
        ? Math.min(10.0, Math.max(1.0, rawConf * 10.0))
        : Math.min(10.0, Math.max(1.0, rawConf));

    candidates.push({
      record: rec,
      agentExternalId,
      project,
      content,
      contentSha,
      externalId,
      source,
      sourceType,
      priority,
      resonanceScore: scaledResonance,
      entities: mergedEntities,
      filePaths,
      tags: Array.from(tagSet),
      isSwarmEpisode,
    });
  }

  if (candidates.length === 0) {
    return result;
  }

  // Group by agentExternalId so agent namespaces remain strictly isolated.
  const byAgent = new Map<string, ValidatedCandidate[]>();
  for (const cand of candidates) {
    const list = byAgent.get(cand.agentExternalId) ?? [];
    list.push(cand);
    byAgent.set(cand.agentExternalId, list);
  }

  const embedFn = options.embedder ?? embedTexts;

  for (const [agentExternalId, group] of byAgent.entries()) {
    const agentId = (await resolveOrCreateAgentId(dbClient, agentExternalId, true))!;

    // Load existing active memories for this agent once for deduplication + Hebbian file/entity linking.
    const existingRes = await dbClient.execute(sql`
      SELECT id, content, source, entities, semantic_tags
      FROM memory_nodes
      WHERE agent_id = ${agentId}
        AND status = 'active'
        AND valid_until IS NULL
    `);
    const existingNodes = (existingRes.rows ?? []) as unknown as ExistingAgentNodeRow[];

    const existingShaSet = new Set<string>();
    const existingExtSet = new Set<string>();
    for (const ex of existingNodes) {
      existingShaSet.add(computeContentSha(ex.content));
      for (const tag of ex.semantic_tags ?? []) {
        if (tag.startsWith("content_sha:")) {
          existingShaSet.add(tag.slice("content_sha:".length));
        } else if (tag.startsWith("external_id:")) {
          existingExtSet.add(tag.slice("external_id:".length));
        }
      }
    }

    const toInsert = group.filter((cand) => {
      if (existingShaSet.has(cand.contentSha)) {
        result.duplicates++;
        return false;
      }
      if (cand.externalId && existingExtSet.has(cand.externalId)) {
        result.duplicates++;
        return false;
      }
      return true;
    });

    if (toInsert.length === 0) continue;

    const embeddings = await embedFn(toInsert.map((c) => c.content));
    if (embeddings.length !== toInsert.length) {
      throw new Error(
        `Embedder returned ${embeddings.length} vectors for ${toInsert.length} Overseer records`,
      );
    }

    const newlyInserted: Array<{
      id: number;
      cand: ValidatedCandidate;
      entityLowerSet: Set<string>;
      filePathLowerSet: Set<string>;
    }> = [];

    for (let i = 0; i < toInsert.length; i++) {
      const cand = toInsert[i];
      const dense = embeddings[i];
      const sparseCode = dgEncode(dense);
      const noveltyScore = cand.record.confidence ?? 0.65;

      const [inserted] = await dbClient
        .insert(schema.memoryNodes)
        .values({
          agentId,
          content: cand.content,
          summary: cand.record.summary ?? null,
          source: cand.source,
          sourceType: cand.sourceType,
          chunkIndex: cand.record.chunk_index ?? 0,
          embedding: dense,
          entities: cand.entities,
          semanticTags: cand.tags,
          priority: cand.priority,
          resonanceScore: cand.resonanceScore,
          status: "active",
          validFrom: cand.record.valid_from ? new Date(cand.record.valid_from) : new Date(),
        })
        .returning({ id: schema.memoryNodes.id });

      await dbClient.execute(
        sql`UPDATE memory_nodes SET novelty_score = ${noveltyScore} WHERE id = ${inserted.id}`,
      );

      await dbClient.insert(schema.hippocampalCodes).values({
        memoryId: inserted.id,
        agentId,
        sparseIndices: sparseCode.indices,
        sparseValues: sparseCode.values,
        sparseDim: sparseCode.dim,
        noveltyScore,
      });

      const { vector: ev, salience } = analyzeValence(cand.content);
      await dbClient.insert(schema.emotionalValence).values({
        memoryId: inserted.id,
        agentId,
        valence: ev.valence,
        arousal: ev.arousal,
        dominance: ev.dominance,
        certainty: cand.record.confidence ?? ev.certainty,
        relevance: ev.relevance,
        urgency: ev.urgency,
        intensity: salience.intensity,
        decayResistance: salience.decayResistance,
        recallBoost: salience.recallBoost,
        dominantDimension: salience.dominantDimension,
      });

      result.imported++;
      result.importedIds.push(inserted.id);
      if (cand.isSwarmEpisode) {
        result.swarmEpisodesImported++;
      }

      newlyInserted.push({
        id: inserted.id,
        cand,
        entityLowerSet: new Set(cand.entities.map((e) => e.toLowerCase())),
        filePathLowerSet: new Set(cand.filePaths.map((fp) => fp.toLowerCase())),
      });
    }

    // Hebbian / CA3 synapse formation across co-occurring entities & repository file paths:
    // 1. Link newly imported nodes <-> existing active agent memories.
    const preparedExisting = existingNodes.map((ex) => {
      const { filePaths, mergedEntities } = extractFilePathsAndKeys(
        ex.content,
        ex.source,
        ex.entities ?? [],
      );
      return {
        id: ex.id,
        entityLowerSet: new Set(mergedEntities.map((e) => e.toLowerCase())),
        filePathLowerSet: new Set(filePaths.map((fp) => fp.toLowerCase())),
      };
    });

    const seenPairs = new Set<string>();
    const linkPairIfShared = async (
      aId: number,
      aEntities: Set<string>,
      aPaths: Set<string>,
      bId: number,
      bEntities: Set<string>,
      bPaths: Set<string>,
    ) => {
      if (aId === bId) return;
      const pairKey = `${Math.min(aId, bId)}:${Math.max(aId, bId)}`;
      if (seenPairs.has(pairKey)) return;

      let sharedPaths = 0;
      for (const fp of aPaths) {
        if (bPaths.has(fp)) sharedPaths++;
      }
      let sharedEntities = 0;
      for (const ent of aEntities) {
        if (bEntities.has(ent)) sharedEntities++;
      }

      const totalShared = sharedPaths + sharedEntities;
      if (totalShared <= 0) return;

      seenPairs.add(pairKey);
      // Strength >= 0.60 (well above CA3's EXPAND_SYNAPSE_STRENGTH = 0.35) with Hebbian boost
      // when co-occurring file paths are shared.
      const baseStrength = sharedPaths > 0 ? 0.68 : 0.6;
      const strength = Math.min(0.95, baseStrength + 0.08 * (totalShared - 1));
      await upsertBridgeSynapse(dbClient, aId, bId, "entity_shared", strength);
      result.synapsesFormed++;
    };

    for (const nw of newlyInserted) {
      for (const ex of preparedExisting) {
        await linkPairIfShared(
          nw.id,
          nw.entityLowerSet,
          nw.filePathLowerSet,
          ex.id,
          ex.entityLowerSet,
          ex.filePathLowerSet,
        );
      }
    }

    // 2. Link newly imported nodes <-> fellow newly imported nodes sharing entities/file paths.
    for (let i = 0; i < newlyInserted.length; i++) {
      for (let j = i + 1; j < newlyInserted.length; j++) {
        await linkPairIfShared(
          newlyInserted[i].id,
          newlyInserted[i].entityLowerSet,
          newlyInserted[i].filePathLowerSet,
          newlyInserted[j].id,
          newlyInserted[j].entityLowerSet,
          newlyInserted[j].filePathLowerSet,
        );
      }
    }
  }

  return result;
}
