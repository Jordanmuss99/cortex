import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import * as schema from "../db/schema.js";
import {
  extractEntitiesSync,
  isJunkStoredEntity,
  refineProperNounPhrase,
} from "../ingestion/entities.js";

type ExecutedCall = { sql: string; params: unknown[] };
type UpsertCall = {
  table: unknown;
  values: Array<{
    memoryA: number;
    memoryB: number;
    connectionType: string;
    connectionStrength: number;
    decayRate: number;
  }>;
  conflictTarget: unknown;
  conflictSet: Record<string, unknown>;
};

interface MockMemoryNode {
  id: number;
  agent_id: number;
  status: string;
  valid_until: string | null;
  entities: string[] | null;
  source: string | null;
  embedding: number[] | null;
}

let executedCalls: ExecutedCall[] = [];
let upsertCalls: UpsertCall[] = [];
let mockNodes: MockMemoryNode[] = [];
let semanticPairsOverride: Array<{ new_id: number; match_id: number; similarity: number }> | null = null;
let entityPairsOverride: Array<{ new_id: number; match_id: number; similarity: number }> | null = null;
let temporalPairsOverride: Array<{ new_id: number; match_id: number }> | null = null;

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
  if (typeof node === "number" || typeof node === "boolean") {
    if (isLiteral) return String(node);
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

function parseIdsLiteral(sqlText: string): number[] {
  const m = sqlText.match(/ARRAY\[([0-9,\s]+)\]::int\[\]/i);
  if (!m) return [];
  return m[1]
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
}

function cosineSim(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function router(query: unknown): { rows: unknown[]; rowCount: number } {
  const params: unknown[] = [];
  const text = renderQuery(query, params).replace(/\s+/g, " ").trim();
  executedCalls.push({ sql: text, params });

  const newIds = new Set(parseIdsLiteral(text));

  // 1. Semantic discovery query
  if (/CROSS JOIN LATERAL/i.test(text) && /a\.embedding <=> b\.embedding/i.test(text)) {
    if (semanticPairsOverride) {
      return { rows: semanticPairsOverride, rowCount: semanticPairsOverride.length };
    }
    const agentId = Number(params[0]);
    const requiresAValidNull = /a\.valid_until IS NULL/i.test(text);
    const requiresBValidNull = /b\.valid_until IS NULL/i.test(text);
    const rows: Array<{ new_id: number; match_id: number; similarity: number }> = [];

    for (const a of mockNodes) {
      if (!newIds.has(a.id) || !a.embedding) continue;
      if (requiresAValidNull && a.valid_until !== null) continue;
      for (const b of mockNodes) {
        if (b.agent_id !== agentId || b.id === a.id || b.status !== "active" || !b.embedding) continue;
        if (requiresBValidNull && b.valid_until !== null) continue;
        const sim = cosineSim(a.embedding, b.embedding);
        if (sim > 0.85) {
          rows.push({ new_id: a.id, match_id: b.id, similarity: sim });
        }
      }
    }
    return { rows, rowCount: rows.length };
  }

  // 2. Entity IDF discovery query
  if (/WITH entity_df AS/i.test(text)) {
    if (entityPairsOverride) {
      return { rows: entityPairsOverride, rowCount: entityPairsOverride.length };
    }
    const agentId = Number(params[0]);
    const requiresAllValidNull =
      /WHERE agent_id = \? AND status = 'active' AND valid_until IS NULL/i.test(text) &&
      /m\.valid_until IS NULL/i.test(text) &&
      /n\.valid_until IS NULL/i.test(text);

    // Compute df over active (and valid_until IS NULL when enforced) nodes
    const dfMap = new Map<string, number>();
    for (const node of mockNodes) {
      if (node.agent_id !== agentId || node.status !== "active") continue;
      if (requiresAllValidNull && node.valid_until !== null) continue;
      for (const ent of node.entities ?? []) {
        dfMap.set(ent, (dfMap.get(ent) ?? 0) + 1);
      }
    }

    const rows: Array<{ new_id: number; match_id: number; similarity: number }> = [];
    for (const n of mockNodes) {
      if (!newIds.has(n.id) || !n.entities || n.entities.length === 0) continue;
      if (requiresAllValidNull && n.valid_until !== null) continue;
      for (const m of mockNodes) {
        if (m.agent_id !== agentId || m.id === n.id || m.status !== "active" || !m.entities) continue;
        if (requiresAllValidNull && m.valid_until !== null) continue;
        const shared = n.entities.filter((e) => m.entities!.includes(e));
        if (shared.length === 0) continue;
        let maxWeight = 0;
        for (const ent of shared) {
          const df = dfMap.get(ent) ?? 0;
          const w = Math.min(Math.max(0.8 - 0.1 * Math.log(1 + df), 0.3), 0.8);
          if (w > maxWeight) maxWeight = w;
        }
        rows.push({ new_id: n.id, match_id: m.id, similarity: maxWeight });
      }
    }
    return { rows, rowCount: rows.length };
  }

  // 3. Temporal discovery query
  if (/s\.source = n\.source/i.test(text)) {
    if (temporalPairsOverride) {
      return { rows: temporalPairsOverride, rowCount: temporalPairsOverride.length };
    }
    const agentId = Number(params[0]);
    const requiresSValidNull = /s\.valid_until IS NULL/i.test(text);
    const requiresNValidNull = /n\.valid_until IS NULL/i.test(text);
    const rows: Array<{ new_id: number; match_id: number }> = [];

    for (const n of mockNodes) {
      if (!newIds.has(n.id) || !n.source) continue;
      if (requiresNValidNull && n.valid_until !== null) continue;
      for (const s of mockNodes) {
        if (s.agent_id !== agentId || s.id === n.id || s.source !== n.source) continue;
        if (requiresSValidNull && s.valid_until !== null) continue;
        rows.push({ new_id: n.id, match_id: s.id });
      }
    }
    return { rows, rowCount: rows.length };
  }

  return { rows: [], rowCount: 0 };
}

jest.unstable_mockModule("../db/index.js", () => ({
  schema,
  initDatabase: jest.fn(async () => undefined),
  db: {
    execute: jest.fn(async (q: unknown) => router(q)),
    insert: jest.fn((table: unknown) => ({
      values: (values: UpsertCall["values"]) => ({
        onConflictDoUpdate: async (opts: { target: unknown; set: Record<string, unknown> }) => {
          upsertCalls.push({
            table,
            values,
            conflictTarget: opts.target,
            conflictSet: opts.set,
          });
        },
      }),
    })),
  },
}));

let formSynapses: typeof import("../ingestion/synapse-formation.js").formSynapses;
let computeEntityIdfStrength: typeof import("../ingestion/synapse-formation.js").computeEntityIdfStrength;
let dedupePairs: typeof import("../ingestion/synapse-formation.js").dedupePairs;

beforeAll(async () => {
  const mod = await import("../ingestion/synapse-formation.js");
  formSynapses = mod.formSynapses;
  computeEntityIdfStrength = mod.computeEntityIdfStrength;
  dedupePairs = mod.dedupePairs;
});

beforeEach(() => {
  executedCalls = [];
  upsertCalls = [];
  mockNodes = [];
  semanticPairsOverride = null;
  entityPairsOverride = null;
  temporalPairsOverride = null;
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("Synapse Formation IDF & Batching", () => {
  describe("IDF weighting math", () => {
    it("matches clamp(0.8 - 0.1 * ln(1 + df), 0.3, 0.8) for rare and hub entities", () => {
      // Verified production targets from commit 9038e64: df=2 -> 0.690, df=12 -> 0.544
      expect(computeEntityIdfStrength(2)).toBeCloseTo(0.69, 3);
      expect(computeEntityIdfStrength(12)).toBeCloseTo(0.544, 3);
      expect(computeEntityIdfStrength(2)).toBeGreaterThan(computeEntityIdfStrength(12));
    });

    it("clamps at ceiling 0.8 and floor 0.3", () => {
      expect(computeEntityIdfStrength(0)).toBe(0.8);
      expect(computeEntityIdfStrength(1000)).toBe(0.3);
      expect(computeEntityIdfStrength(1_000_000)).toBe(0.3);
    });

    it("normalizes pair endpoints (memoryA < memoryB) and keeps strongest strength on duplicate", () => {
      const deduped = dedupePairs(
        [
          { new_id: 20, match_id: 10, similarity: 0.42 },
          { new_id: 10, match_id: 20, similarity: 0.69 },
        ],
        "entity_shared",
        (p) => Math.min(Math.max(Number(p.similarity ?? 0.3), 0.3), 0.8),
        0.01
      );

      expect(deduped).toEqual([
        {
          memoryA: 10,
          memoryB: 20,
          connectionType: "entity_shared",
          connectionStrength: 0.69,
          decayRate: 0.01,
        },
      ]);
    });
  });

  describe("Batched queries & valid_until IS NULL invariant", () => {
    it("returns 0 immediately for empty newNodeIds without hitting the DB", async () => {
      const count = await formSynapses(1, []);
      expect(count).toBe(0);
      expect(executedCalls).toHaveLength(0);
      expect(upsertCalls).toHaveLength(0);
    });

    it("enforces valid_until IS NULL on every memory_nodes reference in semantic, entity, and temporal queries", async () => {
      mockNodes = [
        {
          id: 101,
          agent_id: 7,
          status: "active",
          valid_until: null,
          entities: ["Sunset Valley"],
          source: "notes.md",
          embedding: [1, 0],
        },
      ];

      await formSynapses(7, [101]);

      expect(executedCalls).toHaveLength(3);

      const semanticSql = executedCalls[0].sql;
      expect(semanticSql).toContain("a.valid_until IS NULL");
      expect(semanticSql).toContain("b.valid_until IS NULL");

      const entitySql = executedCalls[1].sql;
      expect(entitySql).toMatch(/WHERE agent_id = \? AND status = 'active' AND valid_until IS NULL/i);
      expect(entitySql).toContain("m.valid_until IS NULL");
      expect(entitySql).toContain("n.valid_until IS NULL");
      expect(entitySql).toContain("n2.valid_until IS NULL");
      expect(entitySql).toContain("m2.valid_until IS NULL");
      expect(entitySql).toContain("0.8 - 0.1 * LN(1 + ed.df)");

      const temporalSql = executedCalls[2].sql;
      expect(temporalSql).toContain("s.valid_until IS NULL");
      expect(temporalSql).toContain("n.valid_until IS NULL");
    });

    it("excludes superseded nodes (valid_until IS NOT NULL) from DF calculation and all synapse types", async () => {
      // Suppose "Sunset Valley" appears in 2 active nodes (1, 2) and 10 superseded nodes (10..19).
      // Active df must be 2 (~0.690), NOT 12 (~0.544), and superseded nodes must never get linked.
      mockNodes = [
        {
          id: 1,
          agent_id: 1,
          status: "active",
          valid_until: null,
          entities: ["Sunset Valley"],
          source: "session.md",
          embedding: [1, 0],
        },
        {
          id: 2,
          agent_id: 1,
          status: "active",
          valid_until: null,
          entities: ["Sunset Valley"],
          source: "session.md",
          embedding: [0.99, 0.1],
        },
        // Superseded node sharing embedding, entity, and source
        {
          id: 3,
          agent_id: 1,
          status: "active",
          valid_until: "2026-11-10T00:00:00Z",
          entities: ["Sunset Valley"],
          source: "session.md",
          embedding: [1, 0],
        },
      ];
      for (let id = 10; id < 20; id++) {
        mockNodes.push({
          id,
          agent_id: 1,
          status: "active",
          valid_until: "2026-11-01T00:00:00Z",
          entities: ["Sunset Valley"],
          source: null,
          embedding: null,
        });
      }

      const stderrSpy = jest.spyOn(console, "error").mockImplementation(() => {});
      const stdoutSpy = jest.spyOn(console, "log").mockImplementation(() => {});

      const created = await formSynapses(1, [1]);

      expect(created).toBe(3); // 1 semantic + 1 entity_shared + 1 temporal (all between 1 and 2, never 3 or 10..19)

      const entityUpsert = upsertCalls.find((u) =>
        u.values.some((v) => v.connectionType === "entity_shared")
      );
      expect(entityUpsert).toBeDefined();
      expect(entityUpsert!.values).toHaveLength(1);
      expect(entityUpsert!.values[0].memoryA).toBe(1);
      expect(entityUpsert!.values[0].memoryB).toBe(2);
      // Active df = 2 -> ~0.690 (not df=13 -> ~0.536)
      expect(entityUpsert!.values[0].connectionStrength).toBeCloseTo(0.69, 3);
      // Re-encounters ratchet connectionStrength via GREATEST on conflict
      expect(entityUpsert!.conflictSet).toHaveProperty("connectionStrength");
      expect(entityUpsert!.conflictSet).toHaveProperty("activationCount");
      expect(entityUpsert!.conflictSet).toHaveProperty("lastActivatedAt");

      // Never link superseded node #3
      for (const call of upsertCalls) {
        for (const row of call.values) {
          expect(row.memoryA).not.toBe(3);
          expect(row.memoryB).not.toBe(3);
        }
      }

      // Logging goes to stderr, never stdout (MCP stdio safety)
      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(stderrSpy).toHaveBeenCalledWith(
        "[synapses] Formed 3 synapses for 1 new nodes (batched)"
      );
    });

    it("chunks multi-row upserts at 400 rows per batch", async () => {
      entityPairsOverride = Array.from({ length: 450 }, (_, idx) => ({
        new_id: 1,
        match_id: idx + 2,
        similarity: 0.69,
      }));
      semanticPairsOverride = [];
      temporalPairsOverride = [];

      const stderrSpy = jest.spyOn(console, "error").mockImplementation(() => {});
      const created = await formSynapses(1, [1]);

      expect(created).toBe(450);
      expect(upsertCalls).toHaveLength(2);
      expect(upsertCalls[0].values).toHaveLength(400);
      expect(upsertCalls[1].values).toHaveLength(50);
      expect(stderrSpy).toHaveBeenCalled();
    });
  });

  describe("Entity filtering before synapse formation", () => {
    it("drops junk Title-Case phrases and adjacent-canonical compounds while keeping canonical entities", () => {
      const entities = extractEntitiesSync(
        "The Root Cause was In Progress inside Program Files for SimsOnline DedicatedServer on Sunset Valley with Fiona McAllister."
      );

      expect(entities).toContain("SimsOnline");
      expect(entities).toContain("DedicatedServer");
      expect(entities).toContain("Sunset Valley");
      expect(entities).toContain("Fiona McAllister");

      expect(entities).not.toContain("Root Cause");
      expect(entities).not.toContain("In Progress");
      expect(entities).not.toContain("Program Files");
      expect(entities).not.toContain("SimsOnline DedicatedServer");
    });

    it("keeps refineProperNounPhrase and isJunkStoredEntity consistent for backfill cleanup", () => {
      expect(refineProperNounPhrase("The Program Files")).toBeNull();
      expect(isJunkStoredEntity("Program Files")).toBe(true);
      expect(isJunkStoredEntity("The Program Files")).toBe(true);
      expect(isJunkStoredEntity("SimsOnline")).toBe(false);
      expect(isJunkStoredEntity("Fiona McAllister")).toBe(false);
    });
  });
});
