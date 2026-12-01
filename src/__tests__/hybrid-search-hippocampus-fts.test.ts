import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as schema from "../db/schema.js";

type Call = { sql: string; params: unknown[] };
let calls: Call[] = [];

interface MockNode {
  id: number;
  agent_id: number;
  content: string;
  source: string | null;
  source_type: string | null;
  priority: number;
  resonance_score: number;
  entities: string[];
  semantic_tags: string[];
  created_at: string;
  valid_from: string | null;
  valid_until: string | null;
  superseded_by: number | null;
  status: string;
  cosine_sim: number;
  emotional_boost?: number;
}

let mockNodes: MockNode[] = [];
let mockSynapses: Array<{ memory_a: number; memory_b: number; connection_strength: number }> = [];
let mockHippocampalCodes: Array<{
  memory_id: number;
  agent_id: number;
  sparse_indices: number[];
  sparse_values: number[];
}> = [];
let mockCa3Completions: Array<{
  memoryId: number;
  activationScore: number;
  sparseOverlap: number;
  synapticBoost: number;
}> = [];
let markedLabileBatches: number[][] = [];

function renderQuery(node: unknown, params: unknown[], isLiteral = false): string {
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
    return node.map((n) => renderQuery(n, params, isLiteral)).join("");
  }
  if (typeof node === "object" && "queryChunks" in node) {
    return (node as { queryChunks: unknown[] }).queryChunks
      .map((c) => renderQuery(c, params, false))
      .join("");
  }
  if (typeof node === "object" && "value" in node) {
    return renderQuery((node as { value: unknown }).value, params, true);
  }
  params.push(node);
  return "?";
}

function stemEnglish(word: string): string {
  return word
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/(ing|ed|es|s)$/, "");
}

const STOPWORDS = new Set([
  "how", "does", "what", "the", "with", "and", "can", "we", "do", "about", "it",
  "is", "are", "for", "to", "in", "of", "on", "a", "an", "after", "when", "why",
]);

function emulateFtsRank(content: string, rawQuery: string): number {
  const qTerms = rawQuery
    .split(/[\s\-_/]+/)
    .map(stemEnglish)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
  if (qTerms.length === 0) return 0;

  const docTerms = new Set(
    content
      .split(/[\s\-_/.,:;!?()]+/)
      .map(stemEnglish)
      .filter((t) => t.length > 1)
  );

  const matched = qTerms.filter((t) => docTerms.has(t));
  if (matched.length === 0) return 0;
  const allMatch = matched.length === qTerms.length;
  const orCoverage = matched.length / qTerms.length;
  return allMatch ? 0.65 * 0.5 + 0.35 * orCoverage * 0.5 : 0.35 * orCoverage * 0.5;
}

function parseIntArrayFromSql(text: string): number[] {
  const m = text.match(/ARRAY\[([\d,\s]*)\]::int\[\]/i);
  if (!m || !m[1].trim()) return [];
  return m[1]
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
}

