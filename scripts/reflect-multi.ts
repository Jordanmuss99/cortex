#!/usr/bin/env tsx
/**
 * Cortex Nightly Reflect -- Multi-source (OmniRoute-powered)
 * -----------------------------------------------------------
 * Extracts durable memories from AI agent transcripts:
 *   - Claude Code:  ~/.claude/projects/<id>/*.jsonl
 *   - Codex CLI:    ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 *   - Cursor:       ~/.cursor/projects/<project>/agent-transcripts/<uuid>/<uuid>.jsonl
 *   - Hermes:       ~/AppData/Local/hermes/state.db (SQLite -- messages table)
 *   - OpenCode:     ~/.local/share/opencode/opencode.db (sqlite, if present)
 *   - OpenClaw:     ~/.openclaw/agents/main/sessions/*.jsonl (if present)
 *
 * Uses OmniRoute's OpenAI-compatible API instead of Claude CLI,
 * so it works even when Claude rate limits are hit.
 *
 * Usage:
 *   npx tsx scripts/reflect-multi.ts [--dry-run] [--limit 40] [--source claude|codex|cursor|hermes|opencode|openclaw|all]
 *
 * Env:
 *   CORTEX_REST_URL     default http://127.0.0.1:3100
 *   CORTEX_AGENT_ID     default arlo
 *   OMNIROUTE_URL       default https://omniroute.obsidiannetwork.au/v1 (falls back to OLLAMA_URL)
 *   OMNIROUTE_API_KEY   bearer token (or CORTEX_LLM_API_KEY / OLLAMA_API_KEY)
 *   REFLECT_MODEL       default ag/gemini-3.8-flash-high (falls back to OMNIROUTE_MODEL)
 */

import type { DatabaseSync as NodeDatabaseSync } from "node:sqlite";
import { readdir, stat, readFile } from "node:fs/promises";
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import "dotenv/config";

export interface ScriptState {
  lastRunMs: number;
}

export interface CliOptions {
  dryRun: boolean;
  limit: number;
  sinceHours: string;
  source: string;
}

export interface ExtractedMemory {
  content?: unknown;
  type?: unknown;
  tags?: unknown;
}

export type JsonArrayParseResult<T = unknown> =
  | { ok: true; items: T[] }
  | { ok: false; reason: "no_array" | "parse_error" | "not_array" };

export interface ExtractMemoriesOptions {
  omnirouteUrl?: string;
  /** @deprecated Alias for omnirouteUrl */
  ollamaUrl?: string;
  model?: string;
  apiKey?: string;
  dryRun?: boolean;
  fetchFn?: typeof fetch;
  logFn?: (msg: string) => void;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface IngestMemoriesOptions {
  cortexUrl?: string;
  agentId?: string;
  apiToken?: string;
  dryRun?: boolean;
  fetchFn?: typeof fetch;
  logFn?: (msg: string) => void;
}

export interface ReflectRuntimeConfig {
  cortexUrl: string;
  agentId: string;
  omnirouteUrl: string;
  /** @deprecated Alias for omnirouteUrl */
  ollamaUrl?: string;
  model: string;
  llmApiKey: string;
  apiToken: string;
  dryRun: boolean;
  sinceMs: number;
  logFn: (msg: string) => void;
}

const HOME = homedir();
const CORTEX_DIR = join(HOME, ".cortex");
const STATE_FILE = join(CORTEX_DIR, "reflect-state.json");
const LOG_FILE = join(CORTEX_DIR, "reflect.log");

// Source directories
const CLAUDE_PROJECTS = join(HOME, ".claude", "projects");
const CODEX_SESSIONS = join(HOME, ".codex", "sessions");
const CURSOR_PROJECTS = join(HOME, ".cursor", "projects");
const HERMES_DB = join(HOME, "AppData", "Local", "hermes", "state.db");
const OPENCODE_DB = join(HOME, ".local", "share", "opencode", "opencode.db");
const OPENCLAW_DIR = join(HOME, ".openclaw", "agents", "main", "sessions");

const MAX_CHARS = 120_000;
const MIN_CHARS = 400;

export const DEFAULT_OMNIROUTE_URL = "https://omniroute.obsidiannetwork.au/v1";
export const DEFAULT_OMNIROUTE_MODEL = "ag/gemini-3.8-flash-high";

export const EXTRACT_PROMPT = `You are a memory extraction assistant. Given an AI agent's session transcript, extract durable, reusable memories as a JSON array. Each memory should be a self-contained fact, decision, learning, correction, or insight that would be useful in future sessions. Skip trivial or ephemeral content (greetings, status checks, tool output, file contents). Format: [{"content": "...", "type": "decision|learning|correction|insight", "tags": ["..."]}]. Return ONLY the JSON array, no other text.

Transcript:
`;

export function parseCliOptions(argv: string[], defaultLimit = 40): CliOptions {
  const has = (flag: string) => argv.includes(flag);
  const val = (flag: string, fallback: string) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : fallback;
  };
  const parsedLimit = parseInt(val("--limit", String(defaultLimit)), 10);
  return {
    dryRun: has("--dry-run"),
    limit: Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : defaultLimit,
    sinceHours: val("--since-hours", ""),
    source: val("--source", "all"),
  };
}

