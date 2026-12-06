import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { once } from "node:events";
import { createServer as createHttpServer, type Server } from "node:http";
import express from "express";

// Mock OpenAI SDK and DB before importing modules under test.
const mockCreateCompletion = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const constructedOpenAIOptions: Array<{ apiKey?: string; baseURL?: string }> = [];

class MockOpenAI {
  chat = {
    completions: {
      create: mockCreateCompletion,
    },
  };
  constructor(opts: { apiKey?: string; baseURL?: string }) {
    constructedOpenAIOptions.push(opts);
  }
}

jest.unstable_mockModule("openai", () => ({
  default: MockOpenAI,
}));

const mockDbExecute = jest.fn<(...args: unknown[]) => Promise<{ rows: unknown[] }>>();
jest.unstable_mockModule("../db/index.js", () => ({
  db: { execute: mockDbExecute },
  schema: {},
  initDatabase: jest.fn(async () => undefined),
}));

const {
  buildOpenAIMessages,
  DEFAULT_OMNIROUTE_LAN_URL,
  DEFAULT_OMNIROUTE_URL,
  getConfig,
  getDefaultModel,
  llmComplete,
  resetLLMClients,
  resolveApiKey,
  resolveOmniRouteCandidates,
  resolveProviderBaseURL,
} = await import("../lib/llm.js");
const { healthRouter } = await import("../api/health.js");