function sqlRouter(query: unknown): { rows: unknown[]; rowCount: number } {
  const params: unknown[] = [];
  const text = renderQuery(query, params).replace(/\s+/g, " ").trim();
  calls.push({ sql: text, params });

  // 1. CA3 hippocampal_codes initial overlap query
  if (/FROM hippocampal_codes hc/i.test(text) && /overlap_scores/i.test(text)) {
    const agentId = Number(params[0]);
    const qIndicesMatch = text.match(/unnest\(ARRAY\[([\d,\s]*)\]::int\[\]\)/i);
    const qIndices = new Set(
      qIndicesMatch && qIndicesMatch[1].trim()
        ? qIndicesMatch[1].split(",").map((x) => Number(x.trim()))
        : []
    );
    const rows = mockHippocampalCodes
      .filter((hc) => {
        if (hc.agent_id !== agentId) return false;
        if (!/JOIN memory_nodes/i.test(text)) return true;
        const node = mockNodes.find((n) => n.id === hc.memory_id);
        if (!node || node.agent_id !== agentId || node.status !== "active") return false;
        if (/valid_until IS NULL/i.test(text) && node.valid_until !== null) return false;
        return true;
      })
      .map((hc) => {
        let score = 0;
        hc.sparse_indices.forEach((idx, i) => {
          if (qIndices.has(idx)) score += hc.sparse_values[i] ?? 0.05;
        });
        return { memory_id: hc.memory_id, overlap_score: score };
      })
      .filter((r) => r.overlap_score > 0)
      .sort((a, b) => b.overlap_score - a.overlap_score);
    return { rows, rowCount: rows.length };
  }

  // 2. CA3 single hippocampal_code lookup
  if (/SELECT (?:hc\.)?sparse_indices,\s*(?:hc\.)?sparse_values FROM hippocampal_codes/i.test(text)) {
    const memId = Number(params[0]);
    const agentIdParam = /mn\.agent_id\s*=\s*\?/i.test(text) ? Number(params[1]) : undefined;
    const joinsMemoryNodes = /JOIN memory_nodes/i.test(text);
    const requiresValidUntilNull = /valid_until IS NULL/i.test(text);
    const found = mockHippocampalCodes.find((hc) => {
      if (hc.memory_id !== memId) return false;
      if (!joinsMemoryNodes) return true;
      const node = mockNodes.find((n) => n.id === hc.memory_id);
      if (!node) return false;
      if (agentIdParam !== undefined && (hc.agent_id !== agentIdParam || node.agent_id !== agentIdParam)) {
        return false;
      }
      if (/status\s*=\s*'active'/i.test(text) && node.status !== "active") return false;
      if (requiresValidUntilNull && node.valid_until !== null) return false;
      return true;
    });
    return found ? { rows: [found], rowCount: 1 } : { rows: [], rowCount: 0 };
  }

  // 2b. COUNT(memory_synapses) stats query (cortex_init / cortex_status)
  if (/SELECT COUNT\(\*\)\s+as\s+count\s+FROM memory_synapses/i.test(text)) {
    const agentId = Number(params[0] ?? 42);
    const agentNodeIds = new Set(mockNodes.filter((n) => n.agent_id === agentId).map((n) => n.id));
    const count = mockSynapses.filter(
      (s) => agentNodeIds.has(s.memory_a) || agentNodeIds.has(s.memory_b)
    ).length;
    return { rows: [{ count: String(count) }], rowCount: 1 };
  }

  // 3. CA3 memory_synapses graph lookup
  if (/FROM memory_synapses/i.test(text) && !/^INSERT/i.test(text) && !/^WITH/i.test(text)) {
    const ids = new Set(parseIntArrayFromSql(text));
    const numParams = params.filter((p): p is number => typeof p === "number");
    const minStrength = numParams[0] ?? 0.15;
    const joinsBothEndpoints = /JOIN memory_nodes mn_a/i.test(text) && /JOIN memory_nodes mn_b/i.test(text);
    const endpointAgentId = joinsBothEndpoints ? numParams[1] : undefined;
    const requiresValidUntilNull = /mn_a\.valid_until IS NULL/i.test(text) && /mn_b\.valid_until IS NULL/i.test(text);

    const isEndpointAllowed = (nodeId: number): boolean => {
      if (!joinsBothEndpoints) return true;
      const node = mockNodes.find((n) => n.id === nodeId);
      if (!node) return false;
      if (endpointAgentId !== undefined && node.agent_id !== endpointAgentId) return false;
      if (node.status !== "active") return false;
      if (requiresValidUntilNull && node.valid_until !== null) return false;
      return true;
    };

    const rows = mockSynapses.filter(
      (s) =>
        (ids.has(s.memory_a) || ids.has(s.memory_b)) &&
        s.connection_strength >= minStrength &&
        isEndpointAllowed(s.memory_a) &&
        isEndpointAllowed(s.memory_b)
    );
    return { rows, rowCount: rows.length };
  }

  // 4. Pure CA3 hydration query (WHERE ... id = ANY(ARRAY[...]::int[]))
  if (/FROM memory_nodes/i.test(text) && /ANY\(ARRAY\[/i.test(text) && /^SELECT/i.test(text)) {
    const ids = new Set(parseIntArrayFromSql(text));
    const agentId = params.find((p) => typeof p === "number" && Number.isInteger(p));
    const queryStr = params.find((p) => typeof p === "string" && !p.startsWith("[")) as string | undefined;
    const rows = mockNodes
      .filter(
        (n) =>
          ids.has(n.id) &&
          (agentId === undefined || n.agent_id === agentId) &&
          n.status === "active" &&
          (!/valid_until IS NULL/i.test(text) || n.valid_until === null)
      )
      .map((n) => ({
        ...n,
        text_match: /websearch_to_tsquery/i.test(text) && queryStr ? emulateFtsRank(n.content, queryStr) : 0,
        recency: 0.95,
        norm_resonance: Math.min(n.resonance_score / 10, 1),
        priority_boost: n.priority === 0 ? 1.0 : n.priority === 1 ? 0.8 : 0.5,
        emotional_boost: n.emotional_boost ?? 0,
      }));
    return { rows, rowCount: rows.length };
  }

  // 5. Primary hybrid search CTE (both src/api/search.ts and src/mcp/server.ts)
  if (/^WITH /i.test(text) && /FROM memory_nodes/i.test(text)) {
    const usesFts = /websearch_to_tsquery/i.test(text) && /ts_rank_cd/i.test(text);
    const usesIlike = /ILIKE/i.test(text);
    // Find agentId and limit among numeric params
    const numParams = params.filter((p): p is number => typeof p === "number");
    const agentId = numParams[0] ?? 42;
    const sqlLimit = numParams[numParams.length - 1] ?? 10;
    const strParams = params.filter((p): p is string => typeof p === "string" && !p.startsWith("["));
    const rawQuery = strParams[0] ?? "";

    const active = mockNodes.filter(
      (n) =>
        n.agent_id === agentId &&
        n.status === "active" &&
        (!/valid_until IS NULL/i.test(text) || n.valid_until === null)
    );

    const scored = active.map((n) => {
      let textMatch = 0;
      if (usesFts) {
        textMatch = emulateFtsRank(n.content, rawQuery);
      } else if (usesIlike) {
        const needle = rawQuery.replace(/^%|%$/g, "").toLowerCase();
        textMatch = needle && n.content.toLowerCase().includes(needle) ? 1.0 : 0.0;
      }
      const recency = 0.95;
      const normRes = Math.min(n.resonance_score / 10, 1.0);
      const prioBoost = n.priority === 0 ? 1.0 : n.priority === 1 ? 0.8 : 0.5;
      const emoBoost = n.emotional_boost ?? 0;
      return {
        ...n,
        text_match: textMatch,
        recency,
        norm_resonance: normRes,
        priority_boost: prioBoost,
        emotional_boost: emoBoost,
      };
    });

    // Assign dense_rank, fts_rank, and (when MCP ca3_spread CTE is present) 2-hop SQL CA3 spread
    const byDense = [...scored].sort((a, b) => b.cosine_sim - a.cosine_sim || a.id - b.id);
    const denseRankMap = new Map(byDense.map((r, i) => [r.id, i + 1]));
    const ftsPositive = scored
      .filter((r) => r.text_match > 0)
      .sort((a, b) => b.text_match - a.text_match || a.id - b.id);
    const ftsRankMap = new Map(ftsPositive.map((r, i) => [r.id, i + 1]));

    const ca3ScoreMap = new Map<number, number>();
    if (/ca3_spread/i.test(text) && mockSynapses.length > 0) {
      const baseNodeSet = new Set(scored.map((r) => r.id));
      const restrictsHop1ToBaseNodes = /JOIN base_nodes bn1/i.test(text);
      const restrictsHop2ToBaseNodes = /JOIN base_nodes bn2/i.test(text);
      const preventsSelfBounce = /bn2\.id\s*<>\s*h1\.seed_id/i.test(text);

      const seeds = [...scored]
        .map((r) => ({ id: r.id, seedScore: Math.max(r.cosine_sim, r.text_match) }))
        .sort((a, b) => b.seedScore - a.seedScore)
        .slice(0, 20);

      const hop1Edges: Array<{ seedId: number; targetId: number; spreadScore: number }> = [];
      const hop1Max = new Map<number, number>();
      for (const s of seeds) {
        for (const syn of mockSynapses) {
          if (syn.connection_strength < 0.35) continue;
          if (syn.memory_a !== s.id && syn.memory_b !== s.id) continue;
          const targetId = syn.memory_a === s.id ? syn.memory_b : syn.memory_a;
          if (restrictsHop1ToBaseNodes && (!baseNodeSet.has(targetId) || targetId === s.id)) continue;
          const spread = 0.3 * syn.connection_strength * s.seedScore;
          hop1Edges.push({ seedId: s.id, targetId, spreadScore: spread });
          hop1Max.set(targetId, Math.max(hop1Max.get(targetId) ?? 0, spread));
        }
      }

      const hop2Max = new Map<number, number>();
      if (preventsSelfBounce) {
        for (const h1 of hop1Edges) {
          for (const syn of mockSynapses) {
            if (syn.connection_strength < 0.35) continue;
            if (syn.memory_a !== h1.targetId && syn.memory_b !== h1.targetId) continue;
            const targetId = syn.memory_a === h1.targetId ? syn.memory_b : syn.memory_a;
            if (targetId === h1.targetId || targetId === h1.seedId) continue;
            if (restrictsHop2ToBaseNodes && !baseNodeSet.has(targetId)) continue;
            const spread = 0.225 * syn.connection_strength * h1.spreadScore;
            hop2Max.set(targetId, Math.max(hop2Max.get(targetId) ?? 0, spread));
          }
        }
      } else {
        for (const [h1Target, h1Spread] of hop1Max) {
          for (const syn of mockSynapses) {
            if (syn.connection_strength < 0.35) continue;
            if (syn.memory_a !== h1Target && syn.memory_b !== h1Target) continue;
            const targetId = syn.memory_a === h1Target ? syn.memory_b : syn.memory_a;
            if (restrictsHop2ToBaseNodes && (!baseNodeSet.has(targetId) || targetId === h1Target)) continue;
            const spread = 0.225 * syn.connection_strength * h1Spread;
            hop2Max.set(targetId, Math.max(hop2Max.get(targetId) ?? 0, spread));
          }
        }
      }

      for (const [id, v] of hop1Max) ca3ScoreMap.set(id, (ca3ScoreMap.get(id) ?? 0) + v);
      for (const [id, v] of hop2Max) ca3ScoreMap.set(id, (ca3ScoreMap.get(id) ?? 0) + v);
    }

    const ca3Positive = scored
      .filter((r) => (ca3ScoreMap.get(r.id) ?? 0) > 0)
      .sort((a, b) => (ca3ScoreMap.get(b.id) ?? 0) - (ca3ScoreMap.get(a.id) ?? 0) || a.id - b.id);
    const ca3RankMap = new Map(ca3Positive.map((r, i) => [r.id, i + 1]));

    const rows = scored.map((r) => {
      const dRank = denseRankMap.get(r.id) ?? 999;
      const fRank = ftsRankMap.get(r.id) ?? null;
      const ca3Act = ca3ScoreMap.get(r.id) ?? 0;
      const cRank = ca3RankMap.get(r.id) ?? null;
      const denseGate = Math.min(Math.max(r.cosine_sim, 0) / 0.35, 1.0);
      const ftsGate = Math.min(r.text_match / 0.15, 1.0);
      const ca3Gate = Math.min(ca3Act / 0.35, 1.0);
      const hybridScore = usesFts
        ? 0.3 *
            (denseGate * (61 / (60 + dRank)) +
              (fRank ? ftsGate * (61 / (60 + fRank)) : 0) +
              (cRank ? ca3Gate * (61 / (60 + cRank)) : 0)) +
          0.25 * Math.max(r.cosine_sim, 0) +
          0.1 * Math.min(r.text_match, 1) +
          0.1 * Math.min(ca3Act, 1) +
          0.1 * r.recency +
          0.08 * r.norm_resonance +
          0.04 * r.priority_boost +
          0.08 * r.emotional_boost
        : 0.45 * r.cosine_sim +
          0.18 * r.text_match +
          0.12 * r.recency +
          0.1 * r.norm_resonance +
          0.05 * r.priority_boost +
          0.1 * r.emotional_boost;
      return {
        ...r,
        dense_rank: dRank,
        fts_rank: fRank,
        ca3_activation: ca3Act,
        ca3_rank: cRank,
        hybrid_score: hybridScore,
      };
    });

    if (/WHERE dense_rank <=/i.test(text)) {
      const filtered = rows
        .filter((r) => r.dense_rank <= sqlLimit || (r.fts_rank !== null && r.fts_rank <= sqlLimit))
        .sort((a, b) => a.dense_rank - b.dense_rank);
      return { rows: filtered, rowCount: filtered.length };
    }

    rows.sort((a, b) => b.hybrid_score - a.hybrid_score);
    const sliced = rows.slice(0, sqlLimit);
    return { rows: sliced, rowCount: sliced.length };
  }

  // 6. MCP cortex_init / cortex_status queries against memory_nodes & dream_cycle_logs
  if (/FROM dream_cycle_logs/i.test(text)) {
    return { rows: [], rowCount: 0 };
  }

  if (/FROM memory_nodes/i.test(text) && /^SELECT/i.test(text)) {
    const agentId = Number(params.find((p) => typeof p === "number") ?? 42);
    const requiresActive = /status\s*=\s*'active'/i.test(text);
    const requiresValidUntilNull = /valid_until IS NULL/i.test(text);
    const matching = mockNodes.filter(
      (n) =>
        n.agent_id === agentId &&
        (!requiresActive || n.status === "active") &&
        (!requiresValidUntilNull || n.valid_until === null)
    );

    if (/SELECT COUNT\(\*\)\s+as\s+count\s+FROM memory_nodes/i.test(text) && !/GROUP BY/i.test(text)) {
      return { rows: [{ count: String(matching.length) }], rowCount: 1 };
    }
    if (/AVG\(resonance_score\)/i.test(text)) {
      const avg =
        matching.length === 0
          ? 0
          : matching.reduce((sum, n) => sum + n.resonance_score, 0) / matching.length;
      return { rows: [{ avg: String(avg) }], rowCount: 1 };
    }
    if (/unnest\(entities\)/i.test(text)) {
      const counts = new Map<string, number>();
      for (const n of matching) {
        for (const e of n.entities) {
          counts.set(e, (counts.get(e) ?? 0) + 1);
        }
      }
      const rows = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([entity, mentions]) => ({ entity, mentions: String(mentions) }));
      return { rows, rowCount: rows.length };
    }
    if (/GROUP BY source_type/i.test(text)) {
      const counts = new Map<string, number>();
      for (const n of matching) {
        const st = n.source_type ?? "unknown";
        counts.set(st, (counts.get(st) ?? 0) + 1);
      }
      const rows = [...counts.entries()].map(([source_type, count]) => ({
        source_type,
        count: String(count),
      }));
      return { rows, rowCount: rows.length };
    }
    if (/GROUP BY/i.test(text) && /as status/i.test(text)) {
      const mapsSuperseded = /THEN 'superseded'/i.test(text);
      const counts = new Map<string, number>();
      for (const n of mockNodes.filter((m) => m.agent_id === agentId)) {
        const label =
          mapsSuperseded && n.status === "active" && n.valid_until !== null
            ? "superseded"
            : n.status;
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
      const rows = [...counts.entries()].map(([status, count]) => ({
        status,
        count: String(count),
      }));
      return { rows, rowCount: rows.length };
    }
    if (/SELECT id, content, source, resonance_score, priority, entities/i.test(text)) {
      const rows = [...matching]
        .sort((a, b) => {
          const scoreA = (a.priority === 0 ? 100 : a.priority === 1 ? 50 : 0) + a.resonance_score;
          const scoreB = (b.priority === 0 ? 100 : b.priority === 1 ? 50 : 0) + b.resonance_score;
          return scoreB - scoreA;
        })
        .slice(0, 20);
      return { rows, rowCount: rows.length };
    }
  }

  return { rows: [], rowCount: 0 };
}

function make1024(seed: number): number[] {
  return Array.from({ length: 1024 }, (_, i) => Math.sin(seed * (i + 1) * 0.01) * 0.5);
}

jest.unstable_mockModule("../db/index.js", () => ({
  schema,
  initDatabase: jest.fn(async () => undefined),
  db: {
    execute: jest.fn(async (q: unknown) => sqlRouter(q)),
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          if (table === schema.cognitiveArtifacts) {
            return {
              orderBy: () => ({
                limit: async () => [],
              }),
            };
          }
          return Promise.resolve([{ id: 42, externalId: "arlo" }]);
        },
      }),
    }),
    insert: () => ({
      values: () => ({ returning: async () => [{ id: 1 }] }),
    }),
  },
}));

