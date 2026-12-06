#!/usr/bin/env tsx
/**
 * Cortex Skill Harvester -- Procedural Memory Auto-Capture
 * ----------------------------------------------------------
 * Extracts repeatable workflows and procedures from AI agent transcripts
 * and stores them as procedural memories (skills) in Cortex.
 *
 * Sources (same as reflect-multi.ts):
 *   - Claude Code, Codex CLI, Cursor, Hermes
 *
 * Usage:
 *   npx tsx scripts/skill-harvest.ts [--dry-run] [--limit 20] [--source all|claude|codex|cursor|hermes]
 *
 * Env:
 *   CORTEX_REST_URL     default http://127.0.0.1:3100
 *   CORTEX_AGENT_ID     default arlo
 *   OLLAMA_URL          default http://127.0.0.1:11434/v1
 *   REFLECT_MODEL       default glm-5.2:cloud
 */

import { readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import "dotenv/config";
import {
  buildCortexHeaders,
  computeSinceMs,
  createLogger,
  extractClaudeText,
  extractCodexText,
  extractCursorText,
  loadState,
  normalizeOllamaV1BaseUrl,
  parseCliOptions,
  parseLlmJsonArray,
  readHermesTranscripts,
  readTranscriptLines,
  saveState,
} from "./reflect-multi.js";

export interface RawSkillItem {
  name?: unknown;
  triggerContext?: unknown;
  steps?: unknown;
  proceduralType?: unknown;
  tags?: unknown;
}

export interface NormalizedSkill {
  name: string;
  triggerContext: string;
  description: string;
  steps: string[];
  proceduralType: string;
  tags: string[];
}

export interface ExtractSkillsOptions {
  ollamaUrl?: string;
  model?: string;
  apiKey?: string;
  fetchFn?: typeof fetch;
  logFn?: (msg: string) => void;
}

export interface StoreSkillsOptions {
  cortexUrl?: string;
  agentId?: string;
  apiToken?: string;
  dryRun?: boolean;
  fetchFn?: typeof fetch;
  logFn?: (msg: string) => void;
}

interface HarvestRuntimeConfig {
  cortexUrl: string;
  agentId: string;
  ollamaUrl: string;
  model: string;
  apiToken: string;
  dryRun: boolean;
  sinceMs: number;
  logFn: (msg: string) => void;
}

const HOME = homedir();
const CORTEX_DIR = join(HOME, ".cortex");
const LOG_FILE = join(CORTEX_DIR, "reflect.log");
const STATE_FILE = join(CORTEX_DIR, "skill-harvest-state.json");

const CLAUDE_PROJECTS = join(HOME, ".claude", "projects");
const CODEX_SESSIONS = join(HOME, ".codex", "sessions");
const CURSOR_PROJECTS = join(HOME, ".cursor", "projects");
const HERMES_DB = join(HOME, "AppData", "Local", "hermes", "state.db");

const MAX_CHARS = 120_000;
const MIN_CHARS = 800; // Higher threshold -- skills need richer context

export const SKILL_PROMPT = `You are a procedural memory extraction assistant. Given an AI agent's session transcript, identify REPEATABLE WORKFLOWS, PROCEDURES, and PATTERNS that the agent executed -- things that could be reused in future sessions. Focus on:

1. Multi-step procedures the agent performed (build steps, test sequences, deployment flows, debugging workflows)
2. Tool usage patterns that worked (specific CLI commands, API call sequences, configuration steps)
3. Workarounds and fallbacks the agent discovered (when X fails, do Y)
4. Verification patterns (how to check if something works)

NOT episodic facts or decisions (those are captured separately by the reflect script).

Format: [{"name": "short name", "triggerContext": "when to use this (1-2 sentences)", "steps": ["step 1", "step 2", ...], "proceduralType": "workflow|pattern|workaround|verification", "tags": ["..."]}]

Skip trivial content. Only extract things that are genuinely repeatable across sessions. Return ONLY the JSON array.

Transcript:
`;

export function normalizeSkillItem(raw: RawSkillItem): NormalizedSkill | null {
  const name = typeof raw?.name === "string" ? raw.name.trim() : "";
  const triggerContext = typeof raw?.triggerContext === "string" ? raw.triggerContext.trim() : "";
  const steps = Array.isArray(raw?.steps) ? raw.steps.map((step) => String(step)) : [];
  const proceduralType = typeof raw?.proceduralType === "string" ? raw.proceduralType : "workflow";
  const tags = Array.isArray(raw?.tags) ? raw.tags.slice(0, 6).map((tag) => String(tag)) : [];

  if (name.length < 5 || triggerContext.length < 10 || steps.length === 0) {
    return null;
  }

  return {
    name,
    triggerContext,
    description: steps.join("; ").slice(0, 200),
    steps,
    proceduralType,
    tags,
  };
}

// ─── LLM extraction ─────────────────────────────────────────────────────────

export async function extractSkills(
  transcript: string,
  source: string,
  options: ExtractSkillsOptions = {}
): Promise<RawSkillItem[]> {
  const ollamaUrl = normalizeOllamaV1BaseUrl(options.ollamaUrl ?? process.env.OLLAMA_URL);
  const model = options.model ?? process.env.REFLECT_MODEL ?? "glm-5.2:cloud";
  const apiKey = options.apiKey ?? process.env.OLLAMA_API_KEY ?? "";
  const fetchFn = options.fetchFn ?? fetch;
  const logFn = options.logFn ?? (() => {});

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const resp = await fetchFn(`${ollamaUrl}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: "You are a procedural memory extraction assistant. Return only a JSON array." },
        {
          role: "user",
          content: SKILL_PROMPT + transcript.slice(0, MAX_CHARS) + "\n--- TRANSCRIPT END ---\n",
        },
      ],
      max_tokens: 3000,
      temperature: 0.3,
      stream: false,
    }),
  });

  if (!resp.ok) {
    logFn(`  ! ${source}: Ollama HTTP ${resp.status}`);
    return [];
  }

  const data: unknown = await resp.json();
  const parsed = parseLlmJsonArray<RawSkillItem>(data);
  if (!parsed.ok) {
    logFn(
      parsed.reason === "no_array"
        ? `  - ${source}: no JSON array returned`
        : `  - ${source}: JSON parse failed`
    );
    return [];
  }
  if (parsed.items.length === 0) {
    logFn(`  · ${source}: 0 skills`);
    return [];
  }
  return parsed.items;
}

// ─── Store skills in Cortex via REST ─────────────────────────────────────────

export async function storeSkills(
  items: RawSkillItem[],
  source: string,
  options: StoreSkillsOptions = {}
): Promise<number> {
  const cortexUrl = (options.cortexUrl ?? process.env.CORTEX_REST_URL ?? "http://127.0.0.1:3100").replace(/\/+$/, "");
  const agentId = options.agentId ?? process.env.CORTEX_AGENT_ID ?? "arlo";
  const dryRun = options.dryRun ?? false;
  const fetchFn = options.fetchFn ?? fetch;
  const logFn = options.logFn ?? (() => {});
  const headers = buildCortexHeaders(options.apiToken);

  let count = 0;
  for (const raw of items) {
    const skill = normalizeSkillItem(raw);
    if (!skill) continue;

    if (dryRun) {
      logFn(`    [dry] "${skill.name}" (${skill.proceduralType}, ${skill.steps.length} steps)`);
      count++;
      continue;
    }

    try {
      const resp = await fetchFn(`${cortexUrl}/api/v1/procedural`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agentId,
          name: skill.name,
          description: skill.description,
          triggerContext: skill.triggerContext,
          steps: skill.steps,
          proceduralType: skill.proceduralType,
          domainTags: ["harvested", ...skill.tags],
          sourceMemoryIds: [],
        }),
      });
      if (resp.ok) {
        const result = (await resp.json()) as { id?: number };
        if (result?.id) {
          count++;
          logFn(`    + skill #${result.id} "${skill.name}" (${source})`);
        }
      } else {
        logFn(`    ! store failed: HTTP ${resp.status}`);
      }
    } catch (err) {
      logFn(`    ! store failed: ${err}`);
    }
  }
  return count;
}

