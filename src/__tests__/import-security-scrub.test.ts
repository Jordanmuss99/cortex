import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as schema from "../db/schema.js";
import { isPathInsideRoot, resolveImportFile } from "../mcp/import-security.js";
import { scrubEmDashes } from "../lib/scrub.js";

type InsertedRow = { table: unknown; values: Record<string, unknown> };

let insertedRows: InsertedRow[] = [];
const agentSelectWhere = jest.fn(async () => [{ id: 42, externalId: "arlo" }]);
const mockIngestFile = jest.fn(
  async (_options: { agentId: number; sourcePath: string; sourceType?: string }) => 3,
);

function makeThenableQuery<T>(rows: T[]) {
  const promise = Promise.resolve(rows);
  return {
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
    finally: promise.finally.bind(promise),
    limit: async () => rows,
    orderBy: () => makeThenableQuery(rows),
  };
}

jest.unstable_mockModule("../db/index.js", () => ({
  schema,
  initDatabase: async () => undefined,
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          if (table === schema.agents) {
            return agentSelectWhere();
          }
          if (table === schema.cognitiveArtifacts) {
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
    execute: async () => ({ rows: [], rowCount: 0 }),
  },
}));

jest.unstable_mockModule("../ingestion/ingest-markdown.js", () => ({
  ingestFile: mockIngestFile,
  ingestCorpus: async () => undefined,
}));

let createServer: typeof import("../mcp/server.js").createServer;
let registerTools: typeof import("../mcp/server.js").registerTools;
let writeInnerMonologue: typeof import("../metacognition/inner-monologue.js").writeInnerMonologue;
let storeReasoningTrace: typeof import("../metacognition/reasoning.js").storeReasoningTrace;

beforeAll(async () => {
  ({ createServer, registerTools } = await import("../mcp/server.js"));
  ({ writeInnerMonologue } = await import("../metacognition/inner-monologue.js"));
  ({ storeReasoningTrace } = await import("../metacognition/reasoning.js"));
});

