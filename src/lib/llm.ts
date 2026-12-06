import "dotenv/config";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";

// ─── Configuration ──────────────────────────────────────

export type LLMProvider =
  | "anthropic"
  | "openai"
  | "openrouter"
  | "ollama"
  | "ollama_cloud"
  | "zhipu"
  | "omniroute";

export interface LLMConfig {
  provider: LLMProvider;
  model: string;
  apiKey: string;
}

export function getConfig(): LLMConfig {
  const provider = (process.env.CORTEX_LLM_PROVIDER || "anthropic") as LLMProvider;
  const model = process.env.CORTEX_LLM_MODEL || getDefaultModel(provider);
  const apiKey = resolveApiKey(provider);
  return { provider, model, apiKey };
}

export const DEFAULT_OMNIROUTE_URL = "https://omniroute.obsidiannetwork.au/v1";
export const DEFAULT_OMNIROUTE_LAN_URL = "http://192.168.7.5:20128/v1";
export const DEFAULT_OMNIROUTE_MODEL = "ag/gemini-3.8-flash-high";

export interface OmniRouteCandidate {
  horizon: "explicit" | "lan" | "public" | "legacy";
  baseUrl: string;
}

export interface OmniRouteProbeResult {
  url: string;
  reachable: boolean;
  status: number | null;
  modelCount?: number;
  note: string;
}

/** Normalize an OpenAI-compatible base URL with a single trailing `/v1`. */
export function normalizeOpenAICompatBaseUrl(
  rawUrl: string,
  fallbackUrl = DEFAULT_OMNIROUTE_URL
): string {
  const trimmed = (rawUrl || fallbackUrl).replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

/** Resolve the primary OmniRoute `/v1` base URL (`OMNIROUTE_URL` > `OMNIROUTE_LAN_URL` > public default). */
export function resolveOmniRouteBaseUrl(explicitUrl?: string): string {
  const raw =
    explicitUrl?.trim() ||
    process.env.OMNIROUTE_URL?.trim() ||
    process.env.OMNIROUTE_LAN_URL?.trim() ||
    DEFAULT_OMNIROUTE_URL;
  return normalizeOpenAICompatBaseUrl(raw, DEFAULT_OMNIROUTE_URL);
}

/** Resolve ordered split-horizon OmniRoute candidate endpoints without duplicates. */
export function resolveOmniRouteCandidates(
  options: {
    explicitUrl?: string;
    includeLegacyOllama?: boolean;
    includeDefaultLanFallback?: boolean;
  } = {}
): OmniRouteCandidate[] {
  const out: OmniRouteCandidate[] = [];
  const seen = new Set<string>();
  const push = (horizon: OmniRouteCandidate["horizon"], raw?: string) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const baseUrl = normalizeOpenAICompatBaseUrl(trimmed, DEFAULT_OMNIROUTE_URL);
    if (seen.has(baseUrl)) return;
    seen.add(baseUrl);
    out.push({ horizon, baseUrl });
  };

  if (options.explicitUrl?.trim()) {
    push("explicit", options.explicitUrl);
  } else {
    push("explicit", process.env.OMNIROUTE_URL);
    push("lan", process.env.OMNIROUTE_LAN_URL);
    if (options.includeLegacyOllama) {
      push("legacy", process.env.OLLAMA_URL);
    }
    push("public", DEFAULT_OMNIROUTE_URL);
  }

  if (options.includeDefaultLanFallback) {
    push("lan", DEFAULT_OMNIROUTE_LAN_URL);
  }
  return out;
}

/** Format a single-line error message while redacting any configured API key. */
export function redactSecretText(err: unknown, secret = ""): string {
  const raw = err instanceof Error ? err.message || err.name : String(err);
  const redacted = secret ? raw.split(secret).join("[REDACTED]") : raw;
  return redacted.split(/\r?\n/)[0].slice(0, 200) || "unknown error";
}

/** Detect HTTP 200 Cloudflare Access HTML login gates returned instead of `/v1/models` JSON. */
export function isCloudflareAccessHtml(contentType: string, bodyText: string): boolean {
  const lowerCt = contentType.toLowerCase();
  const hasHtmlCt = lowerCt.includes("text/html") || lowerCt.includes("application/xhtml");
  const hasHtmlMarkup = /<(?:!doctype\s+html|html|head|title)\b/i.test(bodyText);
  if (/cloudflareaccess|cloudflare\s*access|cf[-_]?access/i.test(bodyText)) {
    return true;
  }
  if (hasHtmlCt && (hasHtmlMarkup || /sign\s*in|login/i.test(bodyText))) {
    return true;
  }
  if (hasHtmlMarkup && /<title[^>]*>[^<]*(?:sign\s*in|login|cloudflare)/i.test(bodyText)) {
    return true;
  }
  return false;
}