// ─── Source processors ──────────────────────────────────────────────────────

async function harvestTranscript(
  transcript: string,
  source: string,
  cfg: HarvestRuntimeConfig
): Promise<number> {
  const items = await extractSkills(transcript, source, {
    ollamaUrl: cfg.ollamaUrl,
    model: cfg.model,
    logFn: cfg.logFn,
  });
  if (items.length === 0) return 0;
  const stored = await storeSkills(items, source, {
    cortexUrl: cfg.cortexUrl,
    agentId: cfg.agentId,
    apiToken: cfg.apiToken,
    dryRun: cfg.dryRun,
    logFn: cfg.logFn,
  });
  cfg.logFn(`  + ${source}: ${stored} skills`);
  return stored;
}

async function processClaude(limit: number, cfg: HarvestRuntimeConfig): Promise<number> {
  if (!existsSync(CLAUDE_PROJECTS)) {
    cfg.logFn("  claude: not found");
    return 0;
  }
  let total = 0;
  let processed = 0;
  const dirs = await readdir(CLAUDE_PROJECTS).catch(() => [] as string[]);
  for (const projDir of dirs) {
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
      if (transcript.length < MIN_CHARS) continue;
      processed++;
      total += await harvestTranscript(transcript, `claude:${file}`, cfg);
    }
  }
  return total;
}