describe("llm provider config & completion", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    mockCreateCompletion.mockReset();
    constructedOpenAIOptions.length = 0;
  });

  afterEach(() => {
    resetLLMClients();
    process.env = { ...originalEnv };
  });

  it("defaults to anthropic when no provider is set", () => {
    delete process.env.CORTEX_LLM_PROVIDER;
    delete process.env.CORTEX_LLM_MODEL;
    delete process.env.CORTEX_LLM_API_KEY;
    process.env.ANTHROPIC_API_KEY = "test-ant-key";
    const config = getConfig();
    expect(config.provider).toBe("anthropic");
    expect(config.model).toBe("claude-sonnet-4-6-20250514");
    expect(config.apiKey).toBe("test-ant-key");
  });

  it("selects local ollama defaults", () => {
    process.env.CORTEX_LLM_PROVIDER = "ollama";
    delete process.env.CORTEX_LLM_MODEL;
    delete process.env.CORTEX_LLM_API_KEY;
    delete process.env.OLLAMA_API_KEY;
    const config = getConfig();
    expect(config.provider).toBe("ollama");
    expect(config.model).toBe("glm5.2");
    expect(config.apiKey).toBe("ollama");
  });

  it("selects ollama cloud defaults and requires an API key", () => {
    process.env.CORTEX_LLM_PROVIDER = "ollama_cloud";
    delete process.env.CORTEX_LLM_MODEL;
    delete process.env.CORTEX_LLM_API_KEY;
    delete process.env.OLLAMA_API_KEY;
    expect(() => getConfig()).toThrow("OLLAMA_API_KEY");

    process.env.OLLAMA_API_KEY = "oc_test_key";
    const config = getConfig();
    expect(config.provider).toBe("ollama_cloud");
    expect(config.model).toBe("glm5.2");
    expect(config.apiKey).toBe("oc_test_key");
  });

  it("selects zhipu / GLM Cloud defaults and requires ZHIPU_API_KEY", () => {
    process.env.CORTEX_LLM_PROVIDER = "zhipu";
    delete process.env.CORTEX_LLM_MODEL;
    delete process.env.CORTEX_LLM_API_KEY;
    delete process.env.ZHIPU_API_KEY;
    expect(() => getConfig()).toThrow("ZHIPU_API_KEY");

    process.env.ZHIPU_API_KEY = "zhipu-test";
    const config = getConfig();
    expect(config.provider).toBe("zhipu");
    expect(config.model).toBe("glm-5.2");
    expect(config.apiKey).toBe("zhipu-test");
  });

  it("prefers CORTEX_LLM_MODEL and CORTEX_LLM_API_KEY over defaults", () => {
    process.env.CORTEX_LLM_PROVIDER = "ollama_cloud";
    process.env.CORTEX_LLM_MODEL = "custom-model";
    process.env.CORTEX_LLM_API_KEY = "override-key";
    process.env.OLLAMA_API_KEY = "oc_test_key";
    const config = getConfig();
    expect(config.model).toBe("custom-model");
    expect(config.apiKey).toBe("override-key");
  });

  it("selects omniroute defaults and requires OMNIROUTE_API_KEY or CORTEX_LLM_API_KEY", () => {
    process.env.CORTEX_LLM_PROVIDER = "omniroute";
    delete process.env.CORTEX_LLM_MODEL;
    delete process.env.OMNIROUTE_MODEL;
    delete process.env.CORTEX_LLM_API_KEY;
    delete process.env.OMNIROUTE_API_KEY;

    expect(() => resolveApiKey("omniroute")).toThrow("OMNIROUTE_API_KEY");
    expect(() => getConfig()).toThrow("OMNIROUTE_API_KEY");
    expect(getDefaultModel("omniroute")).toBe("ag/gemini-3.8-flash-high");

    process.env.OMNIROUTE_API_KEY = "test-omni-key";
    const config = getConfig();
    expect(config.provider).toBe("omniroute");
    expect(config.model).toBe("ag/gemini-3.8-flash-high");
    expect(config.apiKey).toBe("test-omni-key");

    process.env.OMNIROUTE_MODEL = "custom/omni-model";
    expect(getDefaultModel("omniroute")).toBe("custom/omni-model");
    expect(getConfig().model).toBe("custom/omni-model");

    process.env.CORTEX_LLM_MODEL = "override-model";
    process.env.CORTEX_LLM_API_KEY = "override-key";
    expect(getConfig()).toEqual({
      provider: "omniroute",
      model: "override-model",
      apiKey: "override-key",
    });
  });

  it("rejects unsupported providers", () => {
    process.env.CORTEX_LLM_PROVIDER = "unknown_provider";
    expect(() => getConfig()).toThrow("Unsupported CORTEX_LLM_PROVIDER");
  });

  it("resolves OpenAI-compatible base URLs accurately", () => {
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OLLAMA_URL;
    delete process.env.OLLAMA_CLOUD_URL;
    delete process.env.OMNIROUTE_URL;
    delete process.env.OMNIROUTE_LAN_URL;

    expect(resolveProviderBaseURL("openai")).toBe("https://api.openai.com/v1");
    expect(resolveProviderBaseURL("openrouter")).toBe("https://openrouter.ai/api/v1");
    expect(resolveProviderBaseURL("ollama")).toBe("http://localhost:11434/v1");
    expect(resolveProviderBaseURL("ollama_cloud")).toBe("https://ollama.com/v1");
    expect(resolveProviderBaseURL("zhipu")).toBe("https://open.bigmodel.cn/api/paas/v4/");
    expect(resolveProviderBaseURL("omniroute")).toBe("https://omniroute.obsidiannetwork.au/v1");

    // Split-horizon LAN URL applies when OMNIROUTE_URL is unset; explicit OMNIROUTE_URL still wins.
    process.env.OMNIROUTE_LAN_URL = "http://192.168.7.5:20128";
    expect(resolveProviderBaseURL("omniroute")).toBe("http://192.168.7.5:20128/v1");
    expect(resolveOmniRouteCandidates()).toEqual([
      { horizon: "lan", baseUrl: "http://192.168.7.5:20128/v1" },
      { horizon: "public", baseUrl: DEFAULT_OMNIROUTE_URL },
    ]);

    process.env.OPENAI_BASE_URL = "http://127.0.0.1:9999/v1";
    process.env.OLLAMA_URL = "http://127.0.0.1:11434/v1";
    process.env.OLLAMA_CLOUD_URL = "https://custom.ollama.example/v1";
    process.env.OMNIROUTE_URL = "https://custom.omniroute.example/";
    expect(resolveProviderBaseURL("openai")).toBe("http://127.0.0.1:9999/v1");
    expect(resolveProviderBaseURL("ollama")).toBe("http://127.0.0.1:11434/v1");
    expect(resolveProviderBaseURL("ollama_cloud")).toBe("https://custom.ollama.example/v1");
    expect(resolveProviderBaseURL("omniroute")).toBe("https://custom.omniroute.example/v1");
    expect(resolveOmniRouteCandidates({ includeDefaultLanFallback: true })).toEqual([
      { horizon: "explicit", baseUrl: "https://custom.omniroute.example/v1" },
      { horizon: "lan", baseUrl: DEFAULT_OMNIROUTE_LAN_URL },
      { horizon: "public", baseUrl: DEFAULT_OMNIROUTE_URL },
    ]);

    process.env.OMNIROUTE_URL = "https://custom.omniroute.example/v1/";
    expect(resolveProviderBaseURL("omniroute")).toBe("https://custom.omniroute.example/v1");
  });

  it("completes via omniroute using normalized OMNIROUTE_URL and synthetic key", async () => {
    process.env.CORTEX_LLM_PROVIDER = "omniroute";
    process.env.OMNIROUTE_API_KEY = "test-key";
    delete process.env.OMNIROUTE_URL;
    delete process.env.CORTEX_LLM_MODEL;
    delete process.env.OMNIROUTE_MODEL;

    mockCreateCompletion.mockResolvedValueOnce({
      model: "ag/gemini-3.8-flash-high",
      choices: [{ message: { content: "omniroute reply" } }],
      usage: { prompt_tokens: 10, completion_tokens: 4 },
    });

    const res = await llmComplete([{ role: "user", content: "ping" }]);
    expect(constructedOpenAIOptions).toEqual([
      { apiKey: "test-key", baseURL: "https://omniroute.obsidiannetwork.au/v1" },
    ]);
    expect(mockCreateCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ model: "ag/gemini-3.8-flash-high" })
    );
    expect(res).toEqual({
      content: "omniroute reply",
      model: "ag/gemini-3.8-flash-high",
      usage: { inputTokens: 10, outputTokens: 4 },
    });
  });

  it("prepends system prompt in buildOpenAIMessages", () => {
    expect(buildOpenAIMessages([{ role: "user", content: "hi" }], "sys")).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
    ]);
    expect(buildOpenAIMessages([{ role: "user", content: "hi" }])).toEqual([
      { role: "user", content: "hi" },
    ]);
  });

  it("uses ollama.com/v1 and falls back to reasoning when content is empty", async () => {
    process.env.CORTEX_LLM_PROVIDER = "ollama_cloud";
    process.env.OLLAMA_API_KEY = "oc_test_key";
    delete process.env.OLLAMA_CLOUD_URL;

    mockCreateCompletion.mockResolvedValueOnce({
      model: "glm5.2",
      choices: [{ message: { content: "", reasoning: "thought-derived answer" } }],
      usage: { prompt_tokens: 12, completion_tokens: 7 },
    });

    const res = await llmComplete([{ role: "user", content: "explain" }], { system: "be concise" });
    expect(constructedOpenAIOptions).toEqual([
      { apiKey: "oc_test_key", baseURL: "https://ollama.com/v1" },
    ]);
    expect(res).toEqual({
      content: "thought-derived answer",
      model: "glm5.2",
      usage: { inputTokens: 12, outputTokens: 7 },
    });
  });

  it("caches clients per baseURL+apiKey and clears them on resetLLMClients", async () => {
    process.env.CORTEX_LLM_PROVIDER = "zhipu";
    process.env.ZHIPU_API_KEY = "zhipu-key-1";
    mockCreateCompletion.mockResolvedValue({
      model: "glm-5.2",
      choices: [{ message: { content: "ok" } }],
    });

    await llmComplete([{ role: "user", content: "a" }]);
    await llmComplete([{ role: "user", content: "b" }]);
    expect(constructedOpenAIOptions).toHaveLength(1);

    process.env.CORTEX_LLM_PROVIDER = "ollama";
    delete process.env.CORTEX_LLM_API_KEY;
    await llmComplete([{ role: "user", content: "c" }]);
    expect(constructedOpenAIOptions).toHaveLength(2);
    expect(constructedOpenAIOptions[1]).toEqual({
      apiKey: "ollama",
      baseURL: "http://localhost:11434/v1",
    });

    resetLLMClients();
    await llmComplete([{ role: "user", content: "d" }]);
    expect(constructedOpenAIOptions).toHaveLength(3);
  });
});

describe("GET /api/v1/agents", () => {
  let listener: Server | undefined;
  let base = "";

  beforeEach(async () => {
    mockDbExecute.mockReset();
    const app = express();
    app.use("/api/v1", healthRouter);
    listener = createHttpServer(app);
    const listening = once(listener, "listening", { signal: AbortSignal.timeout(5000) });
    listener.listen(0, "127.0.0.1");
    await listening;
    const addr = listener.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    if (listener) {
      listener.closeAllConnections();
      const closed = once(listener, "close");
      listener.close();
      await closed;
      listener = undefined;
    }
  });

  it("returns ordered agent rows", async () => {
    const rows = [
      { id: 1, externalId: "arlo", name: "Arlo" },
      { id: 2, externalId: "codex", name: "Codex" },
    ];
    mockDbExecute.mockResolvedValueOnce({ rows });

    const res = await fetch(`${base}/api/v1/agents`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(rows);
  });

  it("returns 500 when the DB query fails", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockDbExecute.mockRejectedValueOnce(new Error("db down"));

    const res = await fetch(`${base}/api/v1/agents`);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to list agents" });
    errSpy.mockRestore();
  });
});
