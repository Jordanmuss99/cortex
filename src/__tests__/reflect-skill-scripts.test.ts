import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCortexHeaders,
  computeSinceMs,
  DEFAULT_OMNIROUTE_LAN_URL,
  extractClaudeText,
  extractCodexText,
  extractCursorText,
  extractMemories,
  extractOpenClawText,
  getDatabaseSync,
  ingestMemories,
  loadState,
  normalizeOllamaV1BaseUrl,
  normalizeOmniRouteBaseUrl,
  parseCliOptions,
  parseLlmJsonArray,
  probeAndLogOmniRouteDryRun,
  probeOmniRouteEndpoint,
  probeSplitHorizonOmniRouteDryRun,
  readHermesTranscripts,
  readOpenCodeTranscripts,
  resolveOmniRouteApiKey,
  resolveOmniRouteModel,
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
    delete process.env.OMNIROUTE_URL;
    delete process.env.OMNIROUTE_LAN_URL;
    delete process.env.OLLAMA_URL;
    delete process.env.OMNIROUTE_API_KEY;
    delete process.env.OLLAMA_API_KEY;
    delete process.env.CORTEX_LLM_API_KEY;
    delete process.env.OMNIROUTE_MODEL;
    delete process.env.REFLECT_MODEL;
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

  it("normalizes OmniRoute and legacy Ollama v1 base URLs without doubling /v1", () => {
    expect(normalizeOmniRouteBaseUrl(undefined)).toBe("https://omniroute.obsidiannetwork.au/v1");
    expect(normalizeOllamaV1BaseUrl(undefined)).toBe("https://omniroute.obsidiannetwork.au/v1");
    expect(normalizeOmniRouteBaseUrl("https://omniroute.example.com")).toBe("https://omniroute.example.com/v1");
    expect(normalizeOmniRouteBaseUrl("https://omniroute.example.com/")).toBe("https://omniroute.example.com/v1");
    expect(normalizeOmniRouteBaseUrl("https://omniroute.example.com/v1/")).toBe("https://omniroute.example.com/v1");
    expect(normalizeOllamaV1BaseUrl("http://127.0.0.1:11434/v1/")).toBe("http://127.0.0.1:11434/v1");

    process.env.OLLAMA_URL = "http://legacy.example:11434";
    expect(normalizeOmniRouteBaseUrl()).toBe("http://legacy.example:11434/v1");
    process.env.OMNIROUTE_LAN_URL = "http://192.168.7.5:20128";
    expect(normalizeOmniRouteBaseUrl()).toBe("http://192.168.7.5:20128/v1");
    process.env.OMNIROUTE_URL = "https://omni.example/";
    expect(normalizeOmniRouteBaseUrl()).toBe("https://omni.example/v1");
  });

  it("resolves OmniRoute model and bearer API key with expected precedence", () => {
    expect(resolveOmniRouteModel()).toBe("ag/gemini-3.8-flash-high");
    process.env.OMNIROUTE_MODEL = "omni-model";
    expect(resolveOmniRouteModel()).toBe("omni-model");
    process.env.REFLECT_MODEL = "reflect-model";
    expect(resolveOmniRouteModel()).toBe("reflect-model");

    expect(resolveOmniRouteApiKey()).toBe("");
    process.env.OLLAMA_API_KEY = "legacy-key";
    expect(resolveOmniRouteApiKey()).toBe("legacy-key");
    process.env.OMNIROUTE_API_KEY = "omni-key";
    expect(resolveOmniRouteApiKey()).toBe("omni-key");
    process.env.CORTEX_LLM_API_KEY = "cortex-key";
    expect(resolveOmniRouteApiKey()).toBe("cortex-key");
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

  it("sends OmniRoute Bearer auth header and default model without logging secrets", async () => {
    process.env.OMNIROUTE_API_KEY = "test-key";
    const logs: string[] = [];
    const fetchMock = jest.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '[{"content":"Captured via OmniRoute","type":"learning"}]' } }],
        }),
        { status: 200 }
      )
    );

    const items = await extractMemories("transcript body", "claude:omni.jsonl", {
      fetchFn: fetchMock,
      logFn: (msg) => logs.push(msg),
    });

    expect(items).toEqual([{ content: "Captured via OmniRoute", type: "learning" }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://omniroute.obsidiannetwork.au/v1/chat/completions");
    expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer test-key");
    expect(JSON.parse(String(init?.body)).model).toBe("ag/gemini-3.8-flash-high");
    expect(logs.join("\n")).not.toContain("test-key");
  });

  it("degrades cleanly in --dry-run on missing key, network failure, or HTTP error without leaking secrets or transcript", async () => {
    const secretTranscript = "SENSITIVE_TRANSCRIPT_DO_NOT_LOG";

    // 1. Missing API key in dry-run skips fetch cleanly.
    const noKeyLogs: string[] = [];
    const noKeyFetch = jest.fn<typeof fetch>();
    await expect(
      extractMemories(secretTranscript, "claude:dry-nokey", {
        dryRun: true,
        fetchFn: noKeyFetch,
        logFn: (msg) => noKeyLogs.push(msg),
      })
    ).resolves.toEqual([]);
    expect(noKeyFetch).not.toHaveBeenCalled();
    expect(noKeyLogs).toEqual(["[dry-run] skipped LLM extraction: no API key configured"]);

    // 2. Network error in dry-run logs concise skip message and returns [].
    const netLogs: string[] = [];
    const failingFetch = jest.fn<typeof fetch>().mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(
      extractMemories(secretTranscript, "claude:dry-net", {
        apiKey: "test-key",
        dryRun: true,
        fetchFn: failingFetch,
        logFn: (msg) => netLogs.push(msg),
      })
    ).resolves.toEqual([]);
    expect(netLogs).toEqual(["[dry-run] skipped LLM extraction: fetch failed"]);
    expect(netLogs.join("\n")).not.toContain("test-key");
    expect(netLogs.join("\n")).not.toContain(secretTranscript);

    // 3. Non-200 response in dry-run logs HTTP status and returns [].
    const httpLogs: string[] = [];
    const http502Fetch = jest.fn<typeof fetch>().mockResolvedValueOnce(new Response("bad gateway", { status: 502 }));
    await expect(
      extractSkills(secretTranscript, "claude:dry-http", {
        apiKey: "test-key",
        dryRun: true,
        fetchFn: http502Fetch,
        logFn: (msg) => httpLogs.push(msg),
      })
    ).resolves.toEqual([]);
    expect(httpLogs).toEqual(["[dry-run] skipped LLM extraction: OmniRoute HTTP 502"]);
  });

  it("throws in live mode (dryRun=false) on network failure or non-200 HTTP status", async () => {
    const netFailFetch = jest.fn<typeof fetch>().mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(
      extractMemories("transcript", "claude:live-net", {
        apiKey: "test-key",
        fetchFn: netFailFetch,
      })
    ).rejects.toThrow("fetch failed");

    const httpFailFetch = jest.fn<typeof fetch>().mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    await expect(
      extractSkills("transcript", "claude:live-http", {
        apiKey: "test-key",
        fetchFn: httpFailFetch,
      })
    ).rejects.toThrow("OmniRoute HTTP 401");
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
      omnirouteUrl: "https://omniroute.obsidiannetwork.au/v1",
      apiKey: "test-key",
      fetchFn: fetchMock,
    });
    expect(extracted).toHaveLength(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://omniroute.obsidiannetwork.au/v1/chat/completions");
    expect((fetchMock.mock.calls[0][1]?.headers as Record<string, string>)?.Authorization).toBe("Bearer test-key");

    const stored = await storeSkills(extracted, "claude:test", {
      cortexUrl: "http://127.0.0.1:3100",
      agentId: "arlo",
      fetchFn: fetchMock,
    });
    expect(stored).toBe(1);
    expect(String(fetchMock.mock.calls[1][0])).toBe("http://127.0.0.1:3100/api/v1/procedural");
  });

  it("probes OmniRoute /v1/models across HTTP 200, 401/403, other HTTP, and network errors without leaking API keys", async () => {
    const secretKey = "omni-secret-token-xyz";

    // 1. HTTP 200 with data array and optional Bearer auth
    const logs200: string[] = [];
    const fetch200 = jest.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: "ag/gemini-3.8-flash-high" }, { id: "gpt-4o" }] }), {
        status: 200,
      })
    );
    const res200 = await probeAndLogOmniRouteDryRun(
      "https://omniroute.obsidiannetwork.au",
      secretKey,
      (msg) => logs200.push(msg),
      fetch200
    );
    expect(res200).toEqual({
      url: "https://omniroute.obsidiannetwork.au/v1/models",
      reachable: true,
      status: 200,
      modelCount: 2,
      note: "ok",
    });
    const [url200, init200] = fetch200.mock.calls[0];
    expect(url200).toBe("https://omniroute.obsidiannetwork.au/v1/models");
    expect(init200?.method).toBe("GET");
    expect((init200?.headers as Record<string, string>)?.Accept).toBe("application/json");
    expect((init200?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${secretKey}`);
    expect(logs200).toEqual([
      "[dry-run] omniroute probe https://omniroute.obsidiannetwork.au/v1/models -> reachable=true status=200 models=2 (ok)",
    ]);
    expect(JSON.stringify(res200)).not.toContain(secretKey);
    expect(logs200.join("\n")).not.toContain(secretKey);

    // 2. HTTP 401 without API key
    const logs401: string[] = [];
    const fetch401 = jest.fn<typeof fetch>().mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    const res401 = await probeAndLogOmniRouteDryRun(
      "http://192.168.7.5:20128/v1/",
      undefined,
      (msg) => logs401.push(msg),
      fetch401
    );
    expect(res401).toEqual({
      url: "http://192.168.7.5:20128/v1/models",
      reachable: true,
      status: 401,
      note: "auth_required",
    });
    const [, init401] = fetch401.mock.calls[0];
    expect((init401?.headers as Record<string, string>)?.Authorization).toBeUndefined();
    expect(logs401).toEqual([
      "[dry-run] omniroute probe http://192.168.7.5:20128/v1/models -> reachable=true status=401 models=- (auth_required)",
    ]);

    // 3. Other HTTP status (502)
    const fetch502 = jest.fn<typeof fetch>().mockResolvedValueOnce(new Response("bad gateway", { status: 502 }));
    const res502 = await probeOmniRouteEndpoint("http://127.0.0.1:20128/v1", "", fetch502);
    expect(res502).toEqual({
      url: "http://127.0.0.1:20128/v1/models",
      reachable: true,
      status: 502,
      note: "http_502",
    });

    // 4. Network failure redacts API key if present in error text
    const logsNet: string[] = [];
    const fetchNetFail = jest
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError(`connect ECONNREFUSED using ${secretKey}`));
    const resNet = await probeAndLogOmniRouteDryRun(
      "http://127.0.0.1:20128/v1",
      secretKey,
      (msg) => logsNet.push(msg),
      fetchNetFail
    );
    expect(resNet).toEqual({
      url: "http://127.0.0.1:20128/v1/models",
      reachable: false,
      status: null,
      note: "connect ECONNREFUSED using [REDACTED]",
    });
    expect(JSON.stringify(resNet)).not.toContain(secretKey);
    expect(logsNet.join("\n")).not.toContain(secretKey);
    expect(logsNet).toEqual([
      "[dry-run] omniroute probe http://127.0.0.1:20128/v1/models -> reachable=false status=null models=- (connect ECONNREFUSED using [REDACTED])",
    ]);

    // 5. HTTP 200 Cloudflare Access HTML login page reports cloudflare_access_gate (not ok)
    const cfHtmlLogs: string[] = [];
    const fetchCfHtml = jest.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        '<!DOCTYPE html><html><head><title>Sign in - Cloudflare Access</title></head><body><form action="https://example.cloudflareaccess.com/cdn-cgi/access/login"></form></body></html>',
        { status: 200, headers: { "content-type": "text/html;charset=UTF-8" } }
      )
    );
    const resCf = await probeAndLogOmniRouteDryRun(
      "https://omniroute.obsidiannetwork.au/v1",
      secretKey,
      (msg) => cfHtmlLogs.push(msg),
      fetchCfHtml
    );
    expect(resCf).toEqual({
      url: "https://omniroute.obsidiannetwork.au/v1/models",
      reachable: true,
      status: 200,
      note: "cloudflare_access_gate",
    });
    expect(cfHtmlLogs).toEqual([
      "[dry-run] omniroute probe https://omniroute.obsidiannetwork.au/v1/models -> reachable=true status=200 models=- (cloudflare_access_gate)",
    ]);

    // 6. HTTP 403 also maps to auth_required
    const fetch403 = jest.fn<typeof fetch>().mockResolvedValueOnce(new Response("forbidden", { status: 403 }));
    expect(await probeOmniRouteEndpoint("http://192.168.7.5:20128/v1", secretKey, fetch403)).toEqual({
      url: "http://192.168.7.5:20128/v1/models",
      reachable: true,
      status: 403,
      note: "auth_required",
    });
  });

  it("probes split-horizon LAN fallback when public OmniRoute returns Cloudflare Access gate", async () => {
    const logs: string[] = [];
    const fetchMock = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("<!DOCTYPE html><title>Sign in ・ Cloudflare Access</title>", {
          status: 200,
          headers: { "content-type": "text/html" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: "ag/gemini-3.8-flash-high" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      );

    const probes = await probeSplitHorizonOmniRouteDryRun({
      primaryUrl: "https://omniroute.obsidiannetwork.au/v1",
      apiKey: "secret-split-key",
      logFn: (msg) => logs.push(msg),
      fetchFn: fetchMock,
    });

    expect(probes).toEqual([
      {
        url: "https://omniroute.obsidiannetwork.au/v1/models",
        reachable: true,
        status: 200,
        note: "cloudflare_access_gate",
      },
      {
        url: `${DEFAULT_OMNIROUTE_LAN_URL}/models`,
        reachable: true,
        status: 200,
        modelCount: 1,
        note: "ok",
      },
    ]);
    expect(logs.join("\n")).not.toContain("secret-split-key");
  });
});
