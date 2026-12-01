import { beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as schema from "../db/schema.js";
import { dgEncode } from "../hippocampus/dentate-gyrus.js";

interface StoredAgent {
  id: number;
  externalId: string;
  name: string;
  ownerId: string;
}

interface StoredNode {
  id: number;
  agentId: number;
  content: string;
  summary: string | null;
  source: string | null;
  sourceType: string | null;
  chunkIndex: number;
  embedding: number[];
  entities: string[];
  semanticTags: string[];
  priority: number;
  resonanceScore: number;
  noveltyScore: number | null;
  status: string;
  validFrom: Date | null;
  validUntil: Date | null;
  supersededBy: number | null;
  createdAt: Date;
}

interface StoredHippocampalCode {
  id: number;
  memoryId: number;
  agentId: number;
  sparseIndices: number[];
  sparseValues: number[];
  sparseDim: number;
  noveltyScore: number | null;
}

interface StoredSynapse {
  memoryA: number;
  memoryB: number;
  connectionType: string;
  connectionStrength: number;
  activationCount: number;
}

let agentsStore: StoredAgent[] = [];
let nodesStore: StoredNode[] = [];
let hcStore: StoredHippocampalCode[] = [];
let synapsesStore: StoredSynapse[] = [];
let valenceStore: Array<Record<string, unknown>> = [];
let embedCallInputs: string[][] = [];
let nextAgentId = 1;
let nextNodeId = 100;
let nextHcId = 1;

/**
 * Deterministic orthogonal-by-topic 1024-dim embedder so unrelated topics have zero
 * accidental DG overlap and 2-hop CA3 recall must genuinely traverse `memory_synapses`.
 */
function deterministicEmbed1024(text: string): number[] {
  const vec = new Array<number>(1024).fill(0);
  const lower = text.toLowerCase();

  // Partition 1024 dims into disjoint topic bands so unrelated texts share 0 DG winners.
  let bandStart = 768;
  if (lower.includes("sync stall") || lower.includes("atomic files")) {
    bandStart = 0;
  } else if (lower.includes("episode export") || lower.includes("pairs with")) {
    bandStart = 256;
  } else if (lower.includes("board distillation") || lower.includes("multi-agent wave")) {
    bandStart = 512;
  }

  const tokens = lower.split(/[^a-z0-9]+/).filter((t) => t.length > 1);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    let hash = 2166136261;
    for (let c = 0; c < tok.length; c++) {
      hash ^= tok.charCodeAt(c);
      hash = Math.imul(hash, 16777619);
    }
    for (let k = 0; k < 8; k++) {
      const slot = bandStart + ((Math.abs(hash + k * 31) % 256 + 256) % 256);
      vec[slot] += 1.0 / (1 + k * 0.15);
    }
  }

  let normSq = 0;
  for (const v of vec) normSq += v * v;
  const norm = Math.sqrt(normSq) || 1;
  return vec.map((v) => v / norm);
}

function renderSql(node: unknown, params: unknown[], isLiteral = false): string {
  if (node === null || node === undefined) {
    if (!isLiteral) {
      params.push(node);
      return "?";
    }
    return "";
  }
  if (typeof node === "string") {
    if (isLiteral) return node;
    params.push(node);
    return "?";
  }
  if (Array.isArray(node)) {
    return node.map((n) => renderSql(n, params, isLiteral)).join("");
  }
  if (typeof node === "object" && "queryChunks" in node) {
    return (node as { queryChunks: unknown[] }).queryChunks
      .map((c) => renderSql(c, params, false))
      .join("");
  }
  if (typeof node === "object" && "encoder" in node && "value" in node) {
    params.push((node as { value: unknown }).value);
    return "?";
  }
  if (
    typeof node === "object" &&
    "value" in node &&
    Array.isArray((node as { value: unknown }).value)
  ) {
    return renderSql((node as { value: unknown }).value, params, true);
  }
  params.push(node);
  return "?";
}