describe("MCP import path security", () => {
  const originalRoot = process.env.CORTEX_IMPORT_ROOT;
  const originalLimit = process.env.CORTEX_IMPORT_MAX_BYTES;
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    if (originalRoot === undefined) delete process.env.CORTEX_IMPORT_ROOT;
    else process.env.CORTEX_IMPORT_ROOT = originalRoot;

    if (originalLimit === undefined) delete process.env.CORTEX_IMPORT_MAX_BYTES;
    else process.env.CORTEX_IMPORT_MAX_BYTES = originalLimit;

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isPathInsideRoot enforces strict containment and blocks prefix collisions", () => {
    const root = resolve("C:\\cortex-import-root");
    expect(isPathInsideRoot(root, join(root, "notes", "daily.md"))).toBe(true);
    expect(isPathInsideRoot(root, root)).toBe(false);
    expect(isPathInsideRoot(root, join(root, "..", "outside.md"))).toBe(false);
    expect(isPathInsideRoot(root, `${root}-evil/secret.md`)).toBe(false);
  });

  it("rejects when CORTEX_IMPORT_ROOT is unset or file_path is empty/NUL", () => {
    delete process.env.CORTEX_IMPORT_ROOT;
    expect(() => resolveImportFile("memory.md")).toThrow(/CORTEX_IMPORT_ROOT is not configured/);

    const root = makeTempDir("cortex-import-empty-");
    process.env.CORTEX_IMPORT_ROOT = root;
    expect(() => resolveImportFile("")).toThrow(/non-empty path/);
    expect(() => resolveImportFile("bad\0path.md")).toThrow(/non-empty path/);
  });

  it("accepts supported regular files inside CORTEX_IMPORT_ROOT", () => {
    const root = makeTempDir("cortex-import-ok-");
    const nested = join(root, "nested");
    mkdirSync(nested);
    const mdFile = join(nested, "memory.MD");
    const jsonlFile = join(nested, "events.jsonl");
    writeFileSync(mdFile, "safe memory");
    writeFileSync(jsonlFile, '{"ok":true}\n');
    process.env.CORTEX_IMPORT_ROOT = root;

    expect(resolveImportFile("nested/memory.MD")).toBe(realpathSync(mdFile));
    expect(resolveImportFile(jsonlFile)).toBe(realpathSync(jsonlFile));
  });

  it("rejects path traversal, outside-root paths, and escaping symlinks", () => {
    const root = makeTempDir("cortex-import-root-");
    const outside = makeTempDir("cortex-outside-");
    const secret = join(outside, "secret.txt");
    writeFileSync(secret, "secret");
    process.env.CORTEX_IMPORT_ROOT = root;

    expect(() => resolveImportFile(secret)).toThrow(/inside the configured import directory/);
    expect(() => resolveImportFile("../" + secret.split(/[\\/]/).slice(-2).join("/"))).toThrow(
      /inside the configured import directory/,
    );
    expect(() => resolveImportFile(root)).toThrow(/inside the configured import directory/);

    const linkPath = join(root, "linked.txt");
    let createdSymlink = false;
    try {
      symlinkSync(secret, linkPath);
      createdSymlink = true;
    } catch {
      // Windows without Developer Mode / elevated symlink privilege cannot create file symlinks.
    }
    if (createdSymlink) {
      expect(() => resolveImportFile("linked.txt")).toThrow(/inside the configured import directory/);
    }
  });

  it("rejects directories, unsupported extensions, and oversized files", () => {
    const root = makeTempDir("cortex-import-limits-");
    const subdir = join(root, "folder.md");
    mkdirSync(subdir);
    writeFileSync(join(root, "script.sh"), "echo unsafe");
    writeFileSync(join(root, "noext"), "plain");
    writeFileSync(join(root, "large.txt"), "12345");
    process.env.CORTEX_IMPORT_ROOT = root;

    expect(() => resolveImportFile("folder.md")).toThrow(/regular file/);
    expect(() => resolveImportFile("script.sh")).toThrow(/unsupported import file type: \.sh/);
    expect(() => resolveImportFile("noext")).toThrow(/unsupported import file type: no extension/);

    process.env.CORTEX_IMPORT_MAX_BYTES = "4";
    expect(() => resolveImportFile("large.txt")).toThrow(/4 byte import limit/);
  });
});

describe("write-time em-dash scrubbing", () => {
  it("replaces em-dashes recursively while preserving hyphens and en-dashes", () => {
    const input = {
      title: "First — second",
      nested: {
        items: ["a — b — c", "keep-hyphen", "keep–en-dash"],
        count: 3,
      },
    };

    const scrubbed = scrubEmDashes(input);
    expect(scrubbed).toEqual({
      title: "First -- second",
      nested: {
        items: ["a -- b -- c", "keep-hyphen", "keep–en-dash"],
        count: 3,
      },
    });
    expect(JSON.stringify(scrubbed)).not.toContain("—");
  });

  it("returns clean content unchanged and handles undefined safely", () => {
    const clean = { ok: true, notes: ["no em-dash here"] };
    expect(scrubEmDashes(clean)).toBe(clean);
    expect(scrubEmDashes(undefined)).toBeUndefined();
  });

  it("scrubs em-dashes before inserting inner_monologue and reasoning_trace artifacts", async () => {
    insertedRows = [];
    await writeInnerMonologue(42, "Observation — important", "context — detail");
    await storeReasoningTrace(42, {
      decision: "Use guard — always",
      context: "Path check — strict",
      chosen: "realpath",
      rationale: "Blocks traversal — safely",
      confidence: 0.9,
      impacts: ["security — high"],
    });

    const artifactRows = insertedRows.filter((r) => r.table === schema.cognitiveArtifacts);
    expect(artifactRows).toHaveLength(2);
    expect(artifactRows[0].values.content).toMatchObject({
      thought: "Observation -- important",
      context: "context -- detail",
    });
    expect(artifactRows[1].values.content).toMatchObject({
      decision: "Use guard -- always",
      context: "Path check -- strict",
      rationale: "Blocks traversal -- safely",
      impacts: ["security -- high"],
    });
  });
});