/** Normalize an OmniRoute (or legacy Ollama) OpenAI-compatible base URL with a single trailing /v1. */
export function normalizeOmniRouteBaseUrl(
  rawUrl = process.env.OMNIROUTE_URL || process.env.OLLAMA_URL || DEFAULT_OMNIROUTE_URL
): string {
  const trimmed = (rawUrl || DEFAULT_OMNIROUTE_URL).replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

/** @deprecated Use normalizeOmniRouteBaseUrl instead. */
export function normalizeOllamaV1BaseUrl(rawUrl?: string): string {
  return normalizeOmniRouteBaseUrl(rawUrl);
}

/** Resolve the OmniRoute model name for reflection/harvesting scripts. */
export function resolveOmniRouteModel(explicitModel?: string): string {
  return explicitModel ?? (process.env.REFLECT_MODEL || process.env.OMNIROUTE_MODEL || DEFAULT_OMNIROUTE_MODEL);
}

/** Resolve the OmniRoute bearer API key without logging or hardcoding secrets. */
export function resolveOmniRouteApiKey(explicitApiKey?: string): string {
  return (
    explicitApiKey ??
    (process.env.CORTEX_LLM_API_KEY || process.env.OMNIROUTE_API_KEY || process.env.OLLAMA_API_KEY || "")
  );
}

export function buildCortexHeaders(apiToken?: string): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const token = apiToken ?? (process.env.CORTEX_MCP_TOKEN || process.env.CORTEX_API_TOKEN || "");
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

export function createLogger(prefix: string, logFile = LOG_FILE): (msg: string) => void {
  return (msg: string) => {
    const line = `${new Date().toISOString()}  [${prefix}] ${msg}`;
    try {
      mkdirSync(dirname(logFile), { recursive: true });
      appendFileSync(logFile, line + "\n");
    } catch {
      // Logging to file is best-effort.
    }
    console.log(line);
  };
}

export function loadState(stateFile: string): ScriptState {
  try {
    return JSON.parse(readFileSync(stateFile, "utf8")) as ScriptState;
  } catch {
    return { lastRunMs: 0 };
  }
}

export function saveState(stateFile: string, state: ScriptState): void {
  try {
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(state, null, 2));
  } catch {
    // Persisting state is best-effort.
  }
}

export function computeSinceMs(nowMs: number, sinceHours: string, state: ScriptState): number {
  if (sinceHours) {
    const hours = parseInt(sinceHours, 10);
    if (Number.isFinite(hours)) {
      return nowMs - hours * 3_600_000;
    }
  }
  return state.lastRunMs || nowMs - 26 * 3_600_000;
}

export function parseLlmJsonArray<T = unknown>(data: unknown): JsonArrayParseResult<T> {
  const choice = (data as {
    choices?: Array<{ message?: { content?: string | null; reasoning?: string | null } }>;
  })?.choices?.[0]?.message;
  const out = choice?.content || choice?.reasoning || "";
  const match = out.match(/\[[\s\S]*\]/);
  if (!match) {
    return { ok: false, reason: "no_array" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return { ok: false, reason: "parse_error" };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, reason: "not_array" };
  }
  return { ok: true, items: parsed as T[] };
}

// ─── Transcript readers ─────────────────────────────────────────────────────

