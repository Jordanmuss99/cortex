---
type: operations
title: Migrations and Operational Scripts
description: How CORTEX evolves its schema — the idempotent initDatabase() startup migrations that are the real system, the unused drizzle-kit scaffolding, staged unmerged OAuth migrations 009/010, and the backfill/ops scripts.
tags: [migrations, drizzle, schema-evolution, scripts, backfill, operations]
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T03:25:06.240Z
sources:
  - id: openwiki-source-e9e973abbb9e8fcb9fc49311
    resource: repo://docs/cortex-decisions.md
  - id: openwiki-source-0ec504d4b2bc48a669486a67
    resource: repo://drizzle.config.ts
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-8514a8769f5c2a990854d1ab
    resource: repo://scripts/backfill-hippocampal.ts
  - id: openwiki-source-b02fed18f8a89880ecf2f5c9
    resource: repo://scripts/backfill-valence.ts
  - id: openwiki-source-9b2bd0b42b8b5f412a8ecb8f
    resource: repo://scripts/run-metacognition.ts
  - id: openwiki-source-d97749830960179eb596fb3b
    resource: repo://scripts/run-migrations.ts
  - id: openwiki-source-efbedc71e4dbe94fd1c4d3b3
    resource: repo://src/db/index.ts
  - id: openwiki-source-5b84bd23166999666c4b830d
    resource: repo://src/db/schema.ts
  - id: openwiki-source-d1fbef09192ffbab6eff0bc2
    resource: repo://src/index.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
generated: { by: "qoder", at: "2026-11-06T03:25:06.240Z" }
---

# Migrations and Operational Scripts

This page answers: how the schema actually changes, why two migration systems exist and which one is live, what is deliberately kept unmerged, and which one-shot scripts operators run.

## The live system: `initDatabase()`

Schema evolution in CORTEX is **idempotent raw SQL executed at every startup**, not versioned migrations. `src/db/index.ts::initDatabase()` runs, in order, guarded entirely by `IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`:

- **Build 1** — `CREATE EXTENSION IF NOT EXISTS vector`; `memory_nodes.novelty_score` (surprise-gated ingestion).
- **Build 3** — `memory_nodes.last_recalled_at` (reconsolidation lability).
- **Build 4** — `hippocampal_codes` table + three indexes (DG sparse codes).
- **Build 5** — `emotional_valence` table + four indexes.
- **Build 6** — `procedural_memories` table + five indexes.
- **Build 7** — temporal-validity columns (`valid_from`, `valid_until`, `superseded_by`) + partial index on non-null `valid_until`.
- **Build 8** — production performance indexes: synapse `(memory_a|memory_b, connection_strength)` composites, `(agent_id, status, priority)`, partial `(agent_id, resonance_score) WHERE status='active'`, and the HNSW vector index (`m=16, ef_construction=64`).

Consequences of choosing "startup DDL" as the migration system: every entrypoint (REST, stdio MCP, watcher, dream CLI, scripts) self-heals its schema; there is no version tracking, no down-migrations, and no record of *when* a build landed; and the Drizzle table definitions can drift from the startup DDL — e.g. `novelty_score` exists only as raw SQL + `sql\`UPDATE\`` usage, never as a Drizzle column.

`npm run migrate` (`scripts/run-migrations.ts`) is a thin wrapper that just calls `initDatabase()` and exits — the documented "Initialize Database" step in the README/CONTRIBUTING quickstart. It is safe to re-run; it does nothing else.

## The dormant system: drizzle-kit

`drizzle.config.ts` points `out: "./drizzle"`, schema at `src/db/schema.ts`, with the same Neon SSL branch. The npm scripts `db:generate/migrate/push/studio` exist. **There is no `drizzle/` folder in the repository** — no generated SQL migration history has ever been committed. Treat drizzle-kit as available tooling, not the source of truth; `db:push` against a live store would diverge from the startup-DDL lineage.

## Staged and deliberately unmerged: migrations 009/010

`docs/cortex-decisions.md` (selective server reconciliation table) records that OAuth authority and memory-lifecycle work — **migrations 009/010**, cutover, rollback and later lifecycle slices — exist on a side branch and were **not merged, not applied, not activated**. The user decision was "Keep main, selective ports": compatible completed behavior (HTTP auth surface, boundary tests, Jest entrypoint, budget guards) came over; the unfinished rollout did not, and its release gates stay unadvanced. Anything in this repo describing OAuth *authorization-server* style flows or lifecycle cutover is therefore staged/historical, not current — the current OAuth layer is resource-server verification only.

## Backfill and ops scripts

Feature rollouts left corpora without the new structures, hence one-shot backfills (all support `--agent <externalId>`, `--batch <n>`, `--dry-run`; all resolve agents by `external_id` and exit 1 on unknown):

- **`scripts/backfill-hippocampal.ts`** — finds active embedded memories lacking a `hippocampal_codes` row, runs `dgEncode` + `computeNovelty`, inserts codes. Pre-hippocampus corpora are invisible to CA3 pattern completion and DG novelty until this runs.
- **`scripts/backfill-valence.ts`** — adds missing `emotional_valence` rows using the zero-API lexicon analyzer; targeted at memories ingested through the older bare MCP path before valence was wired in (the current `cortex_ingest` writes valence inline).
- **`scripts/run-metacognition.ts <audit|threads|all>`** — the scheduler entrypoint (Windows scheduled tasks per its header) for the MCP-only metacognition tools: `runWeeklyAudit` (reasoning-trace consistency/bias → cognitive artifacts) and `runAllThreads` (strategic/operational/relational background cognition; operational no-ops without OpenClaw cron, relational no-ops until `relationship_graph` is seeded). Runs host-side against `DATABASE_URL` and the LLM proxy.

## Operator rules

1. Upgrade = start any surface once; DDL self-applies. Verify with `GET /api/v1/status`.
2. After enabling hippocampal or valence features on an existing store, run the matching backfill (`--dry-run` first) or accept degraded CA3/emotional ranking.
3. Never invent a down-migration: rollback is restore-from-dump, since none of this DDL is reversible by design.
4. Do not "clean up" by generating drizzle-kit migrations against a live startup-DDL database — the two systems will disagree about what exists.

Related: Database Schema and Data Model · Decisions, Work Order and Roadmap · Environment and Deployment.