function parseIntArrayLiteral(sqlText: string, regex: RegExp): number[] {
  const m = sqlText.match(regex);
  if (!m || !m[1].trim()) return [];
  return m[1]
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
}

function parseRealArrayLiteral(sqlText: string, regex: RegExp): number[] {
  const m = sqlText.match(regex);
  if (!m || !m[1].trim()) return [];
  return m[1]
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
}

function handleRawExecute(query: unknown): { rows: Record<string, unknown>[]; rowCount: number } {
  const params: unknown[] = [];
  const text = renderSql(query, params).replace(/\s+/g, " ").trim();

  // 1. exportForOverseer JOIN query
  if (/FROM memory_nodes mn JOIN agents a ON a\.id = mn\.agent_id/i.test(text)) {
    const hasAgentFilter = /WHERE a\.external_id = \?/i.test(text);
    const targetExt = hasAgentFilter ? String(params[0]) : null;
    const limit = Number(params[hasAgentFilter ? 1 : 0] ?? 500);

    const rows = nodesStore
      .filter((n) => {
        const ag = agentsStore.find((a) => a.id === n.agentId);
        if (!ag) return false;
        if (targetExt && ag.externalId !== targetExt) return false;
        return n.status === "active" && n.validUntil === null && n.supersededBy === null;
      })
      .sort((a, b) => a.id - b.id)
      .slice(0, limit)
      .map((n) => {
        const ag = agentsStore.find((a) => a.id === n.agentId)!;
        return {
          id: n.id,
          agent_external_id: ag.externalId,
          content: n.content,
          summary: n.summary,
          source: n.source,
          source_type: n.sourceType,
          chunk_index: n.chunkIndex,
          priority: n.priority,
          resonance_score: n.resonanceScore,
          entities: n.entities,
          semantic_tags: n.semanticTags,
          status: n.status,
          valid_from: n.validFrom,
          valid_until: n.validUntil,
          created_at: n.createdAt,
        };
      });
    return { rows, rowCount: rows.length };
  }

  // 2. importFromOverseer existing active agent nodes query
  if (/SELECT id, content, source, entities, semantic_tags FROM memory_nodes WHERE agent_id = \?/i.test(text)) {
    const agentId = Number(params[0]);
    const rows = nodesStore
      .filter((n) => n.agentId === agentId && n.status === "active" && n.validUntil === null)
      .map((n) => ({
        id: n.id,
        content: n.content,
        source: n.source,
        entities: n.entities,
        semantic_tags: n.semanticTags,
      }));
    return { rows, rowCount: rows.length };
  }

  // 3. UPDATE memory_nodes SET novelty_score = ? WHERE id = ?
  if (/UPDATE memory_nodes SET novelty_score = \? WHERE id = \?/i.test(text)) {
    const novelty = Number(params[0]);
    const id = Number(params[1]);
    const node = nodesStore.find((n) => n.id === id);
    if (node) node.noveltyScore = novelty;
    return { rows: [], rowCount: node ? 1 : 0 };
  }

  // 4. CA3 initial sparse overlap query (`findSparseOverlapMatches`)
  if (/FROM hippocampal_codes hc/i.test(text) && /overlap_scores/i.test(text)) {
    const agentId = Number(params[0]);
    const topN = Number(params[params.length - 1] ?? 20);
    const qIndices = parseIntArrayLiteral(text, /unnest\(ARRAY\[([\d,\s]*)\]::int\[\]\)/i);
    const qValues = parseRealArrayLiteral(text, /unnest\(ARRAY\[([\d.,\s+-eE]*)\]::real\[\]\)/i);
    const qMap = new Map<number, number>();
    qIndices.forEach((idx, i) => qMap.set(idx, qValues[i] ?? 0.05));

    const rows = hcStore
      .filter((hc) => {
        if (hc.agentId !== agentId) return false;
        const node = nodesStore.find((n) => n.id === hc.memoryId);
        return Boolean(node && node.agentId === agentId && node.status === "active" && node.validUntil === null);
      })
      .map((hc) => {
        let score = 0;
        hc.sparseIndices.forEach((idx, i) => {
          const qv = qMap.get(idx);
          if (qv !== undefined) {
            score += Math.min(qv, hc.sparseValues[i] ?? 0.05);
          }
        });
        return { memory_id: hc.memoryId, overlap_score: score };
      })
      .filter((r) => r.overlap_score > 0)
      .sort((a, b) => b.overlap_score - a.overlap_score)
      .slice(0, topN);
    return { rows, rowCount: rows.length };
  }

  // 5. CA3 single hippocampal_code lookup (`computeSingleOverlap`)
  if (/SELECT hc\.sparse_indices, hc\.sparse_values FROM hippocampal_codes hc/i.test(text)) {
    const memId = Number(params[0]);
    const agentId = Number(params[1]);
    const hc = hcStore.find((item) => {
      if (item.memoryId !== memId || item.agentId !== agentId) return false;
      const node = nodesStore.find((n) => n.id === memId);
      return Boolean(node && node.agentId === agentId && node.status === "active" && node.validUntil === null);
    });
    if (!hc) return { rows: [], rowCount: 0 };
    return {
      rows: [{ sparse_indices: hc.sparseIndices, sparse_values: hc.sparseValues }],
      rowCount: 1,
    };
  }

  // 6. CA3 loadSynapseGraph query
  if (/SELECT ms\.memory_a, ms\.memory_b, ms\.connection_strength FROM memory_synapses ms/i.test(text)) {
    const frontierIds = new Set(parseIntArrayLiteral(text, /ARRAY\[([\d,\s]*)\]::int\[\]/i));
    const minStrength = Number(params[0] ?? 0.15);
    const agentId = Number(params[1]);

    const rows = synapsesStore
      .filter((ms) => {
        if (!frontierIds.has(ms.memoryA) && !frontierIds.has(ms.memoryB)) return false;
        if (ms.connectionStrength < minStrength) return false;
        const na = nodesStore.find((n) => n.id === ms.memoryA);
        const nb = nodesStore.find((n) => n.id === ms.memoryB);
        if (!na || !nb) return false;
        return (
          na.agentId === agentId &&
          na.status === "active" &&
          na.validUntil === null &&
          nb.agentId === agentId &&
          nb.status === "active" &&
          nb.validUntil === null
        );
      })
      .map((ms) => ({
        memory_a: ms.memoryA,
        memory_b: ms.memoryB,
        connection_strength: ms.connectionStrength,
      }));
    return { rows, rowCount: rows.length };
  }

  return { rows: [], rowCount: 0 };
}