export async function readTranscriptLines(fullPath: string): Promise<string[]> {
  const raw = await readFile(fullPath, "utf8");
  return raw.split("\n").filter(Boolean);
}

function extractMessageContentText(contentField: unknown): string {
  if (typeof contentField === "string") {
    return contentField;
  }
  if (Array.isArray(contentField)) {
    return contentField
      .map((part: unknown) => {
        if (part && typeof part === "object" && "text" in part) {
          const text = (part as { text?: unknown }).text;
          return typeof text === "string" ? text : "";
        }
        return "";
      })
      .join(" ");
  }
  return "";
}

export function extractClaudeText(lines: string[]): string {
  const textParts: string[] = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
      if (obj.type === "user" || obj.type === "assistant") {
        const content = extractMessageContentText(obj.message?.content);
        if (content) {
          textParts.push(`${obj.type}: ${content}`);
        }
      }
    } catch {
      // Skip malformed JSONL line.
    }
  }
  return textParts.join("\n\n");
}

export function extractCodexText(lines: string[]): string {
  const textParts: string[] = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as {
        type?: string;
        payload?: { type?: string; role?: string; content?: unknown };
      };
      if (obj.type === "response_item" && obj.payload?.type === "message") {
        const role = obj.payload.role || "unknown";
        const content = Array.isArray(obj.payload.content)
          ? extractMessageContentText(obj.payload.content)
          : String(obj.payload.content || "");
        if (content) {
          textParts.push(`${role}: ${content}`);
        }
      }
    } catch {
      // Skip malformed JSONL line.
    }
  }
  return textParts.join("\n\n");
}

export function extractCursorText(lines: string[]): string {
  const textParts: string[] = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as { role?: string; message?: { content?: unknown } };
      const role = obj.role || "unknown";
      const content = extractMessageContentText(obj.message?.content);
      if (content) {
        textParts.push(`${role}: ${content}`);
      }
    } catch {
      // Skip malformed JSONL line.
    }
  }
  return textParts.join("\n\n");
}

export function extractOpenClawText(lines: string[]): string {
  const textParts: string[] = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as { role?: string; type?: string; content?: unknown };
      const role = obj.role || obj.type || "unknown";
      const content = typeof obj.content === "string" ? obj.content : JSON.stringify(obj.content || "");
      if (content) {
        textParts.push(`${role}: ${content}`);
      }
    } catch {
      // Skip malformed JSONL line.
    }
  }
  return textParts.join("\n\n");
}

// ─── SQLite transcript readers ──────────────────────────────────────────────

/** Resolve Node's built-in SQLite class at runtime without tripping Jest's ESM `node:` resolver. */
export function getDatabaseSync(): typeof NodeDatabaseSync {
  const mod = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
  if (!mod?.DatabaseSync) {
    throw new Error("node:sqlite is unavailable (requires Node >= 22.5)");
  }
  return mod.DatabaseSync;
}

export function readHermesTranscripts(
  dbPath: string,
  sinceMs: number,
  limit: number,
  minChars = MIN_CHARS
): Array<{ source: string; transcript: string }> {
  const DatabaseSync = getDatabaseSync();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const results: Array<{ source: string; transcript: string }> = [];
  try {
    const sessions = db
      .prepare(
        `SELECT s.id, s.title, s.started_at FROM sessions s
         WHERE s.started_at > ?
         ORDER BY s.started_at DESC LIMIT ?`
      )
      .all(sinceMs / 1000, limit) as Array<{ id: string | number }>;

    for (const session of sessions) {
      const msgs = db
        .prepare(`SELECT role, content FROM messages WHERE session_id = ? AND active = 1 ORDER BY id`)
        .all(session.id) as Array<{ role: string; content: string | null }>;

      const transcript = msgs
        .map((m) => `${m.role}: ${m.content || ""}`)
        .filter((t) => t.length > 10)
        .join("\n\n");
      if (transcript.length < minChars) continue;
      results.push({
        source: `hermes:${String(session.id).slice(0, 12)}`,
        transcript,
      });
    }
  } finally {
    db.close();
  }
  return results;
}

