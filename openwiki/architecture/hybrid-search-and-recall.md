---
type: architecture
title: Hybrid Search, Recall and Pattern Completion
description: How CORTEX scores memories on recall — the six-weight hybrid SQL used by REST and MCP, CA3 pattern-completion blending, token-budget recall, and the deliberate write asymmetries between transports.
tags: [search, recall, scoring, ca3, hybrid, retrieval]
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
sources:
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
  - id: openwiki-source-b0fb63978e9187d6cb16d827
    resource: repo://src/api/recall.ts
  - id: openwiki-source-e5a6338a92aa6c5791230c17
    resource: repo://src/api/search.ts
  - id: openwiki-source-910f681f09aca9e179110e97
    resource: repo://src/hippocampus/ca3-pattern-completion.ts
  - id: openwiki-source-c07c8997543bf1c082ac701c
    resource: repo://src/mcp/http-server.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
  - id: openwiki-source-8a777d9f703caef5db943b21
    resource: repo://src/reconsolidation/index.ts
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
---

# Hybrid Search, Recall and Pattern Completion

This page answers: how is "relevant right now" computed, which surfaces blend CA3 pattern completion, what writes does a search perform as a side effect, and where do the search implementations differ subtly?

## The hybrid score actually in force

Every live search path computes one SQL expression over `memory_nodes` filtered by `agent_id`, `status='active'`, and non-null embedding. The weights in current code (both `src/api/search.ts` and `runHybridSearch` in `src/mcp/server.ts`) are:

```
score = 0.45 * cosine_similarity      (1 - embedding <=> query::vector)
      + 0.18 * text_match             (1.0 if content ILIKE %query%)
      + 0.12 * recency                (EXP(-0.023 * age_days), ≈30-day half-life)
      + 0.10 * norm_resonance         (resonance_score / 10, capped at 1)
      + 0.05 * priority_boost         (P0=1.0, P1=0.8, P2=0.5, P3=0.3, P4=0.1)
      + 0.10 * emotional_boost        (emotional_valence.recall_boost, LEFT JOINed)
```

> **Documentation drift:** `README.md` documents a five-factor formula `0.50/0.20/0.15/0.10/0.05` with no emotional term. That is stale — the code above is current and controls. The in-code doc-comment in `src/api/search.ts` repeats the stale README weights while its own SQL uses the six-weight version.

The emotional term is always live (not a `--verbose` addition as the README suggests): it comes from the `emotional_valence.recall_boost` join, so emotionally salient memories outrank neutral ones at equal similarity.

## Two hybrid SQL variants (the recall fork is gone)

There are two scoring implementations, and the MCP side has a single source:

1. **REST `hybridSearch`** (`src/api/search.ts`) — its own copy of the SQL with full breakdown columns, then CA3 blending, access-count telemetry, and `markLabile()`.
2. **MCP `runHybridSearch`** (`src/mcp/server.ts`) — the single scoring source for **all three** curated read tools: `cortex_search`, `cortex_prompt_context`, and (since the 2026-11-06 reconciliation) `cortex_recall`, whose older divergent inline copy — missing the explicit `WHEN 4` priority branch and temporal columns — was deleted. `runHybridSearch` performs **no writes at all**.

> Historical note: until 2026-11-06 `cortex_recall` carried a third near-copy of the scoring SQL with a subtly different priority `CASE`. That maintenance fork no longer exists; changes to hybrid scoring now touch exactly two places (REST + shared), and the REST doc-comment's stale weights remain the third thing to update.

The HTTP read-only surface reuses `runHybridSearch` via the `registerTools(server, { only })` allowlist, so the four remote tools share the single variant's scoring exactly.

## CA3 pattern completion (recall-time only, REST path)

`patternComplete(agentId, queryEmbedding, limit)` in `src/hippocampus/ca3-pattern-completion.ts`:

1. Encodes the query through the Dentate Gyrus (`dgEncode`).
2. Finds the initial activation set (top 20) by sparse overlap with stored `hippocampal_codes`.
3. Runs 2 recurrent iterations spreading activation through the synapse graph (`RECURRENT_BETA = 0.3`, only edges ≥ 0.15 strength propagate), pulling in strongly connected (strength > 0.5) neighbors outside the initial set.

In REST search, CA3 results are **blended, not gated**: `final = hybrid_score + 0.3 * ca3_activation`, then the list is re-sorted and truncated to `limit`. CA3 is additive and best-effort — the call is wrapped so that failure (e.g., no hippocampal codes yet) leaves pure hybrid results intact.

The MCP `cortex_search`/`cortex_recall`/`cortex_prompt_context` paths do **not** run CA3 today, even though README claims a pattern-completion boost in verbose mode. Verbose mode only adds temporal/priority/resonance detail lines.

## Side effects of a search (asymmetry by transport)

A search is not side-effect-free, and the asymmetry is deliberate:

| Path | access_count telemetry | markLabile (reconsolidation window) |
|---|---|---|
| REST `hybridSearch` | best-effort, try/catch, non-fatal | **critical — intentionally unwrapped** |
| MCP stdio `cortex_search` | best-effort, non-fatal | not called |
| MCP HTTP subset / `cortex_prompt_context` / `cortex_recall` | none | none |

The code records the rationale: silent `markLabile` failure "caused the 7+ day procedural memory stall in April 2026", so a `markLabile` error is meant to be loud, not swallowed with the telemetry. Restricted (HTTP-allowlisted) calls never update counters — telemetry writes would make a read-only remote surface mutate state.

Both telemetry and lability updates use the `sql.raw` explicit `ARRAY[...]::int[]` literal pattern because drizzle-orm serializes JS number arrays as composite `ROW(...)` types that Postgres refuses to cast to `int[]` (see `drizzle-array-cast.test.ts`).

## Token-budget recall

`POST /api/v1/recall` and `cortex_recall` implement the same greedy contract. After the 2026-11-06 fix the MCP tool feeds from `runHybridSearch`; the budget-assembly loop still exists as its own copy in each path:

- Fetch the top **50** hybrid candidates, independent of budget.
- Reserve 80% of `token_budget` (default 4000) for memories; the remainder for up to 5 recent `cognitive_artifacts`.
- Append blocks in score order via `countTokens` (gpt-tokenizer) until the budget fills.
- A memory scoring above **0.6** that doesn't fit gets one truncation attempt (`content.slice(0, 400)` + "…") if it then fits.

`prompt-context.ts`'s digest loop mirrors this budget-down behavior, and the digest path validates token counts before any memory access (negative/fractional budgets are rejected outright).

## What this does not prove

- The weights are design choices tuned against LongMemEval/LoCoMo runs (BENCHMARKS.md claims zero per-question patches); the benchmark numbers are project-published artifacts, not locally re-verified by this wiki.
- Hybrid search is text-similarity + heuristics; nothing here proves semantic *understanding* of a query.

Related: Hippocampal Encoding · REST API Surface · HTTP MCP Endpoint · Known Limitations and Documentation Drift.