const mockDb = {
  execute: async (q: unknown) => handleRawExecute(q),
  select: () => ({
    from: (table: unknown) => ({
      where: async (cond: unknown) => {
        if (table === schema.agents) {
          const params: unknown[] = [];
          renderSql(cond, params);
          const extId = String(params[params.length - 1] ?? "");
          return agentsStore.filter((a) => a.externalId === extId);
        }
        return [];
      },
    }),
  }),
  insert: (table: unknown) => ({
    values: (vals: Record<string, unknown>) => {
      if (table === schema.agents) {
        return {
          returning: async () => {
            const created: StoredAgent = {
              id: nextAgentId++,
              externalId: String(vals.externalId),
              name: String(vals.name),
              ownerId: String(vals.ownerId ?? "rez"),
            };
            agentsStore.push(created);
            return [created];
          },
        };
      }

      if (table === schema.memoryNodes) {
        return {
          returning: async () => {
            const created: StoredNode = {
              id: nextNodeId++,
              agentId: Number(vals.agentId),
              content: String(vals.content),
              summary: (vals.summary as string | null) ?? null,
              source: (vals.source as string | null) ?? null,
              sourceType: (vals.sourceType as string | null) ?? null,
              chunkIndex: Number(vals.chunkIndex ?? 0),
              embedding: (vals.embedding as number[]) ?? [],
              entities: (vals.entities as string[]) ?? [],
              semanticTags: (vals.semanticTags as string[]) ?? [],
              priority: Number(vals.priority ?? 2),
              resonanceScore: Number(vals.resonanceScore ?? 5),
              noveltyScore: null,
              status: String(vals.status ?? "active"),
              validFrom: (vals.validFrom as Date | null) ?? new Date(),
              validUntil: (vals.validUntil as Date | null) ?? null,
              supersededBy: null,
              createdAt: new Date(),
            };
            nodesStore.push(created);
            return [{ id: created.id }];
          },
        };
      }

      if (table === schema.hippocampalCodes) {
        const created: StoredHippocampalCode = {
          id: nextHcId++,
          memoryId: Number(vals.memoryId),
          agentId: Number(vals.agentId),
          sparseIndices: (vals.sparseIndices as number[]) ?? [],
          sparseValues: (vals.sparseValues as number[]) ?? [],
          sparseDim: Number(vals.sparseDim ?? 4096),
          noveltyScore: (vals.noveltyScore as number | null) ?? null,
        };
        hcStore.push(created);
        return Promise.resolve([created]);
      }

      if (table === schema.emotionalValence) {
        valenceStore.push(vals);
        return Promise.resolve([vals]);
      }

      if (table === schema.memorySynapses) {
        const memA = Number(vals.memoryA);
        const memB = Number(vals.memoryB);
        const connType = String(vals.connectionType);
        const strength = Number(vals.connectionStrength);
        const applyUpsert = () => {
          const existing = synapsesStore.find(
            (s) => s.memoryA === memA && s.memoryB === memB && s.connectionType === connType,
          );
          if (existing) {
            existing.connectionStrength = Math.max(existing.connectionStrength, strength);
            existing.activationCount += 1;
          } else {
            synapsesStore.push({
              memoryA: memA,
              memoryB: memB,
              connectionType: connType,
              connectionStrength: strength,
              activationCount: 1,
            });
          }
        };
        return {
          onConflictDoUpdate: async () => {
            applyUpsert();
            return [];
          },
        };
      }

      return Promise.resolve([]);
    },
  }),
};