export function readOpenCodeTranscripts(
  dbPath: string,
  sinceMs: number,
  limit: number,
  minChars = MIN_CHARS
): Array<{ source: string; transcript: string }> {
  const DatabaseSync = getDatabaseSync();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const results: Array<{ source: string; transcript: string }> = [];
  try {
    const sessions = db
      .prepare(
        `SELECT s.id, s.updated_at FROM sessions s
         WHERE s.updated_at > ? ORDER BY s.updated_at DESC LIMIT ?`
      )
      .all(sinceMs, limit) as Array<{ id: string }>;

    for (const session of sessions) {
      const msgs = db
        .prepare(
          `SELECT m.role, p.content FROM messages m
           JOIN parts p ON p.message_id = m.id
           WHERE m.session_id = ? ORDER BY m.id, p.id`
        )
        .all(session.id) as Array<{ role: string; content: string | null }>;

      const transcript = msgs
        .map((m) => `${m.role}: ${m.content || ""}`)
        .filter((t) => t.length > 10)
        .join("\n\n");
      if (transcript.length < minChars) continue;
      results.push({
        source: `opencode:${String(session.id).slice(0, 12)}`,
        transcript,
      });
    }
  } finally {
    db.close();
  }
  return results;
}

// ─── LLM extraction ─────────────────────────────────────────────────────────

export interface OmniRouteExtractionParams {
  source: string;
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
  emptyLabel: string;
  omnirouteUrl?: string;
  ollamaUrl?: string;
  model?: string;
  apiKey?: string;
  dryRun?: boolean;
  fetchFn?: typeof fetch;
  logFn?: (msg: string) => void;
  sleepFn?: (ms: number) => Promise<void>;
}

function formatConciseError(err: unknown, apiKey: string): string {
  const raw = err instanceof Error ? err.message || err.name : String(err);
  const redacted = apiKey ? raw.split(apiKey).join("[REDACTED]") : raw;
  return redacted.split(/\r?\n/)[0].slice(0, 200) || "unknown error";
}

export interface OmniRouteProbeResult {
  url: string;
  reachable: boolean;
  status: number | null;
  modelCount?: number;
  note: string;
}

/** Probe an OmniRoute /v1/models endpoint read-only without exposing API keys. */
export async function probeOmniRouteEndpoint(
  baseUrl: string,
  apiKey?: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 3000
): Promise<OmniRouteProbeResult> {
  const url = `${normalizeOmniRouteBaseUrl(baseUrl)}/models`;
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
    if (resp.ok) {
      let modelCount: number | undefined;
      try {
        const parsed = (await resp.json()) as { data?: unknown };
        if (Array.isArray(parsed?.data)) {
          modelCount = parsed.data.length;
        }
      } catch {
        // Non-JSON 2xx response still confirms endpoint reachability.
      }
      return modelCount !== undefined
        ? { url, reachable: true, status: resp.status, modelCount, note: "ok" }
        : { url, reachable: true, status: resp.status, note: "ok" };
    }
    if (resp.status === 401 || resp.status === 403) {
      return { url, reachable: true, status: resp.status, note: "auth_required" };
    }
    return { url, reachable: true, status: resp.status, note: `http_${resp.status}` };
  } catch (err) {
    return {
      url,
      reachable: false,
      status: null,
      note: formatConciseError(err, apiKey ?? ""),
    };
  }
}

export function formatOmniRouteProbeLine(probe: OmniRouteProbeResult): string {
  const statusText = probe.status === null ? "null" : String(probe.status);
  const modelsText = probe.modelCount !== undefined ? String(probe.modelCount) : "-";
  return `[dry-run] omniroute probe ${probe.url} -> reachable=${probe.reachable} status=${statusText} models=${modelsText} (${probe.note})`;
}

/** Run the read-only OmniRoute probe for --dry-run CLI flows and log a concise status line. */
export async function probeAndLogOmniRouteDryRun(
  baseUrl: string,
  apiKey: string | undefined,
  logFn: (msg: string) => void,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 3000
): Promise<OmniRouteProbeResult> {
  const probe = await probeOmniRouteEndpoint(baseUrl, apiKey, fetchFn, timeoutMs);
  logFn(formatOmniRouteProbeLine(probe));
  return probe;
}