describe("MCP server integration for cortex_ingest_file and cortex_artifact", () => {
  const originalRoot = process.env.CORTEX_IMPORT_ROOT;
  const originalLimit = process.env.CORTEX_IMPORT_MAX_BYTES;
  let rootDir: string;
  let outsideDir: string;
  let client: Client;
  let server: ReturnType<typeof createServer>;

  beforeEach(async () => {
    insertedRows = [];
    agentSelectWhere.mockClear();
    mockIngestFile.mockClear();

    rootDir = mkdtempSync(join(tmpdir(), "cortex-mcp-root-"));
    outsideDir = mkdtempSync(join(tmpdir(), "cortex-mcp-outside-"));
    process.env.CORTEX_IMPORT_ROOT = rootDir;
    delete process.env.CORTEX_IMPORT_MAX_BYTES;

    server = createServer();
    registerTools(server);
    client = new Client({ name: "import-security-scrub-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });

    if (originalRoot === undefined) delete process.env.CORTEX_IMPORT_ROOT;
    else process.env.CORTEX_IMPORT_ROOT = originalRoot;
    if (originalLimit === undefined) delete process.env.CORTEX_IMPORT_MAX_BYTES;
    else process.env.CORTEX_IMPORT_MAX_BYTES = originalLimit;
  });

  it("rejects outside-root and disallowed files in cortex_ingest_file without touching DB or ingestFile", async () => {
    const outsideFile = join(outsideDir, "secret.md");
    writeFileSync(outsideFile, "do not read");
    writeFileSync(join(rootDir, "payload.exe"), "binary");

    const outsideRes = await client.callTool({
      name: "cortex_ingest_file",
      arguments: { file_path: outsideFile, agent_id: "arlo" },
    });
    expect(outsideRes.isError).toBe(true);
    expect(outsideRes).toMatchObject({
      content: [{ type: "text", text: expect.stringMatching(/inside the configured import directory/) }],
    });

    const extRes = await client.callTool({
      name: "cortex_ingest_file",
      arguments: { file_path: "payload.exe", agent_id: "arlo" },
    });
    expect(extRes.isError).toBe(true);
    expect(extRes).toMatchObject({
      content: [{ type: "text", text: expect.stringMatching(/unsupported import file type/) }],
    });

    expect(agentSelectWhere).not.toHaveBeenCalled();
    expect(mockIngestFile).not.toHaveBeenCalled();
  });

  it("passes canonicalized import path to ingestFile when inside CORTEX_IMPORT_ROOT", async () => {
    const allowedFile = join(rootDir, "notes.md");
    writeFileSync(allowedFile, "# Safe note");

    const res = await client.callTool({
      name: "cortex_ingest_file",
      arguments: { file_path: "notes.md", agent_id: "arlo", source_type: "markdown" },
    });

    expect(res.isError).not.toBe(true);
    expect(mockIngestFile).toHaveBeenCalledWith({
      agentId: 42,
      sourcePath: realpathSync(allowedFile),
      sourceType: "markdown",
    });
  });

  it("scrubs em-dashes in cortex_artifact before DB insert", async () => {
    const res = await client.callTool({
      name: "cortex_artifact",
      arguments: {
        agent_id: "arlo",
        artifact_type: "learning",
        content: {
          summary: "Avoid em-dash — use double hyphen",
          nested: ["item — one"],
        },
      },
    });

    expect(res.isError).not.toBe(true);
    const artifactRows = insertedRows.filter((r) => r.table === schema.cognitiveArtifacts);
    expect(artifactRows).toHaveLength(1);
    expect(artifactRows[0].values.content).toEqual({
      summary: "Avoid em-dash -- use double hyphen",
      nested: ["item -- one"],
    });
  });
});