async function processCodex(limit: number, cfg: HarvestRuntimeConfig): Promise<number> {
  if (!existsSync(CODEX_SESSIONS)) {
    cfg.logFn("  codex: not found");
    return 0;
  }
  let total = 0;
  let processed = 0;
  const years = await readdir(CODEX_SESSIONS).catch(() => [] as string[]);
  for (const year of years) {
    if (processed >= limit) break;
    const months = await readdir(join(CODEX_SESSIONS, year)).catch(() => [] as string[]);
    for (const month of months) {
      if (processed >= limit) break;
      const days = await readdir(join(CODEX_SESSIONS, year, month)).catch(() => [] as string[]);
      for (const day of days) {
        if (processed >= limit) break;
        const dayPath = join(CODEX_SESSIONS, year, month, day);
        const files = await readdir(dayPath).catch(() => [] as string[]);
        for (const file of files) {
          if (processed >= limit) break;
          if (!file.endsWith(".jsonl")) continue;
          const fullPath = join(dayPath, file);
          const fileStat = await stat(fullPath).catch(() => null);
          if (!fileStat || fileStat.mtimeMs < cfg.sinceMs) continue;
          const transcript = extractCodexText(await readTranscriptLines(fullPath));
          if (transcript.length < MIN_CHARS) continue;
          processed++;
          total += await harvestTranscript(transcript, `codex:${file.slice(0, 50)}`, cfg);
        }
      }
    }
  }
  return total;
}

async function processCursor(limit: number, cfg: HarvestRuntimeConfig): Promise<number> {
  if (!existsSync(CURSOR_PROJECTS)) {
    cfg.logFn("  cursor: not found");
    return 0;
  }
  let total = 0;
  let processed = 0;
  const dirs = await readdir(CURSOR_PROJECTS).catch(() => [] as string[]);
  for (const projDir of dirs) {
    if (processed >= limit) break;
    const transcriptsDir = join(CURSOR_PROJECTS, projDir, "agent-transcripts");
    if (!existsSync(transcriptsDir)) continue;
    const sessionDirs = await readdir(transcriptsDir).catch(() => [] as string[]);
    for (const sessDir of sessionDirs) {
      if (processed >= limit) break;
      const mainFile = join(transcriptsDir, sessDir, `${sessDir}.jsonl`);
      if (!existsSync(mainFile)) continue;
      const fileStat = await stat(mainFile).catch(() => null);
      if (!fileStat || fileStat.mtimeMs < cfg.sinceMs) continue;
      const transcript = extractCursorText(await readTranscriptLines(mainFile));
      if (transcript.length < MIN_CHARS) continue;
      processed++;
      total += await harvestTranscript(transcript, `cursor:${sessDir.slice(0, 12)}`, cfg);
    }
  }
  return total;
}

async function processHermes(limit: number, cfg: HarvestRuntimeConfig): Promise<number> {
  if (!existsSync(HERMES_DB)) {
    cfg.logFn("  hermes: not found");
    return 0;
  }
  let total = 0;
  try {
    const sessions = readHermesTranscripts(HERMES_DB, cfg.sinceMs, limit, MIN_CHARS);
    for (const session of sessions) {
      total += await harvestTranscript(session.transcript, session.source, cfg);
    }
  } catch (err) {
    cfg.logFn(`  hermes: failed: ${err}`);
  }
  return total;
}

// ─── Main ────────────────────────────────────────────────────────────────────

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const cli = parseCliOptions(argv, 20);
  const logFn = createLogger("skill-harvest", LOG_FILE);
  const startMs = Date.now();
  const sinceMs = computeSinceMs(startMs, cli.sinceHours, loadState(STATE_FILE));
  const cfg: HarvestRuntimeConfig = {
    cortexUrl: process.env.CORTEX_REST_URL || "http://127.0.0.1:3100",
    agentId: process.env.CORTEX_AGENT_ID || "arlo",
    ollamaUrl: normalizeOllamaV1BaseUrl(process.env.OLLAMA_URL),
    model: process.env.REFLECT_MODEL || "glm-5.2:cloud",
    apiToken: process.env.CORTEX_MCP_TOKEN || process.env.CORTEX_API_TOKEN || "",
    dryRun: cli.dryRun,
    sinceMs,
    logFn,
  };

  logFn(
    `skill-harvest start -- since=${new Date(sinceMs).toISOString()} dry=${cli.dryRun} limit=${cli.limit} model=${cfg.model}${
      cli.source !== "all" ? ` source=${cli.source}` : ""
    }`
  );

  let total = 0;
  const perSourceLimit = cli.source === "all" ? Math.ceil(cli.limit / 4) : cli.limit;
  if (cli.source === "all" || cli.source === "claude") total += await processClaude(perSourceLimit, cfg);
  if (cli.source === "all" || cli.source === "codex") total += await processCodex(perSourceLimit, cfg);
  if (cli.source === "all" || cli.source === "cursor") total += await processCursor(perSourceLimit, cfg);
  if (cli.source === "all" || cli.source === "hermes") total += await processHermes(perSourceLimit, cfg);

  saveState(STATE_FILE, { lastRunMs: startMs });
  logFn(`skill-harvest done -- ${total} skills stored`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    createLogger("skill-harvest", LOG_FILE)(`FATAL: ${err}`);
    process.exit(1);
  });
}