/** Call OmniRoute /chat/completions and parse a JSON array with clean --dry-run degradation. */
export async function requestOmniRouteJsonArray<T>(params: OmniRouteExtractionParams): Promise<T[]> {
  const omnirouteUrl = normalizeOmniRouteBaseUrl(params.omnirouteUrl ?? params.ollamaUrl);
  const model = resolveOmniRouteModel(params.model);
  const apiKey = resolveOmniRouteApiKey(params.apiKey);
  const dryRun = params.dryRun ?? false;
  const fetchFn = params.fetchFn ?? fetch;
  const logFn = params.logFn ?? (() => {});
  const sleepFn =
    params.sleepFn ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));

  if (dryRun && !apiKey) {
    logFn(`[dry-run] skipped LLM extraction: no API key configured`);
    return [];
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  let lastStatus: number | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    let resp: Response;
    let data: unknown;
    try {
      resp = await fetchFn(`${omnirouteUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: params.systemPrompt },
            { role: "user", content: params.userPrompt },
          ],
          max_tokens: params.maxTokens,
          temperature: 0.3,
          stream: false,
        }),
      });
      if (resp.ok) {
        data = await resp.json();
      }
    } catch (err) {
      if (dryRun) {
        logFn(`[dry-run] skipped LLM extraction: ${formatConciseError(err, apiKey)}`);
        return [];
      }
      throw err;
    }

    if (resp.ok) {
      const parsed = parseLlmJsonArray<T>(data);
      if (!parsed.ok) {
        logFn(
          parsed.reason === "no_array"
            ? `  - ${params.source}: no JSON array returned`
            : `  - ${params.source}: JSON parse failed`
        );
        return [];
      }
      if (parsed.items.length === 0) {
        logFn(`  · ${params.source}: 0 ${params.emptyLabel}`);
        return [];
      }
      return parsed.items;
    }

    if (dryRun) {
      logFn(`[dry-run] skipped LLM extraction: OmniRoute HTTP ${resp.status}`);
      return [];
    }

    lastStatus = resp.status;
    if (resp.status === 429 || resp.status === 503) {
      const wait = (attempt + 1) * 5000;
      logFn(`  ~ ${params.source}: OmniRoute ${resp.status}, retry in ${wait}ms (attempt ${attempt + 1}/3)`);
      await sleepFn(wait);
      continue;
    }

    throw new Error(`OmniRoute HTTP ${resp.status} for ${params.source}`);
  }

  throw new Error(`OmniRoute retries exhausted (HTTP ${lastStatus ?? "unknown"}) for ${params.source}`);
}

export async function extractMemories(
  transcript: string,
  source: string,
  options: ExtractMemoriesOptions = {}
): Promise<ExtractedMemory[]> {
  return requestOmniRouteJsonArray<ExtractedMemory>({
    source,
    systemPrompt: "You are a memory extraction assistant. Return only a JSON array.",
    userPrompt: EXTRACT_PROMPT + transcript.slice(0, MAX_CHARS) + "\n--- TRANSCRIPT END ---\n",
    maxTokens: 2000,
    emptyLabel: "memories",
    omnirouteUrl: options.omnirouteUrl,
    ollamaUrl: options.ollamaUrl,
    model: options.model,
    apiKey: options.apiKey,
    dryRun: options.dryRun,
    fetchFn: options.fetchFn,
    logFn: options.logFn,
    sleepFn: options.sleepFn,
  });
}

export async function ingestMemories(
  items: ExtractedMemory[],
  source: string,
  options: IngestMemoriesOptions = {}
): Promise<number> {
  const cortexUrl = (options.cortexUrl ?? process.env.CORTEX_REST_URL ?? "http://127.0.0.1:3100").replace(/\/+$/, "");
  const agentId = options.agentId ?? process.env.CORTEX_AGENT_ID ?? "arlo";
  const dryRun = options.dryRun ?? false;
  const fetchFn = options.fetchFn ?? fetch;
  const logFn = options.logFn ?? (() => {});
  const headers = buildCortexHeaders(options.apiToken);

  let count = 0;
  for (const item of items) {
    const content = typeof item?.content === "string" ? item.content.trim() : "";
    if (content.length < 12) continue;

    const tags = [
      "reflection",
      ...(item?.type ? [String(item.type)] : []),
      ...(Array.isArray(item?.tags) ? item.tags.slice(0, 6).map((tag) => String(tag)) : []),
    ];

    if (dryRun) {
      logFn(`    [dry] ${content.slice(0, 80)}`);
      count++;
      continue;
    }

    // Search first and reconsolidate close matches (score >= 0.65) to avoid near-duplicates.
    let reconsolidated = false;
    try {
      const searchResp = await fetchFn(`${cortexUrl}/api/v1/search`, {
        method: "POST",
        headers,
        body: JSON.stringify({ query: content.slice(0, 500), agentId, limit: 3 }),
      });
      if (searchResp.ok) {
        const searchData = (await searchResp.json()) as {
          results?: Array<{ id?: number; score?: number; content?: string }>;
        };
        const top = searchData.results?.[0];
        const score = top?.score ?? 0;
        if (top && score >= 0.65) {
          const memId = top.id;
          const existingContent = top.content || "";
          if (existingContent.includes(content.slice(0, 50))) {
            logFn(`    [skip] #${memId} already contains this content (score ${score.toFixed(2)})`);
            count++;
            reconsolidated = true;
          } else {
            const mergedContent = `${existingContent}\n\n[Updated via reflect] ${content}`;
            try {
              const reconResp = await fetchFn(`${cortexUrl}/api/v1/reconsolidate`, {
                method: "POST",
                headers,
                body: JSON.stringify({
                  agentId,
                  memoryId: memId,
                  newContent: mergedContent,
                  reason: `reflect reconsolidation from ${source} (score ${score.toFixed(2)})`,
                }),
              });
              if (reconResp.ok) {
                logFn(`    [recon] #${memId} (score ${score.toFixed(2)})`);
                count++;
                reconsolidated = true;
              } else if (reconResp.status === 409) {
                logFn(`    ~ #${memId} labile window closed -- will ingest as new`);
              }
            } catch (err) {
              logFn(`    ~ recon failed for #${memId}: ${err} -- will ingest instead`);
            }
          }
        }
      }
    } catch {
      // Search failed -- fall through to ingest.
    }

    if (reconsolidated) continue;

    const payload = {
      agentId,
      content,
      source,
      sourceType: "reflection",
      priority: 2,
      semanticTags: tags,
    };
    try {
      const resp = await fetchFn(`${cortexUrl}/api/v1/ingest`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      if (resp.ok) {
        const result = (await resp.json()) as {
          skipped?: boolean;
          duplicateOf?: number;
          similarity?: number;
        };
        if (result?.skipped) {
          logFn(`    [skip] dup of #${result.duplicateOf} (sim ${result.similarity?.toFixed(3)})`);
        } else {
          count++;
        }
      }
    } catch (err) {
      logFn(`    ! ingest failed: ${err}`);
    }
  }
  return count;
}

