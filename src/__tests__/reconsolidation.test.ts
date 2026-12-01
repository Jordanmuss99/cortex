import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import * as schema from "../db/schema.js";

type Call = { sql: string; params: unknown[] };
let calls: Call[] = [];
let memoryRow: Record<string, unknown> | null = {};
let insertId = 900;
let insertedTableRows: Array<{ table: unknown; values: unknown; id: number }> = [];
let failOnUpdate = false;

// Drizzle hands execute() an un-rendered SQL object of nested
// { queryChunks: [...] } structures with StringChunk ({ value: [...] }) literals
// and bound parameter values (strings, numbers, etc.) interleaved.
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
  // drizzle StringChunk wrapper: { value: [literalSqlPieces] }
  if (typeof node === "object" && "value" in node) {
    return renderQuery((node as { value: unknown }).value, params, true);
  }
  params.push(node);
  return "?";
}

function router(query: unknown): { rows: unknown[]; rowCount: number } {
  const params: unknown[] = [];
  const text = renderQuery(query, params).replace(/\s+/g, " ").trim();
  calls.push({ sql: text, params });

  if (/^SELECT /i.test(text) && /FROM memory_nodes/i.test(text) && /WHERE id = \?/i.test(text)) {
    if (!memoryRow) return { rows: [], rowCount: 0 };
    if (memoryRow.valid_until !== null && memoryRow.valid_until !== undefined) {
      return { rows: [], rowCount: 0 };
    }
    if (memoryRow.superseded_by !== null && memoryRow.superseded_by !== undefined) {
      return { rows: [], rowCount: 0 };
    }
    // Emulate the SQL's optional agent predicate: when the query is scoped
    // ("AND agent_id = ?" present), only the owning agent's row is returned.
    if (/AND agent_id = \?/.test(text)) {
      const scoped = params[params.length - 1];
      return scoped === memoryRow.agent_id
        ? { rows: [memoryRow], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    return { rows: [memoryRow], rowCount: 1 };
  }

  if (/^INSERT INTO memory_nodes/i.test(text)) {
    const newId = ++insertId;
    return { rows: [{ id: newId }], rowCount: 1 };
  }

  if (/^UPDATE memory_nodes/i.test(text)) {
    if (failOnUpdate) {
      throw new Error("Simulated concurrent conflict during prior node retirement");
    }
    return { rows: [{ id: memoryRow?.id ?? 7 }], rowCount: 1 };
  }

  if (/^INSERT INTO memory_synapses/i.test(text)) {
    return { rows: [{ id: ++insertId }, { id: ++insertId }], rowCount: 2 };
  }

  return { rows: [], rowCount: 0 };
}

jest.unstable_mockModule("../db/index.js", () => ({
  schema,
  initDatabase: jest.fn(async () => undefined),
  db: { execute: jest.fn(async (q: unknown) => router(q)) },
}));
jest.unstable_mockModule("../ingestion/embeddings.js", () => ({
  embedTexts: async () => [[0, 1]],
  embedQuery: async () => [0, 1],
  EMBEDDING_DIM: 2,
  EMBEDDING_MODEL: "synthetic",
  EMBEDDING_PROVIDER: "synthetic",
}));
jest.unstable_mockModule("../hippocampus/index.js", () => ({
  hippocampalEncode: async () => ({
    sparseCode: { indices: [1, 2], values: [0.5, 0.5], dim: 4096 },
    noveltyResult: {
      noveltyScore: 0.5,
      resonanceScore: 6,
      adjustedPriority: 1,
      predictedSimilarity: 0.5,
      sparseMismatch: 0.5,
    },
  }),
  dgEncode: () => ({ indices: [], values: [], dim: 4096 }),
  computeNovelty: async () => ({}),
  patternComplete: async () => [],
  sparseOverlap: () => 0,
  sparseJaccard: () => 0,
  DG_CONFIG: {},
}));

let reconsolidate: typeof import("../reconsolidation/index.js").reconsolidate;
let dbMock: Record<string, unknown>;

const baseMemory = {
  id: 7,
  agent_id: 42,
  content: "old belief",
  summary: "prior summary",
  source: "project:cortex-server/notes/x.md",
  source_type: "markdown",
  chunk_index: 3,
  entities: ["Cortex"],
  semantic_tags: ["project:cortex-server", "agent:arlo", "provenance:cortex/notes/x.md@7264a26"],
  priority: 2,
  resonance_score: 5,
  valid_until: null,
  superseded_by: null,
  last_recalled_at: new Date("2026-11-06T12:00:00Z"),
};

beforeAll(async () => {
  ({ reconsolidate } = await import("../reconsolidation/index.js"));
  dbMock = (await import("../db/index.js")).db as unknown as Record<string, unknown>;
});

beforeEach(() => {
  calls = [];
  memoryRow = { ...baseMemory };
  insertId = 900;
  insertedTableRows = [];
  failOnUpdate = false;
  // Keep wall-clock inside the 1-hour labile window for the default fixture.
  jest.useFakeTimers({ now: Date.parse("2026-11-06T12:30:00Z") });
  dbMock.insert = (table: unknown) => ({
    values: (vals: unknown) => {
      const id = ++insertId;
      insertedTableRows.push({ table, values: vals, id });
      return {
        returning: async () => [{ id }],
      };
    },
  });
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const sqlFor = (fragment: string) => calls.find((c) => c.sql.includes(fragment));

describe("reconsolidate agent scoping (cross-tenant update boundary)", () => {
  it("pins the lookup to the caller's agent namespace when agentId is provided", async () => {
    const result = await reconsolidate(7, "new belief", "correction", 42);
    expect(result.status).toBe("reconsolidated");
    const query = sqlFor("WHERE id = ?");
    expect(query?.sql).toMatch(/AND agent_id = \?/);
    expect(query?.params).toContain(42);
  });

  it("reports not_found for another agent's memory without any UPDATE or INSERT", async () => {
    const result = await reconsolidate(7, "new belief", "correction", 99);
    expect(result.status).toBe("not_found");
    expect(sqlFor("UPDATE memory_nodes")).toBeUndefined();
    expect(sqlFor("INSERT INTO memory_nodes")).toBeUndefined();
    expect(sqlFor("WHERE id = ?")?.params).toContain(99);
  });

  it("re-applies the owner predicate on the prior-node supersession UPDATE", async () => {
    await reconsolidate(7, "new belief", "correction", 42);
    const update = sqlFor("UPDATE memory_nodes");
    expect(update?.sql).toMatch(/agent_id = \?/);
    expect(update?.params).toContain(42);
  });

  it("keeps the legacy unscoped behavior when no agentId is passed", async () => {
    const result = await reconsolidate(7, "new belief", "correction");
    expect(result.status).toBe("reconsolidated");
    expect(sqlFor("WHERE id = ?")?.sql).not.toMatch(/WHERE .*agent_id/);
  });
});

describe("append-only reconsolidation lineage & provenance preservation", () => {
  it("creates an immutable successor node, retires prior node with superseded_by + valid_until, and never overwrites content in place", async () => {
    const result = await reconsolidate(7, "updated architecture ruling", "correction", 42);

    expect(result.status).toBe("reconsolidated");
    expect(result.memoryId).toBe(7);
    expect(result.successorMemoryId).toBeDefined();
    expect(result.successorMemoryId).not.toBe(7);
    expect(result.supersededBy).toBe(result.successorMemoryId);

    // 1. Prior node content is NEVER mutated in place
    expect(calls.some((c) => /UPDATE memory_nodes[\s\S]*SET content/i.test(c.sql))).toBe(false);

    // 2. Successor node is inserted with valid_from = NOW() and preserves (project, agent, provenance)
    const insertNodeCall = sqlFor("INSERT INTO memory_nodes");
    expect(insertNodeCall).toBeDefined();
    expect(insertNodeCall?.sql).toContain("valid_from");
    expect(insertNodeCall?.sql).toContain("NOW()");
    expect(insertNodeCall?.params).toContain(42); // agent_id
    expect(insertNodeCall?.params).toContain("updated architecture ruling");
    expect(insertNodeCall?.params).toContain("project:cortex-server/notes/x.md"); // source
    expect(insertNodeCall?.params).toContain("markdown"); // source_type
    const tagsParam = insertNodeCall?.params.find(
      (p) => typeof p === "string" && p.startsWith("{") && p.includes("project:cortex-server")
    );
    expect(tagsParam).toBeDefined();
    expect(tagsParam).toContain("agent:arlo");
    expect(tagsParam).toContain("provenance:cortex/notes/x.md@7264a26");

    // 3. Prior node is retired with valid_until = NOW(), superseded_by = successorId, last_recalled_at = NULL
    const retireCall = sqlFor("UPDATE memory_nodes");
    expect(retireCall).toBeDefined();
    expect(retireCall?.sql).toContain("valid_until = NOW()");
    expect(retireCall?.sql).toMatch(/superseded_by = \?/);
    expect(retireCall?.sql).toContain("last_recalled_at = NULL");
    expect(retireCall?.params).toContain(result.successorMemoryId);

    // 4. Prior hippocampal code is NOT deleted; new hippocampal code points to successorId
    expect(calls.some((c) => /DELETE FROM hippocampal_codes/i.test(c.sql))).toBe(false);
    const hcInsert = insertedTableRows.find((r) => r.table === schema.hippocampalCodes);
    expect(hcInsert?.values).toMatchObject({
      memoryId: result.successorMemoryId,
      agentId: 42,
    });

    // 5. Active synapses are carried forward to successorId
    const carrySynapses = sqlFor("INSERT INTO memory_synapses");
    expect(carrySynapses).toBeDefined();
    expect(carrySynapses?.params).toContain(result.successorMemoryId);
    expect(carrySynapses?.params).toContain(7);

    // 6. Executed inside a single transaction (BEGIN ... COMMIT)
    const sqlSequence = calls.map((c) => c.sql);
    const beginIdx = sqlSequence.indexOf("BEGIN");
    const commitIdx = sqlSequence.indexOf("COMMIT");
    expect(beginIdx).toBeGreaterThanOrEqual(0);
    expect(commitIdx).toBeGreaterThan(beginIdx);
  });

  it("rolls back the transaction if retiring the prior node fails", async () => {
    failOnUpdate = true;
    await expect(reconsolidate(7, "updated belief", "correction", 42)).rejects.toThrow(
      /Simulated concurrent conflict/
    );
    expect(calls.map((c) => c.sql)).toContain("ROLLBACK");
    expect(calls.map((c) => c.sql)).not.toContain("COMMIT");
  });

  it("refuses to reconsolidate an already-superseded memory", async () => {
    memoryRow = { ...baseMemory, valid_until: new Date("2026-11-06T12:10:00Z"), superseded_by: 88 };
    const result = await reconsolidate(7, "another update", "correction", 42);
    expect(result.status).toBe("not_found");
    expect(sqlFor("INSERT INTO memory_nodes")).toBeUndefined();
    expect(sqlFor("UPDATE memory_nodes")).toBeUndefined();
  });

  it("refuses to update a memory recalled outside the one-hour window", async () => {
    memoryRow = { ...baseMemory, last_recalled_at: new Date("2026-11-06T10:00:00Z") };
    const result = await reconsolidate(7, "new belief", "correction", 42);
    expect(result.status).toBe("window_closed");
    expect(sqlFor("UPDATE memory_nodes")).toBeUndefined();
  });

  it("reports not_labile when the memory was never recalled", async () => {
    memoryRow = { ...baseMemory, last_recalled_at: null };
    const result = await reconsolidate(7, "new belief", "correction", 42);
    expect(result.status).toBe("not_labile");
  });

  it("reports not_found for missing or inactive memories", async () => {
    memoryRow = null;
    const result = await reconsolidate(7, "new belief", "correction", 42);
    expect(result.status).toBe("not_found");
  });
});