jest.unstable_mockModule("../ingestion/embeddings.js", () => ({
  embedQuery: async () => make1024(42),
  embedTexts: async () => [make1024(42)],
  EMBEDDING_DIM: 1024,
  EMBEDDING_MODEL: "synthetic",
  EMBEDDING_PROVIDER: "synthetic",
}));

jest.unstable_mockModule("../reconsolidation/index.js", () => ({
  markLabile: jest.fn(async (ids: number[]) => {
    markedLabileBatches.push([...ids]);
  }),
  reconsolidate: jest.fn(async () => ({ memoryId: 1, status: "reconsolidated", resonanceBoost: 1.5 })),
  getLabileMemories: jest.fn(async () => []),
  isLabile: jest.fn(async () => false),
}));

// Keep real dentate-gyrus & real ca3-pattern-completion available, while allowing
// hybridSearch tests to inject deterministic CA3 multi-hop completions when set.
const realDg = await import("../hippocampus/dentate-gyrus.js");
const realCa3 = await import("../hippocampus/ca3-pattern-completion.js");

let useRealCa3 = false;
jest.unstable_mockModule("../hippocampus/index.js", () => ({
  ...realDg,
  computeNovelty: jest.fn(async () => ({
    noveltyScore: 0.5,
    resonanceScore: 5,
    adjustedPriority: 2,
    predictedSimilarity: 0.5,
    sparseMismatch: 0.5,
  })),
  hippocampalEncode: jest.fn(async () => ({
    sparseCode: { indices: [1, 2], values: [0.7, 0.7], dim: 4096 },
    noveltyResult: {
      noveltyScore: 0.5,
      resonanceScore: 5,
      adjustedPriority: 2,
      predictedSimilarity: 0.5,
      sparseMismatch: 0.5,
    },
  })),
  patternComplete: jest.fn(async (agentId: number, emb: number[], limit?: number) => {
    if (useRealCa3) {
      return realCa3.patternComplete(agentId, emb, limit);
    }
    return mockCa3Completions;
  }),
}));