jest.unstable_mockModule("../db/index.js", () => ({
  schema,
  initDatabase: async () => undefined,
  db: mockDb,
}));

jest.unstable_mockModule("../ingestion/embeddings.js", () => ({
  embedTexts: async (texts: string[]) => {
    embedCallInputs.push(texts);
    return texts.map(deterministicEmbed1024);
  },
  embedQuery: async (q: string) => deterministicEmbed1024(q),
}));

let exportForOverseer: typeof import("../sync/overseer-bridge.js").exportForOverseer;
let importFromOverseer: typeof import("../sync/overseer-bridge.js").importFromOverseer;
let parseOverseerJsonl: typeof import("../sync/overseer-bridge.js").parseOverseerJsonl;
let containsSecretPayload: typeof import("../sync/overseer-bridge.js").containsSecretPayload;
let patternComplete: typeof import("../hippocampus/ca3-pattern-completion.js").patternComplete;
let createServer: typeof import("../mcp/server.js").createServer;
let registerTools: typeof import("../mcp/server.js").registerTools;
let CORTEX_READ_ONLY_TOOLS: typeof import("../mcp/http-server.js").CORTEX_READ_ONLY_TOOLS;

beforeAll(async () => {
  ({
    exportForOverseer,
    importFromOverseer,
    parseOverseerJsonl,
    containsSecretPayload,
  } = await import("../sync/overseer-bridge.js"));
  ({ patternComplete } = await import("../hippocampus/ca3-pattern-completion.js"));
  ({ createServer, registerTools } = await import("../mcp/server.js"));
  ({ CORTEX_READ_ONLY_TOOLS } = await import("../mcp/http-server.js"));
});

beforeEach(() => {
  agentsStore = [];
  nodesStore = [];
  hcStore = [];
  synapsesStore = [];
  valenceStore = [];
  embedCallInputs = [];
  nextAgentId = 1;
  nextNodeId = 100;
  nextHcId = 1;
});

