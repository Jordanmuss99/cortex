import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { sql } from "drizzle-orm";
import * as schema from "../db/schema.js";

type CapturedSqlCall = { sql: string; params: unknown[] };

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

let capturedPostgresOptions: { onnotice?: (notice: { message?: string } | string) => void } | undefined;
const clientQueries: string[] = [];
const mockPostgresClient = jest.fn(async (strings: TemplateStringsArray) => {
  clientQueries.push(strings.join("?").replace(/\s+/g, " ").trim());
  return [];
});
const mockPostgresFactory = jest.fn(
  (_url: string, options?: { onnotice?: (notice: { message?: string } | string) => void }) => {
    capturedPostgresOptions = options;
    return mockPostgresClient;
  }
);

const mockOrigExecute = jest.fn<(query: unknown) => Promise<unknown>>();
let capturedExecuteCalls: CapturedSqlCall[] = [];

jest.unstable_mockModule("postgres", () => ({
  default: mockPostgresFactory,
}));

jest.unstable_mockModule("drizzle-orm/postgres-js", () => ({
  drizzle: jest.fn(() => ({
    execute: (query: unknown) => mockOrigExecute(query),
  })),
}));

jest.unstable_mockModule("../ingestion/embeddings.js", () => ({
  embedTexts: jest.fn(async () => [[0.25, 0.75]]),
  embedQuery: jest.fn(async () => [0.25, 0.75]),
}));

let db: typeof import("../db/index.js").db;
let initDatabase: typeof import("../db/index.js").initDatabase;
let refineProcedural: typeof import("../procedural/index.js").refineProcedural;

beforeAll(async () => {
  process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://localhost:5432/cortex_test";
  ({ db, initDatabase } = await import("../db/index.js"));
  ({ refineProcedural } = await import("../procedural/index.js"));
});

