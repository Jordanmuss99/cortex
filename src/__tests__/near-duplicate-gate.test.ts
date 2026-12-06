import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { once } from "node:events";
import { createServer as createHttpServer, type Server } from "node:http";
import * as schema from "../db/schema.js";

type DupCandidate = {
  id: number;
  content: string;
  similarity: number;
  validUntil?: string | null;
  status?: string;
};

let dupByChunkVector: Map<number, DupCandidate> = new Map();
let executedSql: string[] = [];
let insertedMemoryValues: Array<Record<string, unknown>> = [];
let nextInsertId = 200;

const hippocampalEncodeMock = jest.fn(
  async (_agentId: number, _embedding: number[], priority: number) => ({
    sparseCode: { indices: [0, 1], values: [0.7, 0.7], dim: 2048 },
    noveltyResult: {
      noveltyScore: 0.5,
      adjustedPriority: priority,
      resonanceScore: 5,
    },
  }),
);
const formSynapsesMock = jest.fn(async (_agentId: number, _nodeIds: number[]) => 2);
const markLabileMock = jest.fn(async (_ids: number[]) => undefined);
const reconsolidateMock = jest.fn(
  async (_memoryId: number, _newContent: string, _reason?: string, _agentId?: number) => ({
    status: "reconsolidated",
    successorMemoryId: 999,
    resonanceBoost: 3.5,
    artifactId: 55,
    previousContent: "old",
    newContent: "new",
  }),
);
const runWeeklyAuditMock = jest.fn(
  async (_agentId: number, _period?: string, _force?: boolean) => ({
    period: "2026-W49",
    tracesAnalyzed: 0,
    findings: [],
    summary: "clean",
  }),
);

function renderQuery(node: unknown): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
    return String(node);
  }
  if (Array.isArray(node)) return node.map(renderQuery).join("");
  if (typeof node === "object" && "queryChunks" in node) {
    return (node as { queryChunks: unknown[] }).queryChunks.map(renderQuery).join("");
  }
  if (typeof node === "object" && "value" in node) {
    return renderQuery((node as { value: unknown }).value);
  }
  return "?";
}