function seedNode(partial: Partial<StoredNode> & { agentExternalId: string; content: string }): StoredNode {
  let agent = agentsStore.find((a) => a.externalId === partial.agentExternalId);
  if (!agent) {
    agent = {
      id: nextAgentId++,
      externalId: partial.agentExternalId,
      name: partial.agentExternalId,
      ownerId: "rez",
    };
    agentsStore.push(agent);
  }
  const embedding = partial.embedding ?? deterministicEmbed1024(partial.content);
  const node: StoredNode = {
    id: nextNodeId++,
    agentId: agent.id,
    content: partial.content,
    summary: partial.summary ?? null,
    source: partial.source ?? "session",
    sourceType: partial.sourceType ?? "note",
    chunkIndex: partial.chunkIndex ?? 0,
    embedding,
    entities: partial.entities ?? [],
    semanticTags: partial.semanticTags ?? [],
    priority: partial.priority ?? 2,
    resonanceScore: partial.resonanceScore ?? 8.2,
    noveltyScore: partial.noveltyScore ?? 0.7,
    status: partial.status ?? "active",
    validFrom: partial.validFrom ?? new Date("2026-11-15T00:00:00Z"),
    validUntil: partial.validUntil ?? null,
    supersededBy: partial.supersededBy ?? null,
    createdAt: partial.createdAt ?? new Date("2026-11-15T00:00:00Z"),
  };
  nodesStore.push(node);

  const sparse = dgEncode(embedding);
  hcStore.push({
    id: nextHcId++,
    memoryId: node.id,
    agentId: agent.id,
    sparseIndices: sparse.indices,
    sparseValues: sparse.values,
    sparseDim: sparse.dim,
    noveltyScore: node.noveltyScore,
  });
  return node;
}

