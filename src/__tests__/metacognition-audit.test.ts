import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as schema from "../db/schema.js";

type InsertedRow = { table: unknown; values: Record<string, unknown> };
type TraceRow = {
  id: number;
  agentId: number;
  artifactType: string;
  content: Record<string, unknown>;
  createdAt: Date;
};

let recentAuditRows: Array<{ id: number }> = [];
let traceRows: TraceRow[] = [];
let insertedRows: InsertedRow[] = [];
let executedSql: string[] = [];

let overdueRows: Array<Record<string, unknown>> = [];
let openItemRows: Array<Record<string, unknown>> = [];
let relationshipCount = 0;

function renderQuery(node: unknown): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(renderQuery).join("");
  if (typeof node === "object" && "queryChunks" in node) {
    return (node as { queryChunks: unknown[] }).queryChunks.map(renderQuery).join("");
  }
  if (typeof node === "object" && "value" in node) {
    return renderQuery((node as { value: unknown }).value);
  }
  return "?";
}

function makeThenableQuery<T>(rows: T[]) {
  const promise = Promise.resolve(rows);
  return {
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
    finally: promise.finally.bind(promise),
    limit: async () => rows,
    orderBy: async () => rows,
  };
}

jest.unstable_mockModule("../db/index.js", () => ({
  schema,
  initDatabase: async () => undefined,
  db: {
    select: (projection?: Record<string, unknown>) => ({
      from: (table: unknown) => ({
        where: () => {
          if (table === schema.agents) {
            return makeThenableQuery([{ id: 42, externalId: "arlo" }]);
          }
          if (table === schema.cognitiveArtifacts) {
            return makeThenableQuery(projection ? recentAuditRows : traceRows);
          }
          if (table === schema.backgroundThreads) {
            return makeThenableQuery([]);
          }
          return makeThenableQuery([]);
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        insertedRows.push({ table, values });
        return {
          returning: async () => [{ id: insertedRows.length }],
        };
      },
    }),
    execute: async (query: unknown) => {
      const text = renderQuery(query).replace(/\s+/g, " ").trim();
      executedSql.push(text);
      if (/SELECT COUNT\(\*\)::int AS n FROM relationship_graph/i.test(text)) {
        return { rows: [{ n: relationshipCount }], rowCount: 1 };
      }
      if (/FROM relationship_graph/i.test(text) && /open_items/i.test(text)) {
        return { rows: openItemRows, rowCount: openItemRows.length };
      }
      if (/FROM relationship_graph/i.test(text) && /contact_frequency/i.test(text)) {
        return { rows: overdueRows, rowCount: overdueRows.length };
      }
      return { rows: [], rowCount: 0 };
    },
  },
}));

let runWeeklyAudit: typeof import("../metacognition/audit.js").runWeeklyAudit;
let runRelationalThread: typeof import("../cognition/background-threads.js").runRelationalThread;
let createServer: typeof import("../mcp/server.js").createServer;
let registerTools: typeof import("../mcp/server.js").registerTools;

let savedWorkspace: string | undefined;

beforeAll(async () => {
  ({ runWeeklyAudit } = await import("../metacognition/audit.js"));
  ({ runRelationalThread } = await import("../cognition/background-threads.js"));
  ({ createServer, registerTools } = await import("../mcp/server.js"));
});

beforeEach(() => {
  recentAuditRows = [];
  traceRows = [];
  insertedRows = [];
  executedSql = [];
  overdueRows = [];
  openItemRows = [];
  relationshipCount = 0;
  savedWorkspace = process.env.CORTEX_WORKSPACE;
  delete process.env.CORTEX_WORKSPACE;
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  if (savedWorkspace === undefined) delete process.env.CORTEX_WORKSPACE;
  else process.env.CORTEX_WORKSPACE = savedWorkspace;
  jest.restoreAllMocks();
});

function artifactInserts() {
  return insertedRows.filter((row) => row.table === schema.cognitiveArtifacts);
}

describe("runWeeklyAudit (3a67830 fixes)", () => {
  it("does not emit a low-confidence alarm or correction artifact when zero traces exist", async () => {
    const result = await runWeeklyAudit(42, "2026-W22");

    expect(result.tracesAnalyzed).toBe(0);
    expect(result.avgConfidence).toBe(0);
    expect(result.patterns).toEqual([]);
    expect(result.biasIndicators).toEqual([]);
    expect(result.alignmentNotes).toEqual([]);

    const artifacts = artifactInserts();
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0].values.artifactType).toBe("audit");
    expect(artifacts.some((a) => a.values.artifactType === "correction")).toBe(false);
    expect(artifacts.some((a) => a.values.artifactType === "audit_feedback")).toBe(false);
  });

  it("stores real findings as audit_feedback instead of correction and logs to stderr", async () => {
    traceRows = [
      {
        id: 101,
        agentId: 42,
        artifactType: "reasoning_trace",
        content: { decision: "deploy", chosen: "wait", confidence: 0.2 },
        createdAt: new Date(),
      },
      {
        id: 102,
        agentId: 42,
        artifactType: "reasoning_trace",
        content: { decision: "deploy", chosen: "ship", confidence: 0.25 },
        createdAt: new Date(),
      },
    ];

    const result = await runWeeklyAudit(42, "2026-W22");

    expect(result.patterns.some((p) => p.includes("Low confidence trend"))).toBe(true);
    expect(result.patterns.some((p) => p.includes("Potential inconsistency"))).toBe(true);

    const artifacts = artifactInserts();
    expect(artifacts).toHaveLength(2);
    expect(artifacts.map((a) => a.values.artifactType)).toEqual(["audit", "audit_feedback"]);
    expect(artifacts[1].values.resonanceScore).toBe(8.0);
    expect(artifacts[1].values.content).toMatchObject({
      type: "audit_feedback",
      period: "2026-W22",
      patternCount: 2,
    });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("as audit_feedback artifact"),
    );
    expect(console.log).not.toHaveBeenCalled();
  });

  it("gates SOUL.md / PRIME-CONTEXT.md alignment checks on CORTEX_WORKSPACE", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cortex-audit-"));
    try {
      await writeFile(join(dir, "SOUL.md"), "# Soul\nTruth and loyalty.\n", "utf8");
      await writeFile(join(dir, "PRIME-CONTEXT.md"), "# Prime\n", "utf8");

      process.env.CORTEX_WORKSPACE = dir;
      traceRows = [
        {
          id: 201,
          agentId: 42,
          artifactType: "reasoning_trace",
          content: { decision: "review", chosen: "truth\u2014verified", confidence: 0.7 },
          createdAt: new Date(),
        },
      ];

      const result = await runWeeklyAudit(42, "2026-W22");
      expect(result.alignmentNotes).toContain("Trace #201 references core values: truth");
      expect(result.biasIndicators).toContain("Trace #201 contains em-dash (writing style violation)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports a clear alignment note when CORTEX_WORKSPACE is set but identity files are missing", async () => {
    const missingDir = join(tmpdir(), "cortex-missing-workspace-does-not-exist");
    process.env.CORTEX_WORKSPACE = missingDir;

    const result = await runWeeklyAudit(42, "2026-W22");
    expect(result.alignmentNotes).toEqual([
      `CORTEX_WORKSPACE is set but SOUL.md / PRIME-CONTEXT.md could not be read in ${missingDir}`,
    ]);
  });

  it("dedups scheduled weekly audits within 6 days unless force=true", async () => {
    recentAuditRows = [{ id: 999 }];

    const skipped = await runWeeklyAudit(42, "2026-W22");
    expect(skipped.tracesAnalyzed).toBe(0);
    expect(artifactInserts()).toHaveLength(0);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Skipped storing"),
    );

    const forced = await runWeeklyAudit(42, "2026-W22", true);
    expect(forced.tracesAnalyzed).toBe(0);
    expect(artifactInserts()).toHaveLength(1);
    expect(artifactInserts()[0].values.artifactType).toBe("audit");
  });

  it("forces storage when invoked through the cortex_audit MCP tool", async () => {
    recentAuditRows = [{ id: 999 }];

    const server = createServer();
    registerTools(server);
    const client = new Client({ name: "audit-mcp-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const response = await client.callTool({
        name: "cortex_audit",
        arguments: { agent_id: "arlo", period: "2026-W22" },
      });

      expect(response.isError).not.toBe(true);
      expect(artifactInserts()).toHaveLength(1);
      expect(artifactInserts()[0].values.artifactType).toBe("audit");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("runRelationalThread (3a67830 fixes)", () => {
  it("reports an empty relationship graph without querying memory_nodes entities", async () => {
    relationshipCount = 0;

    const result = await runRelationalThread(42);

    expect(result.insights).toEqual([]);
    expect(result.actions).toEqual([]);
    expect(result.questions).toEqual([
      "Relationship graph is empty. Seed contacts with cortex_relationship_update so relational cognition has data to work with.",
    ]);
    expect(executedSql.some((s) => /memory_nodes/i.test(s))).toBe(false);
    expect(executedSql.some((s) => /unnest\(entities\)/i.test(s))).toBe(false);
  });

  it("reports populated graph status cleanly when nothing is overdue or open", async () => {
    relationshipCount = 7;

    const result = await runRelationalThread(42);

    expect(result.insights).toEqual([
      "Relationship graph has 7 contact(s); none overdue and no open items.",
    ]);
    expect(result.actions).toEqual([]);
    expect(result.questions).toEqual([]);
    expect(executedSql.some((s) => /memory_nodes/i.test(s))).toBe(false);
  });

  it("reports overdue contacts and open items without emitting empty-graph or all-clear messages", async () => {
    relationshipCount = 3;
    overdueRows = [
      {
        person_name: "Alice",
        relationship_type: "collaborator",
        last_contact: "2026-01-01T00:00:00.000Z",
        contact_frequency: "weekly",
        importance_score: 9,
      },
    ];
    openItemRows = [
      {
        person_name: "Bob",
        open_items: [{ text: "Send API spec", done: false }],
        importance_score: 8,
      },
    ];

    const result = await runRelationalThread(42);

    expect(result.insights).toEqual([
      "1 contacts are overdue for check-in",
      "1 total open items across 1 contacts",
    ]);
    expect(result.actions).toHaveLength(2);
    expect(result.questions).toEqual([]);
  });
});
