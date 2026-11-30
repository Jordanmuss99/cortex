---
type: overview
title: CORTEX Project Overview
description: CORTEX is a neuroscience-grounded memory server for AI agents — a TypeScript cognitive architecture on PostgreSQL/pgvector exposing MCP and REST — with hippocampal encoding, dream consolidation, reconsolidation, emotional valence, and procedural learning; this page maps the system and labels which claims are locally verified, published, or contested.
tags: [overview, cognitive-architecture, ai-memory, mcp, neuroscience, ecosystem]
sources:
  - id: openwiki-source-e9e973abbb9e8fcb9fc49311
    resource: repo://docs/cortex-decisions.md
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-88e5cb03330533304ca711b0
    resource: repo://paper/drafts/cortex-v2-4-technical-note.md
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
  - id: openwiki-source-0ae216286dcf752e2ece1948
    resource: repo://REFERENCES.md
  - id: openwiki-source-5b84bd23166999666c4b830d
    resource: repo://src/db/schema.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# CORTEX Project Overview

This page answers: what is CORTEX, what does it actually run, how is the repository organized, and which headline claims can be trusted at what level.

## The thesis

Every agent has search; almost none have memory. CORTEX implements memory as a **living system** rather than a retrieval layer: memories are encoded through a hippocampal model (pattern separation, novelty gating), weighted by emotional salience, decay unless reinforced, consolidated during nightly "dream cycles," and rewritten when contradicted (reconsolidation). Each mechanism maps to a cited computational-neuroscience result in `REFERENCES.md`, which links every paper to the specific source file implementing it — the neuroscience is an engineering blueprint, not decoration.

## What runs today (locally verifiable)

One TypeScript (Node 22+, ESM, tsx-direct) codebase, 54 source files under `src/`, backed by PostgreSQL + pgvector via Drizzle:

- **REST API** on :4000 (default; `CORTEX_API_PORT`/`PORT` override; 3100 now belongs to the OmO dashboard) — search, recall, ingest, reconsolidate, procedural, graph, dream, health (`src/index.ts`).
- **stdio MCP server** — 29 `cortex_*` tools for any MCP client (`src/mcp/server.ts`); README's "20+" understates it, and its `cortex_procedural_*` names are stale (real: `cortex_skill_*`).
- **Read-only Streamable HTTP MCP** at `/mcp` — 4 curated tools behind OAuth-2.1-resource-server or static-bearer auth, fail-closed (`src/mcp/http-server.ts`, `src/mcp/auth.ts`).
- **File watcher** and **dream CLI** as independent daemons/one-shots.
- **Storage**: 13 declared tables (README's "16 tables" is stale) — episodic `memory_nodes` with 1024-dim embeddings, `memory_synapses` graph, `hippocampal_codes` sparse DG representations, 6-D `emotional_valence`, `procedural_memories`, `cognitive_artifacts`, plus self-awareness state tables (`src/db/schema.ts`).
- **Tests**: 9 Jest suites / 92 tests, verified passing 2026-11-06 after the reconsolidation-scoping and stdio-catalog suites were added (`npm test`).
- **Integrations**: two Superhuman Go connector Packs (`integrations/`) and an AgentBridge-adjacent boundary that is explicitly *not* part of Cortex's runtime.

Subsystems by directory: `hippocampus/` (DG/CA1/CA3), `ingestion/` (chunker, embeddings, entities, synapses), `dream/`, `reconsolidation/`, `valence/`, `procedural/`, `cognition/`, `proprioception/`, `empathy/`, `social/`, `metacognition/`, `perception/` (macOS-only screen observer), `mcp/`, `api/`, `db/`.

## Ecosystem family

Three products, one schema lineage: this TS flagship; **cortex-python** (`cortex-ai` on PyPI, shares the Postgres schema for read/write parity); **cortex-lite** (`pip install cortex-lite`, single-file SQLite, zero-config on-ramp). The external repos' parity claims are not verifiable from this repository.

## Claim ledger — read this before repeating a number

| Claim (README "at a glance") | Evidence level |
|---|---|
| 7-factor hybrid retrieval, pattern separation, reconsolidation, dream cycles, valence, procedural learning | **Implemented** — source-grounded, wiki-documented |
| "500/500 LongMemEval" | **Contested** — the v2.4 paper reports R@1 89.4 on `longmemeval_s`; conflict unresolved (see Benchmarks) |
| "93.6% R@10 LoCoMo, zero LLM reranking" | **Published**; runner + methodology in-tree, not re-run here |
| CogBench composite 78.5% (emotional recall 58%, compounding intelligence 44%) | **Published artifact** in-tree (`benchmarks/cogbench/results.json`); the weak tasks temper the "gets smarter nightly" story |
| "Production, 6+ months, 5,000+ memories / 1.9M+ synapses per agent, 0.00 identity drift" | **Unverifiable from repo** — operator-reported fleet scale; no in-tree evidence |
| Apache-2.0, MCP+REST interfaces, Neon serverless support | **Verified in-tree** (LICENSE, entrypoints, `src/db/index.ts`) |

Decision-layer context: the November 3, 2026 integration decisions (memory-only composition, keep-main with selective ports, share-project/preserve-agents) are recorded in `docs/cortex-decisions.md` with their scope and non-authorizations; source/ownership boundaries across projects are in `docs/cortex-ownership.md`.

## Where to go next

- New here → **Quickstart**
- "How does a memory work end-to-end?" → **The Memory Pipeline**
- "Why did this search score rank this way?" → **Hybrid Search and Recall**
- "What is safe to expose remotely?" → **HTTP MCP Endpoint** and **Multi-Agent Isolation**
- "What's decided vs. done vs. claimed?" → **Decisions, Work Order** and **Known Limitations and Documentation Drift**
