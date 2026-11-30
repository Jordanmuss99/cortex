---
type: subsystem
title: stdio MCP Tool Surface
description: The full 29-tool cortex_* MCP surface served over stdio — registration mechanism, allowlist filtering shared with HTTP, per-tool responsibilities and annotations, lifecycle behavior, and the README-name drift.
tags: [mcp, tools, stdio, register-tools, allowlist, agent-interface]
sources:
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
  - id: openwiki-source-9761781f120af4100f8098e2
    resource: repo://src/__tests__/mcp-memory-boundary.test.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# stdio MCP Tool Surface

This page answers: which tools agents actually get, how one registration function serves both transports, which tools are annotated read-only, and what stdio-specific lifecycle code exists.

`src/mcp/server.ts` (1298 lines) defines **29 `cortex_*` tools** via `registerTools(server, opts?)`. The stdio `main()` (guarded by `import.meta.url === pathToFileURL(process.argv[1]).href` — importing for tests/HTTP runs no side effects) runs `initDatabase()` warning-tolerantly, registers the **full** set on `createServer()` (`SERVER_INFO` `cortex-v2/0.1.0`), connects `StdioServerTransport`, logs only to stderr, and self-exits on stdin end/close/error (Windows orphan-process protection).

## Registration and allowlist mechanism

`registerTools(server, { only })` wraps `server.tool` so any first string-arg name outside `only` is silently skipped (`src/mcp/server.ts#L169-L179`). The HTTP endpoint reuses the *same function* with `CORTEX_READ_ONLY_TOOLS`; tools also read `opts?.only` directly to disable agent provisioning and counter writes. One tool table, two trust levels — divergence is explicit in code, not a second file.

## Catalog (by function; ⚠ = `readOnlyHint: true`)

**Core memory**
| Tool | What it does |
|---|---|
| `cortex_search` ⚠ | hybrid 7-factor recall; verbose adds temporal/priority detail; stdio-only access-count telemetry |
| `cortex_recall` ⚠ | token-budget context assembly over `runHybridSearch` top-50 (80% memory budget, artifact fill, >0.6 truncation) — its old divergent inline scoring SQL was deleted 2026-11-06 |
| `cortex_prompt_context` ⚠ | one-shot memory-only digest via `buildPromptContextDigest` |
| `cortex_init` ⚠ | session boot: stats, top-20 by priority+resonance+recency bonus, top-15 entities, 5 recent artifacts |
| `cortex_status` | counts, resonance, per-status/source breakdowns, last dream log |
| `cortex_ingest` | full pipeline inline (chunk→embed→entities→DG/CA1→store→valence→synapses); `source_type` default `api` |
| `cortex_ingest_file` | delegates to `ingestFile()` (path-based dedup + priority inference) |
| `cortex_ingest_corpus` | bulk `ingestCorpus()` of the workspace V1 layout |

**Maintenance & evolution**
| Tool | What it does |
|---|---|
| `cortex_dream` | `runDreamCycle`, enum over all six engine cycle types (`full/sws_only/rem_only/resonance_only/pruning_only/consolidation_only`) |
| `cortex_synthesize` | standalone `phaseSynthesis(hours)` over recent novel synapses |
| `cortex_reconsolidate` | labile-window belief update, agent-scoped via `resolveAgent(agent_id, !opts?.only)` |
| `cortex_labile` | list currently modifiable (recently recalled) memories |
| `cortex_artifact` | store decision/learning/correction/insight JSON artifact |

**Skills** (README's `cortex_procedural_*` names are stale)
| Tool | What it does |
|---|---|
| `cortex_skill_store` / `cortex_skill_retrieve` / `cortex_skill_executed` / `cortex_skill_refine` | procedural layer CRUD + proficiency feedback loop |

**Self-awareness Phases 1–6**
| Tool | Phase | Notes |
|---|---|---|
| `cortex_self_check` | 1 | reads `~/.openclaw` host files |
| `cortex_journal` | 1 | agent energy/confidence/concerns entry |
| `cortex_assess_state` / `cortex_state_history` | 2 | principal-state inference from supplied `recent_messages` |
| `cortex_bg_thread` | 3 | strategic/operational/relational deterministic threads |
| `cortex_observe` | 4 | macOS Peekaboo capture; `store=false` describes only |
| `cortex_relationship` / `cortex_relationships` / `cortex_relationship_update` | 5 | contact profiles, overdue filters, open items |
| `cortex_reason` / `cortex_audit` / `cortex_monologue` | 6 | reasoning traces (`reasoning_trace` artifacts), weekly audit, inner voice |

Only the four HTTP-curated tools carry `readOnlyHint`; mutating tools deliberately omit it. Defaults worth knowing: every tool's `agent_id` defaults to **`arlo`**; `cortex_search` limit 10; budgets default 4000 (recall) / 1200 (prompt context).

## Testing entry points

Tests construct servers via `createServer()` + `registerTools(server, { only })` over `InMemoryTransport`, and the loopback HTTP suite proves the filtered surface behaves identically (see Testing evidence). Since 2026-11-06 `src/__tests__/stdio-tool-catalog.test.ts` snapshots the **full unfiltered 29-name catalog**, the six-value dream enum, and the four-tool readOnlyHint set — the previously review-only guard is now a test.

Related: HTTP MCP Endpoint and Authentication · The Memory Pipeline · Procedural Memory and Self-Awareness Phases · Runtime Surfaces.
