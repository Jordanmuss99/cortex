import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCortexHeaders,
  computeSinceMs,
  extractClaudeText,
  extractCodexText,
  extractCursorText,
  extractMemories,
  extractOpenClawText,
  getDatabaseSync,
  ingestMemories,
  loadState,
  normalizeOllamaV1BaseUrl,
  parseCliOptions,
  parseLlmJsonArray,
  readHermesTranscripts,
  readOpenCodeTranscripts,
  saveState,
} from "../../scripts/reflect-multi.js";
import {
  extractSkills,
  normalizeSkillItem,
  storeSkills,
} from "../../scripts/skill-harvest.js";

describe("reflect-multi & skill-harvest helpers", () => {
  const originalEnv = { ...process.env };
  let tempDir: string | null = null;

  beforeEach(() => {
    delete process.env.CORTEX_MCP_TOKEN;
    delete process.env.CORTEX_API_TOKEN;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("parses CLI options with defaults and overrides", () => {
    expect(parseCliOptions([], 40)).toEqual({
      dryRun: false,
      limit: 40,
      sinceHours: "",
      source: "all",
    });

    expect(
      parseCliOptions(["--dry-run", "--limit", "15", "--since-hours", "12", "--source", "codex"], 40)
    ).toEqual({
      dryRun: true,
      limit: 15,
      sinceHours: "12",
      source: "codex",
    });

    expect(parseCliOptions(["--limit", "bad"], 20).limit).toBe(20);
  });

  it("normalizes Ollama v1 base URLs without doubling /v1", () => {
    expect(normalizeOllamaV1BaseUrl(undefined)).toBe("http://127.0.0.1:11434/v1");
    expect(normalizeOllamaV1BaseUrl("http://localhost:11434")).toBe("http://localhost:11434/v1");
    expect(normalizeOllamaV1BaseUrl("http://localhost:11434/")).toBe("http://localhost:11434/v1");
    expect(normalizeOllamaV1BaseUrl("http://127.0.0.1:11434/v1/")).toBe("http://127.0.0.1:11434/v1");
  });

  it("builds Cortex headers with optional bearer auth", () => {
    expect(buildCortexHeaders()).toEqual({ "Content-Type": "application/json" });
    expect(buildCortexHeaders("secret-tok")).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer secret-tok",
    });
  });

  it("loads, saves state files, and computes sinceMs", () => {
    tempDir = mkdtempSync(join(tmpdir(), "cortex-reflect-state-"));
    const statePath = join(tempDir, "nested", "state.json");
    expect(loadState(statePath)).toEqual({ lastRunMs: 0 });

    saveState(statePath, { lastRunMs: 1_700_000_000_000 });
    expect(loadState(statePath)).toEqual({ lastRunMs: 1_700_000_000_000 });

    const now = 1_700_000_100_000;
    expect(computeSinceMs(now, "10", { lastRunMs: 1_700_000_000_000 })).toBe(now - 10 * 3_600_000);
    expect(computeSinceMs(now, "", { lastRunMs: 1_700_000_000_000 })).toBe(1_700_000_000_000);
    expect(computeSinceMs(now, "", { lastRunMs: 0 })).toBe(now - 26 * 3_600_000);
  });

  it("parses JSON arrays from LLM responses including reasoning fallback", () => {
    const ok = parseLlmJsonArray<{ content: string }>({
      choices: [{ message: { content: 'Here you go:\n[{"content":"abc"}]' } }],
    });
    expect(ok).toEqual({ ok: true, items: [{ content: "abc" }] });

    const fromReasoning = parseLlmJsonArray<{ content: string }>({
      choices: [{ message: { content: "", reasoning: '[{"content":"from reasoning"}]' } }],
    });
    expect(fromReasoning).toEqual({ ok: true, items: [{ content: "from reasoning" }] });

    expect(parseLlmJsonArray({ choices: [{ message: { content: "no json" } }] })).toEqual({
      ok: false,
      reason: "no_array",
    });
    expect(parseLlmJsonArray({ choices: [{ message: { content: "[broken]" } }] })).toEqual({
      ok: false,
      reason: "parse_error",
    });
  });

  it("extracts text across Claude, Codex, Cursor, and OpenClaw JSONL formats", () => {
    expect(
      extractClaudeText([
        JSON.stringify({ type: "user", message: { content: "hello" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "world" }] } }),
        "{bad json",
      ])
    ).toBe("user: hello\n\nassistant: world");

    expect(
      extractCodexText([
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ text: "run tests" }] },
        }),
        JSON.stringify({ type: "other", payload: { type: "tool" } }),
      ])
    ).toBe("user: run tests");

    expect(
      extractCursorText([
        JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "done" }] } }),
      ])
    ).toBe("assistant: done");

    expect(
      extractOpenClawText([
        JSON.stringify({ role: "user", content: "status" }),
        JSON.stringify({ type: "system", content: { step: 1 } }),
      ])
    ).toBe('user: status\n\nsystem: {"step":1}');
  });

  it("reads Hermes and OpenCode transcripts via node:sqlite DatabaseSync", () => {
    const DatabaseSync = getDatabaseSync();
    tempDir = mkdtempSync(join(tmpdir(), "cortex-sqlite-"));
    const hermesDbPath = join(tempDir, "hermes.db");
    const hermesDb = new DatabaseSync(hermesDbPath);
    hermesDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, started_at REAL);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, active INTEGER);
    `);
    hermesDb.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run("sess-old", "old", 100);
    hermesDb.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run("sess-new", "new", 2000);
    hermesDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)").run(1, "sess-new", "user", "First detailed message", 1);
    hermesDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)").run(2, "sess-new", "assistant", "Inactive ignored", 0);
    hermesDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)").run(3, "sess-new", "assistant", "Second detailed reply", 1);
    hermesDb.close();

    const hermes = readHermesTranscripts(hermesDbPath, 1_000_000, 10, 10);
    expect(hermes).toEqual([
      {
        source: "hermes:sess-new",
        transcript: "user: First detailed message\n\nassistant: Second detailed reply",
      },
    ]);

    const opencodeDbPath = join(tempDir, "opencode.db");
    const opencodeDb = new DatabaseSync(opencodeDbPath);
    opencodeDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, updated_at INTEGER);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT);
      CREATE TABLE parts (id INTEGER PRIMARY KEY, message_id INTEGER, content TEXT);
    `);
    opencodeDb.prepare("INSERT INTO sessions VALUES (?, ?)").run("oc-session-1234", 5000);
    opencodeDb.prepare("INSERT INTO messages VALUES (?, ?, ?)").run(1, "oc-session-1234", "user");
    opencodeDb.prepare("INSERT INTO parts VALUES (?, ?, ?)").run(1, 1, "Investigate build failure");
    opencodeDb.close();

    const opencode = readOpenCodeTranscripts(opencodeDbPath, 1000, 10, 10);
    expect(opencode).toEqual([
      {
        source: "opencode:oc-session-1",
        transcript: "user: Investigate build failure",
      },
    ]);
  });

  it("extractMemories retries on 429/503 and returns parsed items", async () => {
    const fetchMock = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '[{"content":"Use node:sqlite in Node 24","type":"learning"}]' } }],
          }),
          { status: 200 }
        )
      );

    const items = await extractMemories("transcript body", "claude:test.jsonl", {
      ollamaUrl: "http://127.0.0.1:11434",
      model: "glm-5.2:cloud",
      fetchFn: fetchMock,
      sleepFn: async () => undefined,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(items).toEqual([{ content: "Use node:sqlite in Node 24", type: "learning" }]);
  });

  it("ingestMemories reconsolidates matches, skips duplicates, and ingests on 409 or miss", async () => {
    const longContent = "Always pass --prefer-offline when running npm ci inside swarm worktrees";

    // Case 1: Dry run counts valid items and skips short ones without network calls.
    const dryFetch = jest.fn<typeof fetch>();
    const dryCount = await ingestMemories(
      [{ content: "short" }, { content: longContent, type: "learning", tags: ["npm"] }],
      "claude:dry",
      { dryRun: true, fetchFn: dryFetch }
    );
    expect(dryCount).toBe(1);
    expect(dryFetch).not.toHaveBeenCalled();

    // Case 2: Match >= 0.65 that reconsolidates cleanly.
    const reconFetch = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            results: [{ id: 42, score: 0.78, content: "Different wording existing memory" }],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "reconsolidated" }), { status: 200 }));

    const reconCount = await ingestMemories([{ content: longContent, type: "learning" }], "claude:recon", {
      cortexUrl: "http://127.0.0.1:3100",
      agentId: "arlo",
      fetchFn: reconFetch,
    });
    expect(reconCount).toBe(1);
    expect(reconFetch).toHaveBeenCalledTimes(2);
    expect(String(reconFetch.mock.calls[1][0])).toBe("http://127.0.0.1:3100/api/v1/reconsolidate");

    // Case 3: 409 from reconsolidate falls through to /api/v1/ingest.
    const fallbackFetch = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ results: [{ id: 43, score: 0.8, content: "Old fact" }] }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "closed" }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 99 }), { status: 200 }));

    const fallbackCount = await ingestMemories([{ content: longContent }], "codex:fb", {
      cortexUrl: "http://127.0.0.1:4000",
      agentId: "arlo",
      apiToken: "tok",
      fetchFn: fallbackFetch,
    });
    expect(fallbackCount).toBe(1);
    expect(String(fallbackFetch.mock.calls[2][0])).toBe("http://127.0.0.1:4000/api/v1/ingest");
  });

  it("normalizes, extracts, and stores skills via /api/v1/procedural", async () => {
    expect(normalizeSkillItem({ name: "tiny", triggerContext: "valid trigger", steps: ["a"] })).toBeNull();

    const longSteps = ["Run npm ci --prefer-offline", "Run npx tsc --noEmit", "Run npm test"];
    const normalized = normalizeSkillItem({
      name: "Verify TypeScript project",
      triggerContext: "When verifying changes in a Cortex worktree.",
      steps: longSteps,
      tags: ["ts", "jest"],
    });
    expect(normalized).toEqual({
      name: "Verify TypeScript project",
      triggerContext: "When verifying changes in a Cortex worktree.",
      description: longSteps.join("; "),
      steps: longSteps,
      proceduralType: "workflow",
      tags: ["ts", "jest"],
    });

    const fetchMock = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify([
                    {
                      name: "Verify TypeScript project",
                      triggerContext: "When verifying changes in a Cortex worktree.",
                      steps: longSteps,
                      proceduralType: "verification",
                      tags: ["jest"],
                    },
                  ]),
                },
              },
            ],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 101 }), { status: 200 }));

    const extracted = await extractSkills("transcript", "claude:test", {
      ollamaUrl: "http://127.0.0.1:11434",
      fetchFn: fetchMock,
    });
    expect(extracted).toHaveLength(1);

    const stored = await storeSkills(extracted, "claude:test", {
      cortexUrl: "http://127.0.0.1:3100",
      agentId: "arlo",
      fetchFn: fetchMock,
    });
    expect(stored).toBe(1);
    expect(String(fetchMock.mock.calls[1][0])).toBe("http://127.0.0.1:3100/api/v1/procedural");
  });
});