// ─── Source processors ──────────────────────────────────────────────────────

async function extractAndIngestTranscript(
  transcript: string,
  source: string,
  cfg: ReflectRuntimeConfig
): Promise<number> {
  const items = await extractMemories(transcript, source, {
    omnirouteUrl: cfg.omnirouteUrl || cfg.ollamaUrl,
    model: cfg.model,
    apiKey: cfg.llmApiKey,
    dryRun: cfg.dryRun,
    logFn: cfg.logFn,
  });
  if (items.length === 0) return 0;
  const ingested = await ingestMemories(items, source, {
    cortexUrl: cfg.cortexUrl,
    agentId: cfg.agentId,
    apiToken: cfg.apiToken,
    dryRun: cfg.dryRun,
    logFn: cfg.logFn,
  });
  cfg.logFn(`  + ${source}: ${ingested} memories`);
  return ingested;
}

async function processClaude(limit: number, cfg: ReflectRuntimeConfig): Promise<number> {
  if (!existsSync(CLAUDE_PROJECTS)) {
    cfg.logFn("  claude: projects dir not found");
    return 0;
  }
  let total = 0;
  let processed = 0;
  const projectDirs = await readdir(CLAUDE_PROJECTS).catch(() => [] as string[]);
  for (const projDir of projectDirs) {
    if (processed >= limit) break;
    const projPath = join(CLAUDE_PROJECTS, projDir);
    const files = await readdir(projPath).catch(() => [] as string[]);
    for (const file of files) {
      if (processed >= limit) break;
      if (!file.endsWith(".jsonl")) continue;
      const fullPath = join(projPath, file);
      const fileStat = await stat(fullPath).catch(() => null);
      if (!fileStat || fileStat.mtimeMs < cfg.sinceMs) continue;
      const transcript = extractClaudeText(await readTranscriptLines(fullPath));
      if (transcript.length < MIN_CHARS) {
        cfg.logFn(`  · claude:${file}: too short`);
        continue;
      }
      processed++;
      total += await extractAndIngestTranscript(transcript, `claude:${file}`, cfg);
    }
  }
  return total;
}