function extractVectorChunkIndex(sqlText: string): number {
  const match = sqlText.match(/\[(\d+),/);
  return match ? Number(match[1]) : 0;
}

jest.unstable_mockModule("../db/index.js", () => ({
  schema,
  initDatabase: async () => undefined,
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => {
          if (table === schema.agents) {
            return [{ id: 42, externalId: "arlo", name: "Arlo", ownerId: "rez" }];
          }
          return [];
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        if (table === schema.memoryNodes) {
          insertedMemoryValues.push(values);
        }
        const id = ++nextInsertId;
        return {
          returning: async () => [{ id }],
        };
      },
    }),
    execute: async (query: unknown) => {
      const text = renderQuery(query).replace(/\s+/g, " ").trim();
      executedSql.push(text);
      if (/FROM\s+memory_nodes/i.test(text) && /<=>/i.test(text)) {
        const chunkIdx = extractVectorChunkIndex(text);
        const candidate = dupByChunkVector.get(chunkIdx);
        // Simulate Postgres WHERE status = 'active' AND valid_until IS NULL when present
        const filtersValidUntilNull = /valid_until\s+IS\s+NULL/i.test(text);
        const filtersActive = /status\s*=\s*'active'/i.test(text);
        if (
          candidate &&
          (!filtersValidUntilNull || candidate.validUntil == null) &&
          (!filtersActive || (candidate.status ?? "active") === "active")
        ) {
          return {
            rows: [
              {
                id: candidate.id,
                content: candidate.content,
                similarity: candidate.similarity,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  },
}));

jest.unstable_mockModule("../ingestion/embeddings.js", () => ({
  embedQuery: async () => [0, 1, 0],
  embedTexts: async (texts: string[]) => texts.map((_, idx) => [idx, 1, 0]),
  EMBEDDING_DIM: 3,
  EMBEDDING_MODEL: "synthetic",
  EMBEDDING_PROVIDER: "synthetic",
}));

jest.unstable_mockModule("../ingestion/entities.js", () => ({
  extractEntities: async () => ["Cortex"],
  extractEntitiesSync: () => ["Cortex"],
  extractSemanticTags: () => ["test"],
  refineProperNounPhrase: (s: string) => s,
  isJunkStoredEntity: () => false,
}));

jest.unstable_mockModule("../ingestion/synapse-formation.js", () => ({
  formSynapses: formSynapsesMock,
}));

jest.unstable_mockModule("../hippocampus/index.js", () => ({
  hippocampalEncode: hippocampalEncodeMock,
  patternComplete: async () => [],
  dgEncode: () => ({ indices: [0, 1], values: [0.7, 0.7], dim: 2048 }),
  sparseOverlap: () => 0,
  sparseJaccard: () => 0,
  DG_CONFIG: { projectionDim: 2048, sparsityK: 64 },
  computeNovelty: async () => ({
    noveltyScore: 0.5,
    adjustedPriority: 2,
    resonanceScore: 5,
  }),
}));

jest.unstable_mockModule("../reconsolidation/index.js", () => ({
  markLabile: markLabileMock,
  isLabile: async () => true,
  reconsolidate: reconsolidateMock,
  getLabileMemories: async () => [],
}));

jest.unstable_mockModule("../metacognition/audit.js", () => ({
  runWeeklyAudit: runWeeklyAuditMock,
  formatAuditResult: (r: { summary: string }) => r.summary,
}));

let createApp: typeof import("../app.js").createApp;
let createServer: typeof import("../mcp/server.js").createServer;
let registerTools: typeof import("../mcp/server.js").registerTools;

const TOKEN = "synthetic-dedup-test-token";
let savedToken: string | undefined;
let savedThreshold: string | undefined;
let listener: Server | undefined;
let restBase = "";

function makeChunksText(chunkCount: number): string {
  // chunker.ts splits at CHUNK_SIZE=256 tokens with OVERLAP=25.
  // Unique words per slice prevent tokenizer compression while staying deterministic.
  const wordsPerChunk = 250;
  const totalWords = chunkCount === 1 ? 20 : wordsPerChunk * chunkCount + 30;
  return Array.from({ length: totalWords }, (_, i) => `word${i}`).join(" ");
}

async function startRest(): Promise<void> {
  listener = createHttpServer(createApp());
  const listening = once(listener, "listening", { signal: AbortSignal.timeout(5000) });
  listener.listen(0, "127.0.0.1");
  await listening;
  const addr = listener.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  restBase = `http://127.0.0.1:${addr.port}`;
}

async function postRestIngest(body: Record<string, unknown>) {
  const res = await fetch(`${restBase}/api/v1/ingest`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  ({ createApp } = await import("../app.js"));
  ({ createServer, registerTools } = await import("../mcp/server.js"));
});

beforeEach(() => {
  dupByChunkVector = new Map();
  executedSql = [];
  insertedMemoryValues = [];
  nextInsertId = 200;
  hippocampalEncodeMock.mockClear();
  formSynapsesMock.mockClear();
  markLabileMock.mockClear();
  reconsolidateMock.mockClear();
  runWeeklyAuditMock.mockClear();
  savedToken = process.env.CORTEX_MCP_TOKEN;
  savedThreshold = process.env.CORTEX_DUP_THRESHOLD;
  process.env.CORTEX_MCP_TOKEN = TOKEN;
  delete process.env.CORTEX_DUP_THRESHOLD;
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  if (listener) {
    listener.closeAllConnections();
    const closed = once(listener, "close");
    listener.close();
    await closed;
    listener = undefined;
  }
  jest.restoreAllMocks();
  if (savedToken === undefined) delete process.env.CORTEX_MCP_TOKEN;
  else process.env.CORTEX_MCP_TOKEN = savedToken;
  if (savedThreshold === undefined) delete process.env.CORTEX_DUP_THRESHOLD;
  else process.env.CORTEX_DUP_THRESHOLD = savedThreshold;
});

describe("REST /api/v1/ingest near-duplicate gate and priority floor", () => {
  it("skips single-chunk near-duplicates at >= 0.88 and returns existing memory metadata", async () => {
    await startRest();
    dupByChunkVector.set(0, { id: 101, content: "existing", similarity: 0.92 });

    const { status, json } = await postRestIngest({
      agentId: "arlo",
      content: "short duplicate memory",
      source: "reflect.ts",
      sourceType: "api",
    });

    expect(status).toBe(200);
    expect(json).toEqual({
      agentId: "arlo",
      chunksStored: 0,
      nodeIds: [],
      synapsesFormed: 0,
      skipped: true,
      duplicateOf: 101,
      similarity: 0.92,
    });
    expect(insertedMemoryValues).toHaveLength(0);
    expect(hippocampalEncodeMock).not.toHaveBeenCalled();
    expect(formSynapsesMock).not.toHaveBeenCalled();
  });

  it("checks multi-chunk embeddings (up to 5) and skips entire ingest if a later chunk matches", async () => {
    await startRest();
    dupByChunkVector.set(0, { id: 11, content: "c0", similarity: 0.42 });
    dupByChunkVector.set(1, { id: 12, content: "c1", similarity: 0.65 });
    dupByChunkVector.set(2, { id: 13, content: "c2", similarity: 0.91 });

    const { status, json } = await postRestIngest({
      agentId: "arlo",
      content: makeChunksText(3),
      sourceType: "api",
    });

    expect(status).toBe(200);
    expect(json.skipped).toBe(true);
    expect(json.duplicateOf).toBe(13);
    expect(json.similarity).toBe(0.91);
    expect(insertedMemoryValues).toHaveLength(0);
    const dupQueries = executedSql.filter((q) => /FROM memory_nodes/i.test(q));
    expect(dupQueries).toHaveLength(3);
  });

  it("caps multi-chunk duplicate checks at the first 5 chunks", async () => {
    await startRest();
    // Chunk index 5 has a high similarity, but only indices 0..4 are checked.
    dupByChunkVector.set(5, { id: 99, content: "late", similarity: 0.99 });

    const { status, json } = await postRestIngest({
      agentId: "arlo",
      content: makeChunksText(6),
      sourceType: "api",
    });

    expect(status).toBe(200);
    expect(json.skipped).toBeUndefined();
    expect(json.chunksStored).toBeGreaterThanOrEqual(6);
    const dupQueries = executedSql.filter((q) => /FROM memory_nodes/i.test(q));
    expect(dupQueries).toHaveLength(5);
  });

  it("bypasses the REST near-duplicate gate when force=true", async () => {
    await startRest();
    dupByChunkVector.set(0, { id: 101, content: "existing", similarity: 0.99 });

    const { status, json } = await postRestIngest({
      agentId: "arlo",
      content: "forced distinct memory",
      force: true,
    });

    expect(status).toBe(200);
    expect(json.skipped).toBeUndefined();
    expect(json.chunksStored).toBe(1);
    expect(executedSql.filter((q) => /FROM memory_nodes/i.test(q))).toHaveLength(0);
  });

  it("respects CORTEX_DUP_THRESHOLD override", async () => {
    process.env.CORTEX_DUP_THRESHOLD = "0.95";
    await startRest();
    dupByChunkVector.set(0, { id: 101, content: "existing", similarity: 0.91 });

    const { status, json } = await postRestIngest({
      agentId: "arlo",
      content: "below custom threshold",
    });

    expect(status).toBe(200);
    expect(json.chunksStored).toBe(1);
    expect(json.skipped).toBeUndefined();
  });

  it("filters duplicate-check queries with status = 'active' AND valid_until IS NULL", async () => {
    await startRest();
    // Superseded row must be ignored by valid_until IS NULL
    dupByChunkVector.set(0, {
      id: 88,
      content: "superseded memory",
      similarity: 0.98,
      validUntil: "2026-11-15T00:00:00Z",
    });

    const { status, json } = await postRestIngest({
      agentId: "arlo",
      content: "fresh superseding memory",
    });

    expect(status).toBe(200);
    expect(json.chunksStored).toBe(1);
    const dupQueries = executedSql.filter((q) => /FROM memory_nodes/i.test(q));
    expect(dupQueries.length).toBeGreaterThan(0);
    for (const q of dupQueries) {
      expect(q).toMatch(/status\s*=\s*'active'/i);
      expect(q).toMatch(/valid_until\s+IS\s+NULL/i);
    }
  });

  it.each([0, 1, 2, undefined])(
    "clamps observation priority %s to P3 floor",
    async (reqPriority) => {
      await startRest();
      const body: Record<string, unknown> = {
        agentId: "arlo",
        content: "ephemeral observation",
        sourceType: "observation",
      };
      if (reqPriority !== undefined) body.priority = reqPriority;

      const { status } = await postRestIngest(body);
      expect(status).toBe(200);
      expect(hippocampalEncodeMock).toHaveBeenCalledWith(42, expect.any(Array), 3);
      expect(insertedMemoryValues[0]?.priority).toBe(3);
    },
  );

  it("preserves observation priority >= 3 and non-observation priority < 3", async () => {
    await startRest();
    await postRestIngest({
      agentId: "arlo",
      content: "p4 observation",
      sourceType: "observation",
      priority: 4,
    });
    await postRestIngest({
      agentId: "arlo",
      content: "p1 api memory",
      sourceType: "api",
      priority: 1,
    });

    expect(hippocampalEncodeMock).toHaveBeenNthCalledWith(1, 42, expect.any(Array), 4);
    expect(hippocampalEncodeMock).toHaveBeenNthCalledWith(2, 42, expect.any(Array), 1);
  });
});

describe("MCP cortex_ingest near-duplicate gate and preserved main invariants", () => {
  async function connectMcp() {
    const server = createServer();
    registerTools(server);
    const client = new Client({ name: "dedup-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return { server, client };
  }

  it("refuses single-chunk near-duplicate, calls markLabile, and filters valid_until IS NULL", async () => {
    const { server, client } = await connectMcp();
    try {
      dupByChunkVector.set(0, {
        id: 77,
        content: "PostgreSQL pool max is 20 connections.",
        similarity: 0.934,
      });

      const result = await client.callTool({
        name: "cortex_ingest",
        arguments: {
          agent_id: "arlo",
          content: "PostgreSQL pool max is 20 connections",
        },
      });

      const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(text).toContain("NOT STORED - near-duplicate of memory #77");
      expect(text).toContain("cosine similarity 0.934");
      expect(text).toContain("Memory #77 is now LABILE for 1 hour");
      expect(text).toContain("cortex_reconsolidate(memory_id=77");
      expect(markLabileMock).toHaveBeenCalledTimes(1);
      expect(markLabileMock).toHaveBeenCalledWith([77]);
      expect(insertedMemoryValues).toHaveLength(0);

      const dupQueries = executedSql.filter((q) => /FROM memory_nodes/i.test(q));
      expect(dupQueries).toHaveLength(1);
      expect(dupQueries[0]).toMatch(/status\s*=\s*'active'/i);
      expect(dupQueries[0]).toMatch(/valid_until\s+IS\s+NULL/i);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("bypasses MCP near-duplicate gate when force=true or content is multi-chunk", async () => {
    const { server, client } = await connectMcp();
    try {
      dupByChunkVector.set(0, {
        id: 77,
        content: "Existing memory",
        similarity: 0.98,
      });

      const forced = await client.callTool({
        name: "cortex_ingest",
        arguments: {
          agent_id: "arlo",
          content: "Distinct single-chunk memory",
          force: true,
        },
      });
      expect((forced.content as Array<{ text: string }>)[0]?.text).toContain(
        "Stored 1 memory chunks",
      );

      const multi = await client.callTool({
        name: "cortex_ingest",
        arguments: {
          agent_id: "arlo",
          content: makeChunksText(2),
        },
      });
      expect((multi.content as Array<{ text: string }>)[0]?.text).toMatch(
        /Stored [2-9]\d* memory chunks/,
      );
      expect(markLabileMock).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("ignores superseded rows (valid_until IS NOT NULL) during MCP near-duplicate check", async () => {
    const { server, client } = await connectMcp();
    try {
      dupByChunkVector.set(0, {
        id: 55,
        content: "Superseded memory",
        similarity: 0.99,
        validUntil: "2026-11-15T00:00:00Z",
      });

      const res = await client.callTool({
        name: "cortex_ingest",
        arguments: {
          agent_id: "arlo",
          content: "Active replacement memory",
        },
      });

      expect((res.content as Array<{ text: string }>)[0]?.text).toContain(
        "Stored 1 memory chunks",
      );
      expect(markLabileMock).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("preserves main 3a67830 cortex_audit force=true, 5e480b0 reconsolidate, and 3744422 tool loop hints", async () => {
    const { server, client } = await connectMcp();
    try {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      expect(byName.get("cortex_search")?.description).toContain("1-hour LABILE window");
      expect(byName.get("cortex_ingest")?.description).toContain("GENUINELY NOVEL");
      expect(byName.get("cortex_reconsolidate")?.description).toContain("PREFER this over cortex_ingest");
      expect(byName.get("cortex_skill_store")?.description).toContain("FIRST check cortex_skill_retrieve");

      await client.callTool({
        name: "cortex_audit",
        arguments: { agent_id: "arlo", period: "2026-W49" },
      });
      expect(runWeeklyAuditMock).toHaveBeenCalledWith(42, "2026-W49", true);

      const recon = await client.callTool({
        name: "cortex_reconsolidate",
        arguments: {
          agent_id: "arlo",
          memory_id: 77,
          new_content: "updated fact",
          reason: "correction",
        },
      });
      expect(reconsolidateMock).toHaveBeenCalledWith(77, "updated fact", "correction", 42);
      expect((recon.content as Array<{ text: string }>)[0]?.text).toContain("successor #999");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