/** Probe an OmniRoute `/v1/models` endpoint read-only without exposing API keys. */
export async function probeOmniRouteEndpoint(
  baseUrl: string,
  apiKey?: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 3000
): Promise<OmniRouteProbeResult> {
  const url = `${normalizeOpenAICompatBaseUrl(baseUrl, DEFAULT_OMNIROUTE_URL)}/models`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  try {
    const init: RequestInit = { method: "GET", headers };
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" && timeoutMs > 0) {
      init.signal = AbortSignal.timeout(timeoutMs);
    }
    const resp = await fetchFn(url, init);
    if (resp.status === 401 || resp.status === 403) {
      return { url, reachable: true, status: resp.status, note: "auth_required" };
    }
    if (resp.ok) {
      const contentType = resp.headers?.get?.("content-type") || "";
      const bodyText = await resp.text();
      if (isCloudflareAccessHtml(contentType, bodyText)) {
        return { url, reachable: true, status: resp.status, note: "cloudflare_access_gate" };
      }
      let modelCount: number | undefined;
      try {
        const parsed = JSON.parse(bodyText) as { data?: unknown };
        if (Array.isArray(parsed?.data)) {
          modelCount = parsed.data.length;
        }
      } catch {
        // Non-HTML, non-JSON 2xx response still confirms endpoint reachability.
      }
      return modelCount !== undefined
        ? { url, reachable: true, status: resp.status, modelCount, note: "ok" }
        : { url, reachable: true, status: resp.status, note: "ok" };
    }
    return { url, reachable: true, status: resp.status, note: `http_${resp.status}` };
  } catch (err) {
    return {
      url,
      reachable: false,
      status: null,
      note: redactSecretText(err, apiKey ?? ""),
    };
  }
}

export function formatOmniRouteProbeLine(probe: OmniRouteProbeResult): string {
  const statusText = probe.status === null ? "null" : String(probe.status);
  const modelsText = probe.modelCount !== undefined ? String(probe.modelCount) : "-";
  return `[dry-run] omniroute probe ${probe.url} -> reachable=${probe.reachable} status=${statusText} models=${modelsText} (${probe.note})`;
}

/** Return the default model name for a configured LLM provider. */
export function getDefaultModel(provider: LLMProvider): string {
  switch (provider) {
    case "anthropic": return "claude-sonnet-4-6-20250514";
    case "openai": return "gpt-4o";
    case "openrouter": return "anthropic/claude-sonnet-4-6-20250514";
    case "ollama": return "glm5.2";
    case "ollama_cloud": return "glm5.2";
    case "zhipu": return "glm-5.2";
    case "omniroute":
      return process.env.CORTEX_LLM_MODEL || process.env.OMNIROUTE_MODEL || DEFAULT_OMNIROUTE_MODEL;
    default:
      throw new Error(`Unsupported CORTEX_LLM_PROVIDER: ${String(provider)}`);
  }
}

/** Resolve the API key for a configured LLM provider from environment variables. */
export function resolveApiKey(provider: LLMProvider): string {
  switch (provider) {
    case "anthropic": {
      const key = process.env.CORTEX_LLM_API_KEY || process.env.ANTHROPIC_API_KEY;
      if (!key) throw new Error("ANTHROPIC_API_KEY (or CORTEX_LLM_API_KEY) not set for provider=anthropic");
      return key;
    }
    case "openai": {
      const key = process.env.CORTEX_LLM_API_KEY || process.env.OPENAI_API_KEY;
      if (!key) throw new Error("OPENAI_API_KEY (or CORTEX_LLM_API_KEY) not set for provider=openai");
      return key;
    }
    case "openrouter": {
      const key = process.env.CORTEX_LLM_API_KEY || process.env.OPENROUTER_API_KEY;
      if (!key) throw new Error("OPENROUTER_API_KEY (or CORTEX_LLM_API_KEY) not set for provider=openrouter");
      return key;
    }
    case "ollama": {
      // Legacy local Ollama fallback; OmniRoute ("omniroute") is the recommended unified provider.
      // Local Ollama's OpenAI-compatible endpoint does not require auth,
      // but the OpenAI SDK requires a non-empty string.
      return process.env.CORTEX_LLM_API_KEY || process.env.OLLAMA_API_KEY || "ollama";
    }
    case "ollama_cloud": {
      const key = process.env.CORTEX_LLM_API_KEY || process.env.OLLAMA_API_KEY;
      if (!key) throw new Error("OLLAMA_API_KEY (or CORTEX_LLM_API_KEY) is required for provider=ollama_cloud");
      return key;
    }
    case "zhipu": {
      const key = process.env.CORTEX_LLM_API_KEY || process.env.ZHIPU_API_KEY;
      if (!key) throw new Error("ZHIPU_API_KEY (or CORTEX_LLM_API_KEY) not set for provider=zhipu");
      return key;
    }
    case "omniroute": {
      const key = process.env.CORTEX_LLM_API_KEY || process.env.OMNIROUTE_API_KEY;
      if (!key) throw new Error("OMNIROUTE_API_KEY (or CORTEX_LLM_API_KEY) not set for provider=omniroute");
      return key;
    }
    default:
      throw new Error(`Unsupported CORTEX_LLM_PROVIDER: ${String(provider)}`);
  }
}