async function processCodex(limit: number, cfg: ReflectRuntimeConfig): Promise<number> {
  if (!existsSync(CODEX_SESSIONS)) {
    cfg.logFn("  codex: sessions dir not found");
    return 0;
  }
  let total = 0;
  let processed = 0;
  const years = await readdir(CODEX_SESSIONS).catch(() => [] as string[]);
  for (const year of years) {
    if (processed >= limit) break;
    const yearPath = join(CODEX_SESSIONS, year);
    const months = await readdir(yearPath).catch(() => [] as string[]);
    for (const month of months) {
      if (processed >= limit) break;
      const monthPath = join(yearPath, month);
      const days = await readdir(monthPath).catch(() => [] as string[]);
      for (const day of days) {
        if (processed >= limit) break;
        const dayPath = join(monthPath, day);
        const files = await readdir(dayPath).catch(() => [] as string[]);
        for (const file of files) {
          if (processed >= limit) break;
          if (!file.endsWith(".jsonl")) continue;
          const fullPath = join(dayPath, file);
          const fileStat = await stat(fullPath).catch(() => null);
          if (!fileStat || fileStat.mtimeMs < cfg.sinceMs) continue;
          const transcript = extractCodexText(await readTranscriptLines(fullPath));
          if (transcript.length < MIN_CHARS) {
            cfg.logFn(`  · codex:${file}: too short`);
            continue;
          }
          processed++;
          total += await extractAndIngestTranscript(transcript, `codex:${file.slice(0, 60)}`, cfg);
        }
      }
    }
  }
  return total;
}

async function processCursor(limit: number, cfg: ReflectRuntimeConfig): Promise<number> {
  if (!existsSync(CURSOR_PROJECTS)) {
    cfg.logFn("  cursor: projects dir not found");
    return 0;
  }
  let total = 0;
  let processed = 0;
  const projectDirs = await readdir(CURSOR_PROJECTS).catch(() => [] as string[]);
  for (const projDir of projectDirs) {
    if (processed >= limit) break;
    const transcriptsDir = join(CURSOR_PROJECTS, projDir, "agent-transcripts");
    if (!existsSync(transcriptsDir)) continue;
    const sessionDirs = await readdir(transcriptsDir).catch(() => [] as string[]);
    for (const sessDir of sessionDirs) {
      if (processed >= limit) break;
      const sessPath = join(transcriptsDir, sessDir);
      const dirStat = await stat(sessPath).catch(() => null);
      if (!dirStat || !dirStat.isDirectory()) continue;
      const mainFile = join(sessPath, `${sessDir}.jsonl`);
      if (!existsSync(mainFile)) continue;
      const fileStat = await stat(mainFile).catch(() => null);
      if (!fileStat || fileStat.mtimeMs < cfg.sinceMs) continue;
      const transcript = extractCursorText(await readTranscriptLines(mainFile));
      if (transcript.length < MIN_CHARS) {
        cfg.logFn(`  · cursor:${sessDir.slice(0, 12)}: too short`);
        continue;
      }
      processed++;
      total += await extractAndIngestTranscript(transcript, `cursor:${sessDir.slice(0, 12)}`, cfg);
    }
  }
  return total;
}

async function processHermes(limit: number, cfg: ReflectRuntimeConfig): Promise<number> {
  if (!existsSync(HERMES_DB)) {
    cfg.logFn("  hermes: state.db not found");
    return 0;
  }
  let sessions: Array<{ source: string; transcript: string }> = [];
  try {
    sessions = readHermesTranscripts(HERMES_DB, cfg.sinceMs, limit, MIN_CHARS);
  } catch (err) {
    cfg.logFn(`  hermes: failed: ${err}`);
    return 0;
  }
  let total = 0;
  for (const session of sessions) {
    total += await extractAndIngestTranscript(session.transcript, session.source, cfg);
  }
  return total;
}

