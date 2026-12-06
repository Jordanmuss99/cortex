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
      return process.env.CORTEX_LLM_MODEL || process.env.OMNIROUTE_MODEL || "ag/gemini-3.8-flash-high";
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
    case "ollama": {
      const rawUrl = (process.env.OLLAMA_URL || "http://localhost:11434").replace(/\/+$/, "");
      return rawUrl.endsWith("/v1") ? rawUrl : `${rawUrl}/v1`;
    }
    case "ollama_cloud":
      return process.env.OLLAMA_CLOUD_URL || "https://ollama.com/v1";
    case "zhipu":
      return "https://open.bigmodel.cn/api/paas/v4/";
    case "omniroute": {
      const rawUrl = (process.env.OMNIROUTE_URL || "https://omniroute.obsidiannetwork.au/v1").replace(/\/+$/, "");
      return rawUrl.endsWith("/v1") ? rawUrl : `${rawUrl}/v1`;
    }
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