// ─── Shared interface ───────────────────────────────────

export interface LLMMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface LLMResponse {
  content: string;
  model: string;
  usage?: { inputTokens: number; outputTokens: number };
}

// ─── Provider clients (lazy, keyed by baseURL) ──────────

let _anthropicClient: Anthropic | null = null;
const _openaiClients = new Map<string, OpenAI>();

function getAnthropicClient(apiKey: string): Anthropic {
  if (!_anthropicClient) {
    _anthropicClient = new Anthropic({ apiKey });
  }
  return _anthropicClient;
}

function getOpenAIClient(apiKey: string, baseURL: string): OpenAI {
  const key = `${baseURL}::${apiKey}`;
  if (!_openaiClients.has(key)) {
    _openaiClients.set(key, new OpenAI({ apiKey, baseURL }));
  }
  return _openaiClients.get(key)!;
}

/** Resolve the OpenAI-compatible base URL for the given provider. */
export function resolveProviderBaseURL(provider: Exclude<LLMProvider, "anthropic">): string {
  switch (provider) {
    case "openai":
      return process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
    case "openrouter":
      return "https://openrouter.ai/api/v1";
    case "ollama":
      return normalizeOpenAICompatBaseUrl(process.env.OLLAMA_URL || "http://localhost:11434", "http://localhost:11434");
    case "ollama_cloud":
      return process.env.OLLAMA_CLOUD_URL || "https://ollama.com/v1";
    case "zhipu":
      return "https://open.bigmodel.cn/api/paas/v4/";
    case "omniroute":
      return resolveOmniRouteBaseUrl();
  }
}

// ─── Main completion function ───────────────────────────

export async function llmComplete(
  messages: LLMMessage[],
  options: {
    maxTokens?: number;
    temperature?: number;
    system?: string;
  } = {}
): Promise<LLMResponse> {
  const config = getConfig();
  const maxTokens = options.maxTokens ?? 4096;
  const temperature = options.temperature ?? 0.7;

  if (config.provider === "anthropic") {
    return callAnthropic(config, messages, maxTokens, temperature, options.system);
  }
  return callOpenAICompatible(
    config,
    resolveProviderBaseURL(config.provider),
    messages,
    maxTokens,
    temperature,
    options.system
  );
}

// ─── Anthropic ──────────────────────────────────────────

async function callAnthropic(
  config: LLMConfig,
  messages: LLMMessage[],
  maxTokens: number,
  temperature: number,
  system?: string
): Promise<LLMResponse> {
  const client = getAnthropicClient(config.apiKey);

  const anthropicMessages = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));

  const systemText = system || messages.find((m) => m.role === "system")?.content;

  const response = await client.messages.create({
    model: config.model,
    max_tokens: maxTokens,
    temperature,
    ...(systemText ? { system: systemText } : {}),
    messages: anthropicMessages,
  });

  const textBlock = response.content.find((b) => b.type === "text");

  return {
    content: textBlock?.text || "",
    model: response.model,
    usage: {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    },
  };
}

// ─── OpenAI-compatible helper ─────────────────────────────

export function buildOpenAIMessages(
  messages: LLMMessage[],
  system?: string
): Array<{ role: "system" | "user" | "assistant"; content: string }> {
  const openaiMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];

  if (system) {
    openaiMessages.push({ role: "system", content: system });
  }

  for (const msg of messages) {
    openaiMessages.push({ role: msg.role, content: msg.content });
  }

  return openaiMessages;
}

async function callOpenAICompatible(
  config: LLMConfig,
  baseURL: string,
  messages: LLMMessage[],
  maxTokens: number,
  temperature: number,
  system?: string
): Promise<LLMResponse> {
  const client = getOpenAIClient(config.apiKey, baseURL);
  const openaiMessages = buildOpenAIMessages(messages, system);

  const response = await client.chat.completions.create({
    model: config.model,
    max_tokens: maxTokens,
    temperature,
    messages: openaiMessages,
  });

  const message = response.choices[0]?.message as { content?: string | null; reasoning?: string | null } | undefined;
  const content = message?.content || message?.reasoning || "";

  return {
    content,
    model: response.model,
    usage: response.usage
      ? {
          inputTokens: response.usage.prompt_tokens,
          outputTokens: response.usage.completion_tokens || 0,
        }
      : undefined,
  };
}

// ─── Reset helpers (testing) ────────────────────────────

export function resetLLMClients(): void {
  _anthropicClient = null;
  _openaiClients.clear();
}