let hybridSearch: typeof import("../api/search.js").hybridSearch;
let createServer: typeof import("../mcp/server.js").createServer;
let registerTools: typeof import("../mcp/server.js").registerTools;

function makeNode(overrides: Partial<MockNode> & { id: number; content: string }): MockNode {
  return {
    agent_id: 42,
    source: "notes/mem.md",
    source_type: "markdown",
    priority: 2,
    resonance_score: 5.0,
    entities: [],
    semantic_tags: [],
    created_at: "2026-11-01T00:00:00Z",
    valid_from: "2026-11-01T00:00:00Z",
    valid_until: null,
    superseded_by: null,
    status: "active",
    cosine_sim: 0.45,
    ...overrides,
  };
}

beforeAll(async () => {
  ({ hybridSearch } = await import("../api/search.js"));
  ({ createServer, registerTools } = await import("../mcp/server.js"));
});

beforeEach(() => {
  calls = [];
  mockNodes = [];
  mockSynapses = [];
  mockHippocampalCodes = [];
  mockCa3Completions = [];
  markedLabileBatches = [];
  useRealCa3 = false;
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("Deliverable 1: CA3 Multi-Hop Graph-Bridge Recall", () => {
  it("hydrates and returns pure CA3 multi-hop bridge memories absent from initial SQL vector top-k while filtering expired and foreign-agent nodes", async () => {
    // 5 moderate-cosine nodes that fill a naive SQL LIMIT 5
    mockNodes = [
      makeNode({ id: 101, content: "General project kickoff note one", cosine_sim: 0.46 }),
      makeNode({ id: 102, content: "General project kickoff note two", cosine_sim: 0.45 }),
      makeNode({ id: 103, content: "General project kickoff note three", cosine_sim: 0.44 }),
      makeNode({ id: 104, content: "General project kickoff note four", cosine_sim: 0.43 }),
      makeNode({ id: 105, content: "General project kickoff note five", cosine_sim: 0.42 }),
      // Pure 2-hop CA3 associative bridge: low direct cosine (0.12 -> rank 6), strong CA3 activation!
      makeNode({
        id: 202,
        content: "Ron confirmed Best Roof slate material warranty covers 30 years",
        cosine_sim: 0.12,
      }),
      // Superseded/expired node in CA3 completions — MUST NOT be hydrated or returned
      makeNode({
        id: 203,
        content: "Outdated superseded roof estimate",
        cosine_sim: 0.50,
        valid_until: "2026-10-15T00:00:00Z",
        superseded_by: 202,
      }),
      // Foreign agent node — MUST NOT be hydrated or returned
      makeNode({
        id: 204,
        agent_id: 99,
        content: "Other tenant secret roof note",
        cosine_sim: 0.90,
      }),
    ];

    mockCa3Completions = [
      { memoryId: 202, activationScore: 0.82, sparseOverlap: 0, synapticBoost: 0.82 },
      { memoryId: 203, activationScore: 0.90, sparseOverlap: 0, synapticBoost: 0.90 },
      { memoryId: 204, activationScore: 0.95, sparseOverlap: 0, synapticBoost: 0.95 },
    ];

    const results = await hybridSearch(42, "meeting with Ron", 5);
    const returnedIds = results.map((r) => r.id);

    expect(returnedIds).toContain(202);
    expect(returnedIds).not.toContain(203);
    expect(returnedIds).not.toContain(204);

    const bridge = results.find((r) => r.id === 202)!;
    expect(bridge.scoreBreakdown.ca3Activation).toBeCloseTo(0.82, 3);
  });

  it("spreads CA3 activation across a true 2-hop synapse chain (seed #10 -> hop1 #20 -> hop2 #30)", async () => {
    const queryEmb = make1024(42);
    const querySparse = realDg.dgEncode(queryEmb);

    // Seed #10 shares active DG indices with the query; #20 and #30 have disjoint DG indices
    mockHippocampalCodes = [
      {
        memory_id: 10,
        agent_id: 42,
        sparse_indices: querySparse.indices.slice(0, 40),
        sparse_values: querySparse.values.slice(0, 40),
      },
      {
        memory_id: 20,
        agent_id: 42,
        sparse_indices: [4090, 4091],
        sparse_values: [0.7, 0.7],
      },
      {
        memory_id: 30,
        agent_id: 42,
        sparse_indices: [4092, 4093],
        sparse_values: [0.7, 0.7],
      },
    ];
    mockNodes = [
      makeNode({ id: 10, content: "Seed node" }),
      makeNode({ id: 20, content: "1-hop bridge node" }),
      makeNode({ id: 30, content: "2-hop target node" }),
    ];
    // 2-hop chain: 10 --(0.8)--> 20 --(0.8)--> 30
    mockSynapses = [
      { memory_a: 10, memory_b: 20, connection_strength: 0.8 },
      { memory_a: 20, memory_b: 30, connection_strength: 0.8 },
    ];

    const completions = await realCa3.patternComplete(42, queryEmb, 10);
    const completedIds = completions.map((c) => c.memoryId);

    expect(completedIds).toContain(10);
    expect(completedIds).toContain(20);
    expect(completedIds).toContain(30);
  });

  it("blocks CA3 2-hop relay and slot crowding through superseded, archived, or foreign-agent bridges", async () => {
    const queryEmb = make1024(42);
    const querySparse = realDg.dgEncode(queryEmb);
    const activeSet = new Set(querySparse.indices);
    const disjointPool: number[] = [];
    for (let idx = 0; idx < 4096 && disjointPool.length < 20; idx++) {
      if (!activeSet.has(idx)) disjointPool.push(idx);
    }

    mockHippocampalCodes = [
      // Active seed #10
      {
        memory_id: 10,
        agent_id: 42,
        sparse_indices: querySparse.indices.slice(0, 40),
        sparse_values: querySparse.values.slice(0, 40),
      },
      // Superseded 1-hop bridge #20 (valid_until IS NOT NULL)
      { memory_id: 20, agent_id: 42, sparse_indices: disjointPool.slice(0, 2), sparse_values: [0.7, 0.7] },
      // Foreign-agent 1-hop bridge #21 (agent_id = 99)
      { memory_id: 21, agent_id: 99, sparse_indices: disjointPool.slice(2, 4), sparse_values: [0.7, 0.7] },
      // Archived 1-hop bridge #22 (status = 'archived')
      { memory_id: 22, agent_id: 42, sparse_indices: disjointPool.slice(4, 6), sparse_values: [0.7, 0.7] },
      // Active 2-hop targets reachable ONLY through invalid bridges #20, #21, #22
      { memory_id: 30, agent_id: 42, sparse_indices: disjointPool.slice(6, 8), sparse_values: [0.7, 0.7] },
      { memory_id: 31, agent_id: 42, sparse_indices: disjointPool.slice(8, 10), sparse_values: [0.7, 0.7] },
      { memory_id: 32, agent_id: 42, sparse_indices: disjointPool.slice(10, 12), sparse_values: [0.7, 0.7] },
      // Legitimate active 1-hop -> 2-hop chain (#10 -> #40 -> #50) with slightly lower synapse weight
      { memory_id: 40, agent_id: 42, sparse_indices: disjointPool.slice(12, 14), sparse_values: [0.7, 0.7] },
      { memory_id: 50, agent_id: 42, sparse_indices: disjointPool.slice(14, 16), sparse_values: [0.7, 0.7] },
    ];

    mockNodes = [
      makeNode({ id: 10, content: "Active seed" }),
      makeNode({
        id: 20,
        content: "Superseded bridge",
        valid_until: "2026-11-10T00:00:00Z",
        superseded_by: 25,
      }),
      makeNode({ id: 21, agent_id: 99, content: "Foreign tenant bridge" }),
      makeNode({ id: 22, status: "archived", content: "Archived bridge" }),
      makeNode({ id: 30, content: "Stale 2-hop target behind superseded #20" }),
      makeNode({ id: 31, content: "Stale 2-hop target behind foreign #21" }),
      makeNode({ id: 32, content: "Stale 2-hop target behind archived #22" }),
      makeNode({ id: 40, content: "Valid active 1-hop bridge" }),
      makeNode({ id: 50, content: "Valid active 2-hop target" }),
    ];

    mockSynapses = [
      // High-strength invalid paths that would crowd limit=3 if traversed
      { memory_a: 10, memory_b: 20, connection_strength: 0.95 },
      { memory_a: 20, memory_b: 30, connection_strength: 0.95 },
      { memory_a: 10, memory_b: 21, connection_strength: 0.95 },
      { memory_a: 21, memory_b: 31, connection_strength: 0.95 },
      { memory_a: 10, memory_b: 22, connection_strength: 0.95 },
      { memory_a: 22, memory_b: 32, connection_strength: 0.95 },
      // Moderate-strength valid active chain
      { memory_a: 10, memory_b: 40, connection_strength: 0.6 },
      { memory_a: 40, memory_b: 50, connection_strength: 0.6 },
    ];

    const completions = await realCa3.patternComplete(42, queryEmb, 3);
    const completedIds = completions.map((c) => c.memoryId);

    expect(completedIds).toEqual([10, 40, 50]);
    for (const forbidden of [20, 21, 22, 30, 31, 32]) {
      expect(completedIds).not.toContain(forbidden);
    }
  });
});

describe("Deliverable 2: Postgres FTS + RRF Lexical Lane", () => {
  it("uses websearch_to_tsquery + ts_rank_cd + RRF instead of ILIKE so multi-word natural queries match non-contiguous terms", async () => {
    mockNodes = [
      // Non-contiguous multi-word lexical match (ILIKE '%How does connection pool...%' scored 0!)
      makeNode({
        id: 11,
        content: "Implemented database connection pool auto-scaling after payment API latency spike",
        cosine_sim: 0.48,
      }),
      // Slightly higher cosine distractor with zero lexical overlap
      makeNode({
        id: 12,
        content: "General engineering retrospective notes from Tuesday afternoon",
        cosine_sim: 0.53,
      }),
    ];

    const query = "How does connection pool auto scaling prevent latency spikes?";
    const results = await hybridSearch(42, query, 5);

    // Verify FTS SQL operators replaced broken ILIKE
    const mainSql = calls[0]?.sql ?? "";
    expect(mainSql).toContain("websearch_to_tsquery");
    expect(mainSql).toContain("ts_rank_cd");
    expect(mainSql).not.toMatch(/\bILIKE\b/i);

    // FTS + RRF promotes #11 above higher-cosine distractor #12
    expect(results[0].id).toBe(11);
    expect(results[0].scoreBreakdown.textMatch).toBeGreaterThan(0);
  });

  it("upgrades MCP cortex_search to FTS + RRF while keeping restricted HTTP mode 100% counter-free", async () => {
    mockNodes = [
      makeNode({
        id: 11,
        content: "Marketing campaign drove traffic spike without engineering capacity notification",
        cosine_sim: 0.47,
      }),
      makeNode({
        id: 12,
        content: "Unrelated weekly status note",
        cosine_sim: 0.52,
      }),
    ];

    const server = createServer();
    registerTools(server, { only: new Set(["cortex_search"]) });
    const client = new Client({ name: "fts-mcp-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      calls = [];
      const res = await client.callTool({
        name: "cortex_search",
        arguments: {
          query: "What marketing traffic spike happened without capacity notification?",
          agent_id: "arlo",
          limit: 2,
        },
      });
      expect(res.isError).not.toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0].sql).toContain("websearch_to_tsquery");
      expect(calls[0].sql).not.toMatch(/\bILIKE\b/i);
      // Restricted HTTP tool must NEVER update access_count or markLabile
      expect(calls.some((c) => /SET access_count/i.test(c.sql))).toBe(false);
      expect(markedLabileBatches).toHaveLength(0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("blocks MCP cortex_search 2-hop SQL spread from relaying through superseded or foreign-agent bridges", async () => {
    mockNodes = [
      makeNode({ id: 10, content: "Primary incident alert on latency", cosine_sim: 0.90 }),
      makeNode({
        id: 20,
        content: "Superseded intermediate bridge",
        cosine_sim: 0.85,
        valid_until: "2026-11-10T00:00:00Z",
        superseded_by: 25,
      }),
      makeNode({ id: 21, agent_id: 99, content: "Foreign intermediate bridge", cosine_sim: 0.85 }),
      // Active node #30 has weak cosine (0.18) and is connected ONLY via invalid #20 / #21
      makeNode({ id: 30, content: "Unrelated note behind invalid 1-hop bridge", cosine_sim: 0.18 }),
      // Active node #40 has higher cosine (0.20) and beats #30 only when invalid 2-hop relay is blocked
      makeNode({ id: 40, content: "Legitimate secondary engineering note", cosine_sim: 0.20 }),
    ];
    mockSynapses = [
      { memory_a: 10, memory_b: 20, connection_strength: 0.95 },
      { memory_a: 20, memory_b: 30, connection_strength: 0.95 },
      { memory_a: 10, memory_b: 21, connection_strength: 0.95 },
      { memory_a: 21, memory_b: 30, connection_strength: 0.95 },
    ];

    const server = createServer();
    registerTools(server, { only: new Set(["cortex_search"]) });
    const client = new Client({ name: "mcp-relay-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const res = await client.callTool({
        name: "cortex_search",
        arguments: { query: "incident latency", agent_id: "arlo", limit: 2 },
      });
      const text = (res.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(text).toContain("Memory #10");
      expect(text).toContain("Memory #40");
      expect(text).not.toContain("Memory #30");
      expect(text).not.toContain("Memory #20");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("excludes superseded (valid_until IS NOT NULL) nodes from MCP cortex_init and cortex_status", async () => {
    mockNodes = [
      makeNode({
        id: 100,
        content: "SUPERSEDED_PREDECESSOR_BELIEF: deploy target is us-west-1",
        priority: 0,
        resonance_score: 9.8,
        entities: ["StaleWestRegion"],
        source_type: "markdown",
        valid_until: "2026-11-12T00:00:00Z",
        superseded_by: 101,
      }),
      makeNode({
        id: 101,
        content: "CURRENT_SUCCESSOR_BELIEF: deploy target is us-east-2",
        priority: 0,
        resonance_score: 8.0,
        entities: ["ActiveEastRegion"],
        source_type: "markdown",
        valid_until: null,
      }),
    ];

    const server = createServer();
    registerTools(server);
    const client = new Client({ name: "mcp-init-status-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const initRes = await client.callTool({
        name: "cortex_init",
        arguments: { agent_id: "arlo" },
      });
      const initText = (initRes.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(initText).toContain("Active Memories: 1");
      expect(initText).toContain("CURRENT_SUCCESSOR_BELIEF");
      expect(initText).toContain("ActiveEastRegion");
      expect(initText).not.toContain("SUPERSEDED_PREDECESSOR_BELIEF");
      expect(initText).not.toContain("StaleWestRegion");

      const statusRes = await client.callTool({
        name: "cortex_status",
        arguments: { agent_id: "arlo" },
      });
      const statusText = (statusRes.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(statusText).toContain("Active Memories: 1");
      expect(statusText).toContain("Avg Resonance: 8.00");
      expect(statusText).toContain("- markdown: 1");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("Deliverable 3: Post-Filter & Post-Token-Budget Labile / Access Deferral", () => {
  it("marks ONLY final delivered top-k memories labile, excluding non-winning pre-filter SQL and CA3 candidates", async () => {
    mockNodes = Array.from({ length: 8 }, (_, idx) =>
      makeNode({
        id: idx + 1,
        content: `Candidate memory #${idx + 1} with relevant engineering details`,
        cosine_sim: 0.9 - idx * 0.05,
      })
    );
    // CA3 activates #7 and #8 lightly — not enough to enter top-2
    mockCa3Completions = [
      { memoryId: 7, activationScore: 0.05, sparseOverlap: 0.05, synapticBoost: 0 },
      { memoryId: 8, activationScore: 0.04, sparseOverlap: 0.04, synapticBoost: 0 },
    ];

    const results = await hybridSearch(42, "engineering details", 2);
    expect(results.map((r) => r.id)).toEqual([1, 2]);

    // Only delivered [1, 2] may be marked labile or have access_count incremented!
    expect(markedLabileBatches).toEqual([[1, 2]]);
    const accessUpdate = calls.find((c) => /SET access_count = access_count \+ 1/i.test(c.sql));
    expect(accessUpdate?.sql).toContain("ARRAY[1,2]::int[]");
  });

  it("defers markLabile and access_count until AFTER tokenBudget slicing", async () => {
    const longParagraph = "Detailed architectural specification token ".repeat(25); // ~125+ tokens each
    mockNodes = [
      makeNode({ id: 1, content: longParagraph + "first", cosine_sim: 0.95 }),
      makeNode({ id: 2, content: longParagraph + "second", cosine_sim: 0.90 }),
      makeNode({ id: 3, content: longParagraph + "third", cosine_sim: 0.85 }),
      makeNode({ id: 4, content: longParagraph + "fourth", cosine_sim: 0.80 }),
    ];

    // limit=4, but tokenBudget=180 fits only 1 memory!
    const results = await (
      hybridSearch as (
        agentId: number,
        query: string,
        limit?: number,
        options?: { tokenBudget?: number; trackAccess?: boolean }
      ) => Promise<Array<{ id: number }>>
    )(42, "architectural specification", 4, { tokenBudget: 180 });

    expect(results.map((r) => r.id)).toEqual([1]);
    expect(markedLabileBatches).toEqual([[1]]);
    const accessUpdate = calls.find((c) => /SET access_count = access_count \+ 1/i.test(c.sql));
    expect(accessUpdate?.sql).toContain("ARRAY[1]::int[]");
  });

  it("supports readOnly (trackAccess: false) search with zero access_count or markLabile writes", async () => {
    mockNodes = [
      makeNode({ id: 1, content: "Read-only recall check", cosine_sim: 0.91 }),
    ];

    const results = await hybridSearch(42, "recall check", 5, { trackAccess: false });
    expect(results.map((r) => r.id)).toEqual([1]);
    expect(markedLabileBatches).toHaveLength(0);
    expect(calls.some((c) => /SET access_count/i.test(c.sql))).toBe(false);
  });
});

describe("CogBench Compounding Intelligence Multi-Session Uplift", () => {
  it("lifts multi-session keyword recall (compoundGain > 0) when CA3 2-hop synapses bridge sessions", async () => {
    // 6 facts across 3 sessions (incident-analysis template from CogBench Task 6)
    mockNodes = [
      makeNode({ id: 1, content: "Alert: API latency spike to 2.3s affecting payment endpoints.", cosine_sim: 0.62 }),
      makeNode({ id: 2, content: "Initial triage: database connection pool at 95% capacity.", cosine_sim: 0.58 }),
      makeNode({ id: 3, content: "Root cause: marketing campaign drove 3x traffic spike.", cosine_sim: 0.55 }),
      makeNode({ id: 4, content: "Marketing didn't notify engineering. No capacity planning done.", cosine_sim: 0.51 }),
      makeNode({ id: 5, content: "Short-term fix: increased connection pool from 200 to 400.", cosine_sim: 0.49 }),
      // Session 3 long-term remediation has lowest direct cosine (rank 6 -> missed in baseline top-4),
      // but is linked via 2-hop synapses (#1/#2 -> #5 -> #6)!
      makeNode({
        id: 6,
        content: "Long-term action items: implement auto-scaling for connection pools and SOP.",
        cosine_sim: 0.18,
      }),
    ];

    const query = "Walk me through the incident what happened and why";
    const requiredKeywords = ["latency", "marketing", "connection pool", "auto-scaling"];

    // Baseline (pre-consolidation: no CA3 synapses)
    mockCa3Completions = [];
    const baselineRes = await hybridSearch(42, query, 4, { trackAccess: false });
    const baselineText = baselineRes.map((r) => r.content.toLowerCase()).join(" ");
    const baselineCoverage =
      requiredKeywords.filter((kw) => baselineText.includes(kw)).length / requiredKeywords.length;
    expect(baselineCoverage).toBe(0.75); // misses "auto-scaling" in #6!

    // Post-consolidation: CA3 2-hop synapse propagation activates #6 strongly
    mockCa3Completions = [
      { memoryId: 6, activationScore: 0.78, sparseOverlap: 0.05, synapticBoost: 0.73 },
    ];
    const postRes = await hybridSearch(42, query, 4, { trackAccess: false });
    const postText = postRes.map((r) => r.content.toLowerCase()).join(" ");
    const postCoverage =
      requiredKeywords.filter((kw) => postText.includes(kw)).length / requiredKeywords.length;

    const compoundGain = (postCoverage - baselineCoverage) / baselineCoverage;
    expect(postCoverage).toBe(1.0);
    expect(compoundGain).toBeGreaterThan(0.3);
  });
});