describe("Overseer <-> Cortex bidirectional bridge & swarm episode synapses", () => {
  it("exports P1-P3 Cortex memories with cortex_id/confidence/entities/tags while skipping echo, P0/P4, and secrets", async () => {
    const validP1 = seedNode({
      agentExternalId: "arlo",
      content: "Architecture ruling: hybrid RRF combines dense cosine, FTS, and CA3.",
      priority: 1,
      resonanceScore: 8.5,
      entities: ["ADR-001", "src/mcp/server.ts"],
      semanticTags: ["hippocampus", "rrf", "project:overseer"],
    });
    const validP3 = seedNode({
      agentExternalId: "arlo",
      content: "Session note: verified Dentate Gyrus sparse winners stay deterministic.",
      priority: 3,
      resonanceScore: 6.0,
      entities: ["src/hippocampus/dentate-gyrus.ts"],
      semanticTags: ["dg"],
    });

    // Excluded: P0, P4, always_follow
    seedNode({
      agentExternalId: "arlo",
      content: "P0 constitutional rule must stay local.",
      priority: 0,
    });
    seedNode({
      agentExternalId: "arlo",
      content: "P4 scratch pad entry.",
      priority: 4,
    });
    seedNode({
      agentExternalId: "arlo",
      content: "Guardrail tagged always_follow.",
      priority: 2,
      semanticTags: ["always_follow"],
    });

    // Excluded: Overseer echo node
    seedNode({
      agentExternalId: "arlo",
      content: "Previously imported Overseer swarm episode.",
      priority: 2,
      source: "overseer:swarm:swm_1",
      semanticTags: ["provenance:overseer", "swarm_episode"],
    });

    // Excluded: secret & credential-file payloads
    const fakeKey = `sk-${"AbCdEfGhIjKlMnOpQrStUvWxYz12"}`;
    seedNode({
      agentExternalId: "arlo",
      content: `Leaked key ${fakeKey} must never export.`,
      priority: 2,
    });
    seedNode({
      agentExternalId: "arlo",
      content: "Credential file reference.",
      source: "config/secrets.toml",
      priority: 2,
    });

    const exported = await exportForOverseer(mockDb as never, {
      agentId: "arlo",
    });

    expect(exported.exported).toBe(2);
    expect(exported.skippedEcho).toBe(1);
    expect(exported.skippedPriority).toBe(3);
    expect(exported.skippedSecret).toBe(2);

    const parsed = parseOverseerJsonl(exported.jsonl);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      project: "overseer",
      agent: "arlo",
      provenance: "cortex",
      cortex_id: String(validP1.id),
      priority: 1,
      confidence: 0.85,
      entities: ["ADR-001", "src/mcp/server.ts"],
      tags: ["hippocampus", "rrf"],
    });
    expect(parsed[1]).toMatchObject({
      project: "cortex",
      agent: "arlo",
      provenance: "cortex",
      cortex_id: String(validP3.id),
      priority: 3,
      confidence: 0.6,
    });
  });

  it("prevents echo loops, rejects P0/P4 & secret payloads, and deduplicates idempotently on importFromOverseer", async () => {
    const fakeSk = `sk-${"ZyXwVuTsRqPoNmLkJiHgFeDcBa99"}`;
    const fakeGh = `ghp_${"1234567890abcdefghijKLMNOPQRST"}`;
    const fakeTg = `bot${777888}:${"AaBbCcDdEeFfGgHhIiJjKkLlMmNn"}`;

    expect(containsSecretPayload(fakeSk)).toBe(true);
    expect(containsSecretPayload(fakeGh)).toBe(true);
    expect(containsSecretPayload(fakeTg)).toBe(true);
    expect(containsSecretPayload("C:/ProgramData/Overseer/secrets.toml")).toBe(true);

    const incoming = [
      // Echo loops (`provenance === "cortex"` / `"cortex:*"`)
      {
        project: "overseer",
        agent: "arlo",
        provenance: "cortex",
        content: "Echoed Cortex memory 1.",
        priority: 2,
      },
      {
        project: "overseer",
        agent: "arlo",
        provenance: "cortex:agent:arlo",
        content: "Echoed Cortex memory 2.",
        priority: 2,
      },
      // Priority / always_follow rejections
      {
        project: "overseer",
        agent: "arlo",
        provenance: "overseer",
        content: "Inbound P0 must be rejected.",
        priority: 0,
      },
      {
        project: "overseer",
        agent: "arlo",
        provenance: "overseer",
        content: "Inbound P4 scratch must be rejected.",
        priority: 4,
      },
      {
        project: "overseer",
        agent: "arlo",
        provenance: "overseer",
        content: "Inbound always_follow must be rejected.",
        priority: 2,
        tags: ["always_follow"],
      },
      // Secret & credential-file rejections
      {
        project: "overseer",
        agent: "arlo",
        provenance: "overseer",
        content: `Contains secret ${fakeSk} token`,
        priority: 2,
      },
      {
        project: "overseer",
        agent: "arlo",
        provenance: "overseer",
        content: `Contains bot webhook ${fakeTg}`,
        priority: 2,
      },
      {
        project: "overseer",
        agent: "arlo",
        provenance: "overseer",
        content: "Pointer to auth.json credentials",
        source: "C:/Users/test/.config/auth.json",
        priority: 2,
      },
      // Valid P1 Overseer ruling
      {
        project: "overseer",
        agent: "arlo",
        provenance: "overseer",
        external_id: "ov:node:41",
        content: "Ruling: atomic temp-write + rename governs crates/ov-memory/src/cortex_sync.rs.",
        source: "ask_41",
        source_type: "ruling",
        priority: 1,
        confidence: 0.9,
        entities: ["ADR 0010", "crates/ov-memory/src/cortex_sync.rs"],
        tags: ["ruling"],
      },
      // Valid P2 `[done]` swarm episode
      {
        project: "overseer",
        agent: "arlo",
        provenance: "overseer:swarm:swm_99:coordinator",
        external_id: "ov:node:42",
        content:
          "Swarm episode [done]: landed crates/ov-memory/src/cortex_sync.rs and src/sync/overseer-bridge.ts.",
        source: "swarm:swm_99:msg:12",
        source_type: "swarm_episode",
        priority: 2,
        confidence: 0.85,
        entities: ["crates/ov-memory/src/cortex_sync.rs", "member:cortex-bridge"],
        tags: ["swarm_episode", "overseer"],
      },
    ];

    const res = await importFromOverseer(mockDb as never, incoming);
    expect(res).toMatchObject({
      read: 10,
      imported: 2,
      duplicates: 0,
      skippedEcho: 2,
      rejectedPriority: 3,
      rejectedSecret: 3,
      swarmEpisodesImported: 1,
    });
    expect(res.synapsesFormed).toBe(1); // Shared `crates/ov-memory/src/cortex_sync.rs` between the 2 imported nodes!
    expect(embedCallInputs).toHaveLength(1);
    expect(embedCallInputs[0]).toHaveLength(2); // Rejected payloads never sent to embedder!

    const episodeNode = nodesStore.find((n) => n.sourceType === "swarm_episode")!;
    expect(episodeNode).toBeDefined();
    expect(episodeNode.semanticTags).toEqual(
      expect.arrayContaining([
        "provenance:overseer",
        "swarm_episode",
        "external_id:ov:node:42",
      ]),
    );
    expect(episodeNode.entities).toEqual(
      expect.arrayContaining([
        "crates/ov-memory/src/cortex_sync.rs",
        "src/sync/overseer-bridge.ts",
      ]),
    );

    // Re-importing the exact same records deduplicates cleanly; exporting skips Overseer-originated nodes!
    const second = await importFromOverseer(mockDb as never, incoming);
    expect(second.imported).toBe(0);
    expect(second.duplicates).toBe(2);

    const reExport = await exportForOverseer(mockDb as never, { agentId: "arlo" });
    expect(reExport.exported).toBe(0);
    expect(reExport.skippedEcho).toBe(2);
  });

  it("forms Hebbian/CA3 synapses across co-occurring file paths and surfaces [done] swarm episodes via 2-hop CA3 recall", async () => {
    // Hop 0: Existing Cortex session memory mentioning `crates/ov-memory/src/cortex_sync.rs` in prose
    const hop0Node = seedNode({
      agentExternalId: "arlo",
      content:
        "Investigating sync stall when writing atomic files in crates/ov-memory/src/cortex_sync.rs during Windows rename.",
      priority: 2,
      entities: [], // Even without pre-populated file path entities, bridge extracts file paths from content!
    });

    // Seed 20 unlinked Hop-0-band distractors so `INITIAL_TOP_N = 20` in CA3 is completely filled
    // by Hop-0-band nodes; neither `hop1` nor `hop2` can enter `initialActivation` directly!
    for (let d = 0; d < 20; d++) {
      seedNode({
        agentExternalId: "arlo",
        content: `Unlinked sync stall atomic files diagnostic observation #${d} on Windows rename.`,
        priority: 3,
      });
    }

    // Import Hop 1 (bridge ruling) + Hop 2 (`[done]` swarm episode on an orthogonal topic sharing a file with Hop 1)
    const importRes = await importFromOverseer(mockDb as never, [
      {
        project: "overseer",
        agent: "arlo",
        provenance: "overseer",
        external_id: "ov:node:hop1",
        content:
          "Architecture note: crates/ov-memory/src/cortex_sync.rs pairs with crates/ov-swarm/src/distill.rs for episode export.",
        source_type: "ruling",
        priority: 1,
        confidence: 0.9,
      },
      {
        project: "overseer",
        agent: "arlo",
        provenance: "overseer:swarm:swm_ca3:coordinator",
        external_id: "ov:node:hop2",
        content:
          "Swarm episode [done]: verified board distillation inside crates/ov-swarm/src/distill.rs for multi-agent wave.",
        source_type: "swarm_episode",
        priority: 2,
        confidence: 0.88,
        entities: ["crates/ov-swarm/src/distill.rs", "member:swarm-engine"],
        tags: ["swarm_episode"],
      },
    ]);

    expect(importRes.imported).toBe(2);
    expect(importRes.swarmEpisodesImported).toBe(1);
    expect(importRes.synapsesFormed).toBe(2); // hop0 <-> hop1 AND hop1 <-> hop2!

    const hop1Id = importRes.importedIds[0];
    const hop2EpisodeId = importRes.importedIds[1];

    // Query matches ONLY Hop-0's topic band ("sync stall atomic files"); `hop1` and `hop2Episode`
    // sit outside `INITIAL_TOP_N = 20` (`sparseOverlap === 0`) and are pulled in via 2-hop CA3 spread!
    const queryVec = deterministicEmbed1024(
      "Investigating sync stall when writing atomic files on Windows rename",
    );
    const completions = await patternComplete(hop0Node.agentId, queryVec, 30);

    const byId = new Map(completions.map((c) => [c.memoryId, c]));
    expect(byId.has(hop0Node.id)).toBe(true);
    expect(byId.has(hop1Id)).toBe(true);
    expect(byId.has(hop2EpisodeId)).toBe(true);

    const episodeHit = byId.get(hop2EpisodeId)!;
    expect(episodeHit.sparseOverlap).toBe(0); // Reached purely via 2-hop CA3 synaptic spread!
    expect(episodeHit.synapticBoost).toBeGreaterThan(0);
    expect(episodeHit.activationScore).toBeGreaterThan(0);
  });

  it("exposes cortex_overseer_export and cortex_overseer_import over stdio MCP while keeping HTTP /mcp read-only", async () => {
    seedNode({
      agentExternalId: "arlo",
      content: "Cortex decision: keep HTTP MCP surface restricted to 4 read-only tools.",
      priority: 1,
      resonanceScore: 9.0,
      entities: ["src/mcp/http-server.ts"],
      semanticTags: ["mcp", "security"],
    });

    // 1. Full stdio surface includes and executes both Overseer bridge tools.
    const stdioServer = createServer();
    registerTools(stdioServer);
    const stdioClient = new Client({ name: "bridge-stdio-test", version: "1.0.0" });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    await stdioServer.connect(sTrans);
    await stdioClient.connect(cTrans);

    try {
      const exportCall = await stdioClient.callTool({
        name: "cortex_overseer_export",
        arguments: { agent_id: "arlo", project: "cortex", format: "json" },
      });
      const exportBody = JSON.parse(
        (exportCall.content as Array<{ type: string; text: string }>)[0].text,
      );
      expect(exportBody.exported).toBe(1);
      expect(exportBody.records[0].provenance).toBe("cortex");

      const importLine = JSON.stringify({
        project: "overseer",
        agent: "arlo",
        provenance: "overseer:swarm:swm_mcp:coordinator",
        external_id: "ov:node:mcp_1",
        content:
          "Swarm episode [done]: validated MCP boundary in src/mcp/http-server.ts.",
        source_type: "swarm_episode",
        priority: 2,
        entities: ["src/mcp/http-server.ts"],
        tags: ["swarm_episode"],
      });
      const importCall = await stdioClient.callTool({
        name: "cortex_overseer_import",
        arguments: { jsonl: `${importLine}\n` },
      });
      const importBody = JSON.parse(
        (importCall.content as Array<{ type: string; text: string }>)[0].text,
      );
      expect(importBody.imported).toBe(1);
      expect(importBody.swarm_episodes_imported).toBe(1);
      expect(importBody.synapses_formed).toBe(1);
    } finally {
      await stdioClient.close();
      await stdioServer.close();
    }

    // 2. Restricted HTTP `/mcp` surface (`only: CORTEX_READ_ONLY_TOOLS`) excludes both bridge tools.
    const httpServer = createServer();
    registerTools(httpServer, { only: CORTEX_READ_ONLY_TOOLS });
    const httpClient = new Client({ name: "bridge-http-test", version: "1.0.0" });
    const [hcTrans, hsTrans] = InMemoryTransport.createLinkedPair();
    await httpServer.connect(hsTrans);
    await httpClient.connect(hcTrans);

    try {
      const { tools } = await httpClient.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "cortex_init",
        "cortex_prompt_context",
        "cortex_recall",
        "cortex_search",
      ]);
    } finally {
      await httpClient.close();
      await httpServer.close();
    }
  });
});