async function processOpenCode(limit: number, cfg: ReflectRuntimeConfig): Promise<number> {
  if (!existsSync(OPENCODE_DB)) {
    cfg.logFn("  opencode: db not found");
    return 0;
  }
  let sessions: Array<{ source: string; transcript: string }> = [];
  try {
    sessions = readOpenCodeTranscripts(OPENCODE_DB, cfg.sinceMs, limit, MIN_CHARS);
  } catch (err) {
    cfg.logFn(`  opencode: failed: ${err}`);
    return 0;
  }
  let total = 0;
  for (const session of sessions) {
    total += await extractAndIngestTranscript(session.transcript, session.source, cfg);
  }
  return total;
}

async function processOpenClaw(limit: number, cfg: ReflectRuntimeConfig): Promise<number> {
  if (!existsSync(OPENCLAW_DIR)) {
    cfg.logFn("  openclaw: sessions dir not found");
    return 0;
  }
  let total = 0;
  let processed = 0;
  const files = await readdir(OPENCLAW_DIR).catch(() => [] as string[]);
  for (const file of files) {
    if (processed >= limit) break;
    if (!file.endsWith(".jsonl")) continue;
    const fullPath = join(OPENCLAW_DIR, file);
    const fileStat = await stat(fullPath).catch(() => null);
    if (!fileStat || fileStat.mtimeMs < cfg.sinceMs) continue;
    const transcript = extractOpenClawText(await readTranscriptLines(fullPath));
    if (transcript.length < MIN_CHARS) {
      cfg.logFn(`  · openclaw:${file}: too short`);
      continue;
    }
    processed++;
    total += await extractAndIngestTranscript(transcript, `openclaw:${file.slice(0, 40)}`, cfg);
  }
  return total;
}

// ─── Main ────────────────────────────────────────────────────────────────────

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const cli = parseCliOptions(argv, 40);
  const logFn = createLogger("multi-reflect");
  const startMs = Date.now();
  const sinceMs = computeSinceMs(startMs, cli.sinceHours, loadState(STATE_FILE));
  const cfg: ReflectRuntimeConfig = {
    cortexUrl: process.env.CORTEX_REST_URL || "http://127.0.0.1:3100",
    agentId: process.env.CORTEX_AGENT_ID || "arlo",
    omnirouteUrl: normalizeOmniRouteBaseUrl(),
    model: resolveOmniRouteModel(),
    llmApiKey: resolveOmniRouteApiKey(),
    apiToken: process.env.CORTEX_MCP_TOKEN || process.env.CORTEX_API_TOKEN || "",
    dryRun: cli.dryRun,
    sinceMs,
    logFn,
  };

  logFn(
    `reflect start -- since=${new Date(sinceMs).toISOString()} dry=${cli.dryRun} limit=${cli.limit} model=${cfg.model}${
      cli.source !== "all" ? ` source=${cli.source}` : ""
    }`
  );

  if (cli.dryRun) {
    await probeAndLogOmniRouteDryRun(cfg.omnirouteUrl, cfg.llmApiKey, logFn);
  }

  let total = 0;
  const perSourceLimit = cli.source === "all" ? Math.ceil(cli.limit / 4) : cli.limit;

  if (cli.source === "all" || cli.source === "claude") total += await processClaude(perSourceLimit, cfg);
  if (cli.source === "all" || cli.source === "codex") total += await processCodex(perSourceLimit, cfg);
  if (cli.source === "all" || cli.source === "cursor") total += await processCursor(perSourceLimit, cfg);
  if (cli.source === "all" || cli.source === "hermes") total += await processHermes(perSourceLimit, cfg);
  if (cli.source === "all" || cli.source === "opencode") total += await processOpenCode(perSourceLimit, cfg);
  if (cli.source === "all" || cli.source === "openclaw") total += await processOpenClaw(perSourceLimit, cfg);

  if (!cli.dryRun) {
    saveState(STATE_FILE, { lastRunMs: startMs });
  }
  logFn(`reflect done -- ${total} memories ingested`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    createLogger("multi-reflect")(`FATAL: ${err}`);
    process.exit(1);
  });
}