beforeEach(() => {
  clientQueries.length = 0;
  capturedExecuteCalls = [];
  mockOrigExecute.mockReset();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("db.execute Neon-compat rowCount reporting (1384905)", () => {
  it("uses postgres-js result.count for write queries returning empty rows", async () => {
    const writeResult = Object.assign([] as Record<string, unknown>[], { count: 14 });
    mockOrigExecute.mockResolvedValueOnce(writeResult);

    const res = await db.execute(sql`UPDATE memory_nodes SET resonance_score = 1.0`);

    expect(res.rows).toEqual([]);
    expect(res.rowCount).toBe(14);
  });

  it("preserves zero result.count when a write affects zero rows", async () => {
    const writeResult = Object.assign([] as Record<string, unknown>[], { count: 0 });
    mockOrigExecute.mockResolvedValueOnce(writeResult);

    const res = await db.execute(sql`DELETE FROM memory_synapses WHERE connection_strength < 0.1`);

    expect(res.rows).toEqual([]);
    expect(res.rowCount).toBe(0);
  });

  it("reports rowCount matching result.count for SELECT queries with rows", async () => {
    const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const selectResult = Object.assign(rows, { count: 3 });
    mockOrigExecute.mockResolvedValueOnce(selectResult);

    const res = await db.execute(sql`SELECT id FROM memory_nodes`);

    expect(res.rows).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(res.rowCount).toBe(3);
  });

  it("falls back to array length when result.count is absent", async () => {
    const rows = [{ id: 10 }, { id: 20 }];
    mockOrigExecute.mockResolvedValueOnce(rows);

    const res = await db.execute(sql`SELECT id FROM memory_nodes`);

    expect(res.rows).toEqual([{ id: 10 }, { id: 20 }]);
    expect(res.rowCount).toBe(2);
  });
});

describe("db initialization and stderr notice routing (2c86eaa + 1f3ea7e)", () => {
  it("routes Postgres notices to console.error rather than stdout", () => {
    expect(typeof capturedPostgresOptions?.onnotice).toBe("function");
    capturedPostgresOptions?.onnotice?.({ message: "relation already exists, skipping" });

    expect(console.error).toHaveBeenCalledWith(
      "[db notice]",
      "relation already exists, skipping"
    );
    expect(console.log).not.toHaveBeenCalled();
  });

  it("creates the idx_mn_entities GIN index and logs via console.error", async () => {
    await initDatabase();

    expect(clientQueries).toContain(
      "CREATE INDEX IF NOT EXISTS idx_mn_entities ON memory_nodes USING GIN(entities)"
    );
    expect(console.error).toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
  });
});

describe("refineProcedural explicit text[] literal formatting (b0bc1d2)", () => {
  const existingSkillRow = {
    name: "deploy-check",
    description: "Verify deployment health",
    trigger_context: "after release",
    steps: ["check logs", "verify health"],
    domain_tags: ["ops", "release"],
    version: 2,
  };

  function setupExecuteRouter() {
    mockOrigExecute.mockImplementation(async (query: unknown) => {
      const params: unknown[] = [];
      const text = renderQuery(query, params).replace(/\s+/g, " ").trim();
      capturedExecuteCalls.push({ sql: text, params });

      if (/^SELECT /i.test(text)) {
        return Object.assign([{ ...existingSkillRow }], { count: 1 });
      }
      if (/^UPDATE procedural_memories/i.test(text)) {
        return Object.assign([] as Record<string, unknown>[], { count: 1 });
      }
      return Object.assign([] as Record<string, unknown>[], { count: 0 });
    });
  }

  it("serializes updated steps and domain_tags as PostgreSQL text[] literal strings", async () => {
    setupExecuteRouter();

    const newVersion = await refineProcedural(7, {
      description: "Updated verification",
      steps: ["step one", "step two"],
      triggerContext: "post deploy",
      domainTags: ["ops", "smoke"],
    });

    expect(newVersion).toBe(3);

    const updateCall = capturedExecuteCalls.find((c) =>
      c.sql.startsWith("UPDATE procedural_memories")
    );
    expect(updateCall).toBeDefined();
    expect(updateCall!.sql).toContain("steps = ?::text[]");
    expect(updateCall!.sql).toContain("domain_tags = ?::text[]");

    // Bound parameters: [newDesc, stepsLiteral, newTrigger, tagsLiteral, embedding, newVersion, id]
    expect(typeof updateCall!.params[1]).toBe("string");
    expect(Array.isArray(updateCall!.params[1])).toBe(false);
    expect(updateCall!.params[1]).toBe('{"step one","step two"}');

    expect(typeof updateCall!.params[3]).toBe("string");
    expect(Array.isArray(updateCall!.params[3])).toBe(false);
    expect(updateCall!.params[3]).toBe('{"ops","smoke"}');

    expect(console.error).toHaveBeenCalledWith("[procedural] #7 refined → v3");
    expect(console.log).not.toHaveBeenCalled();
  });

  it("escapes backslashes, double quotes, and preserves commas inside elements", async () => {
    setupExecuteRouter();

    await refineProcedural(7, {
      steps: ['run "echo a,b"', String.raw`check C:\ProgramData\app`],
      domainTags: ['tag"quoted', String.raw`path\slash`],
    });

    const updateCall = capturedExecuteCalls.find((c) =>
      c.sql.startsWith("UPDATE procedural_memories")
    );
    expect(updateCall!.params[1]).toBe(
      String.raw`{"run \"echo a,b\"","check C:\\ProgramData\\app"}`
    );
    expect(updateCall!.params[3]).toBe(
      String.raw`{"tag\"quoted","path\\slash"}`
    );
  });

  it("formats empty arrays as '{}' and preserves existing arrays when omitted", async () => {
    setupExecuteRouter();

    await refineProcedural(7, {
      steps: [],
    });

    const updateCall = capturedExecuteCalls.find((c) =>
      c.sql.startsWith("UPDATE procedural_memories")
    );
    expect(updateCall!.params[1]).toBe("{}");
    expect(updateCall!.params[3]).toBe('{"ops","release"}');
  });

  it("also exports schema alongside db for consumers", () => {
    expect(schema.proceduralMemories).toBeDefined();
  });
});
