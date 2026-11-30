---
type: subsystem
title: Emotional Valence Layer
description: CORTEX's six-dimensional emotional tagging of memories — a zero-API lexicon analyzer producing valence/arousal/dominance/certainty/relevance/urgency plus derived intensity, decay resistance and recall boost that directly steer hybrid ranking and dream pruning.
tags: [emotion, valence, salience, lexicon, pruning-protection, recall-boost]
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T03:25:06.240Z
sources:
  - id: openwiki-source-5de3cbf0a96792f90b731128
    resource: repo://benchmarks/cogbench/results.json
  - id: openwiki-source-b02fed18f8a89880ecf2f5c9
    resource: repo://scripts/backfill-valence.ts
  - id: openwiki-source-e5a6338a92aa6c5791230c17
    resource: repo://src/api/search.ts
  - id: openwiki-source-5b84bd23166999666c4b830d
    resource: repo://src/db/schema.ts
  - id: openwiki-source-d760c3b96ceab0963ab76a3f
    resource: repo://src/dream/dream-cycle.ts
  - id: openwiki-source-f4d7f47da4d1ce3c00f6eb5e
    resource: repo://src/ingestion/ingest-markdown.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
  - id: openwiki-source-2dd91355ccc8ed9d2d78c464
    resource: repo://src/valence/analyzer.ts
generated: { by: "qoder", at: "2026-11-06T03:25:06.240Z" }
---

# Emotional Valence Layer

This page answers: how a memory gets its "what matters" tag, how emotional salience changes retrieval and pruning outcomes, and what the analyzer is *not* (no model, no nuance).

## Contract

Every ingested memory gets exactly one `emotional_valence` row (`memory_id` UNIQUE, `src/db/schema.ts`) with six base dimensions and four derived fields. The layer's promise — "emotionally charged memories resist forgetting and get boosted during recall" — is implemented through exactly two consumers: `recall_boost` in hybrid scoring and `decay_resistance` in dream pruning.

## Producer: `analyzeValence()` — lexicon, not learning

`src/valence/analyzer.ts` is explicitly "Phase 1": pure case-insensitive substring counting over seven hardcoded lexicons, **<1 ms, zero API calls**, deliberately embedded in the ingest path. For each of valence/arousal/dominance/certainty it counts positive-set minus negative-set hits, divides by text length in hundreds of words (density normalization), scales (×0.3 valence/dominance, ×0.4 arousal/certainty) and clamps to −1..1. Relevance starts at 0.2 and adds 0.15 per hit of a `RELEVANCE_CORE` business lexicon ("cortex", "client", "revenue", "decision", "contract", …); urgency adds 0.25 per deadline-word hit, both capped at 1.

`computeSalience(vector)` then derives:
- **intensity** — RMS (L2/√6) of the six dimensions;
- **decay_resistance** — `0.2·|valence| + 0.15·|arousal| + 0.3·relevance + 0.2·urgency + 0.15·intensity`, capped 1;
- **recall_boost** — `0.25·|valence| + 0.2·|arousal| + 0.3·relevance + 0.15·urgency + 0.1·|dominance|`, capped 1;
- **dominant_dimension** — argmax over absolute dimensions.

Both derived scores weight **sign-insensitive** emotion (bad news sticks as well as good) and lean hardest on `relevance` (0.3 in each) — which the lexicon equates with business-keyword density.

## Where it changes behavior

- **Retrieval**: hybrid SQL LEFT JOINs the table and adds `0.10 · COALESCE(recall_boost, 0)` to every score (`src/api/search.ts`, `src/mcp/server.ts`). A max-boost memory gains 0.10 — meaningful against 0.45 cosine but never overwhelming it.
- **Dream pruning**: Tier-1 delete excludes memories with `decay_resistance > 0.5`; Tier-2 archive excludes `> 0.4` (`src/dream/dream-cycle.ts` phasePruning) — in addition to the absolute P0/P1 protection. Emotion is a *shield*, never a boost, in the sleep path.
- **Ingest writes**: REST `ingestFile` and MCP `cortex_ingest` both call `analyzeValence` and insert the row per chunk (`src/ingestion/ingest-markdown.ts`, `src/mcp/server.ts`).

## Honest limitations

1. **Lexicon ≠ affect**: substring counting means "not a disaster" reads as negative, and English-only word lists miss paraphrase, code content, and any language the corpora aren't written in. The header itself budgets this at "handles 80% of cases"; the promised Phase-2 LLM analysis is not implemented.
2. **The efficacy caveat**: CogBench measures emotional-recall advantage at **58% (4/8 scenarios)** — the project's own benchmark says this layer's end-to-end benefit is only partially demonstrated.
3. **Coverage gaps**: memories ingested before the layer existed have no row (LEFT JOIN → boost 0, no protection) until `scripts/backfill-valence.ts [--agent] [--batch 500] [--dry-run]` runs it over exactly those rows, using the same zero-API analyzer.

Related: The Memory Pipeline · Hybrid Search and Recall · Dream Cycle · Known Limitations and Documentation Drift.
