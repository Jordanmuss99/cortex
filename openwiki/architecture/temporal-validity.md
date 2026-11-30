---
type: architecture
title: Temporal Validity Model
description: How CORTEX tracks when a fact was true — valid_from/valid_until/superseded_by columns, what reconsolidation actually writes versus what the README claims, and how verbose search surfaces validity.
tags: [temporal-validity, reconsolidation, schema, validity, drift]
sources:
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
  - id: openwiki-source-0dfd14ac48aa8ba3aade1474
    resource: repo://src/__tests__/reconsolidation.test.ts
  - id: openwiki-source-efbedc71e4dbe94fd1c4d3b3
    resource: repo://src/db/index.ts
  - id: openwiki-source-5b84bd23166999666c4b830d
    resource: repo://src/db/schema.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
  - id: openwiki-source-8a777d9f703caef5db943b21
    resource: repo://src/reconsolidation/index.ts
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# Temporal Validity Model

This page answers: what "when was this true?" data exists, which code paths actually write it, and where the implementation and the README's description diverge.

## The schema promise

`memory_nodes` carries three temporal-validity columns, added by the Build 7 startup migration (`src/db/index.ts` L111–L115) and declared in `src/db/schema.ts`:

- `valid_from` — when this fact became true (NULL historically meant "since creation");
- `valid_until` — when it stopped being true (NULL = still true);
- `superseded_by` — "ID of the memory that replaced this one."

The README markets this as: "The old version gets timestamped (`valid_until`) and the updated version gets marked as current (`valid_from`)" with `superseded_by` linking the chain.

## What reconsolidation actually writes

`reconsolidate()` in `src/reconsolidation/index.ts` updates **the same row in place**. Until 2026-11-06 it first stamped `valid_until = NOW()` mid-function and then overwrote that with `valid_until = NULL` in the same call — a dead write implying a supersession chain that was never persisted; that intermediate write has been removed. The persisted result is unchanged in meaning: a single memory with fresh content, `valid_from = NOW()`, `valid_until = NULL`, and a newly *later* validity start. The old version is preserved not as a superseded row but as a `cognitive_artifacts` row of type `correction` containing `{memoryId, originalContent, newContent, reason, reconsolidatedAt}` (resonance 3.0).

Repo-wide grep confirms: **`superseded_by` is read (SELECT columns, verbose display `→ #id`) but never written by any code path.** The chain-of-replacement model described in the README is schema-only, not implemented. The effective history model is "row mutates, prior text lives in artifacts."

## Lability versus validity

Two distinct temporal concepts share the row:

- **Lability** (`last_recalled_at`, 1-hour `LABILE_WINDOW_MS`) gates *whether* an update is allowed — `reconsolidate` returns `not_labile` if never recalled, `window_closed` if recalled over an hour ago, `not_found` if absent/inactive. Success clears lability (`last_recalled_at = NULL`), restabilizing the memory.
- **Validity** (`valid_from`) moves forward on each reconsolidation, so "when did we believe this?" means "since the last update," not since original storage.

`getLabileMemories(agentId)` (surfaced by `cortex_labile` and `GET /api/v1/reconsolidate/labile`) lists rows with `last_recalled_at > NOW() - INTERVAL '1 hour'`.

## How validity surfaces in retrieval

`runHybridSearch` selects the three columns; `cortex_search --verbose` renders `Valid: <valid_from> — <valid_until> → #<superseded_by>` per result (`src/mcp/server.ts` L234–L238). Because `valid_until`/`superseded_by` stay NULL in practice, verbose output today effectively shows "since last update — current." No search filter excludes memories by validity window — temporal *expiry* compliance is a CogBench-evaluated capability claim (benchmarks/cogbench/tasks/temporal-validity.ts), not a runtime query gate in the code seen here.

## Honest status summary

| Capability | Claim source | Implementation status |
|---|---|---|
| `valid_from` stamped on update | code | **current** |
| Old content kept as audit artifact | code | **current** |
| Labile-window enforcement | code | **current** |
| `valid_until` marks closed facts | README | **not persisted** — never written by the update path (dead intermediate write removed 2026-11-06) |
| `superseded_by` replacement chains | README, schema | **column exists, never written** — unavailable |
| Validity-window query filters | — | **unavailable** in search/recall paths |

Related: Database Schema and Data Model · Memory Reconsolidation · Known Limitations and Documentation Drift.
