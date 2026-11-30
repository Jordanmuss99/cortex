---
type: subsystem
title: Dream Cycle
description: CORTEX's five-phase synthetic sleep — Ebbinghaus resonance re-scoring, adaptive percentile pruning with emotional and priority safety floors, LLM cluster consolidation, dense+sparse free association, and synthesis — with exact constants, trigger paths, and honest efficacy status.
tags: [dream-cycle, consolidation, pruning, ebbinghaus, rem, sws, background-maintenance]
sources:
  - id: openwiki-source-5de3cbf0a96792f90b731128
    resource: repo://benchmarks/cogbench/results.json
  - id: openwiki-source-564c54d14c868b56e7146383
    resource: repo://src/api/dream.ts
  - id: openwiki-source-d760c3b96ceab0963ab76a3f
    resource: repo://src/dream/dream-cycle.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# Dream Cycle

This page answers: what nightly maintenance actually does to memory rows, with which thresholds and protections, how it is triggered, and what "your agent wakes up smarter" is and is not proven to mean.

Single implementation: `runDreamCycle(agentId, cycleType)` in `src/dream/dream-cycle.ts` (831 lines), used by all three triggers. It opens by inserting a `dream_cycle_logs` row and closes by writing `stats` + `insightsDiscovered` back — including on failure, where the error is captured into the stats JSON and the cycle still returns (the REST wrapper only 500s if even that path throws).

## Cycle types (code controls over README)

`runDreamCycle` accepts `full` (SWS+REM), `sws_only`, `rem_only`, `resonance_only`, `pruning_only`, `consolidation_only` — and since 2026-11-06 **both reachable surfaces match the engine**: the MCP tool enum lists all six, and REST `POST /api/v1/dream` validates `cycleType` against the same set (400 on anything else; previously it passed garbage through into a silently-partial cycle). README's "full, SWS-only, REM-only, pruning-only" phrasing is now accurate coverage of a subset.

## SWS phases — maintenance

**Phase 1 · Resonance Analysis** — one UPDATE over all active memories recomputes `resonance_score` from six weighted terms: stability-adjusted Ebbinghaus decay `exp(-0.023·days / (1 + 0.3·ln(access+1) + 0.2·connectivity))` ×0.15, log access frequency ×0.2, synapse-strength connectivity (`Σstrength/5` capped 1) ×0.25, priority weight (P0 1.0 … P4 0.1) ×0.2, access feedback ×0.1, and novelty ×0.1 — times 10. Frequently touched, well-connected memories decay slower; this is the number everything else thresholds on.

**Phase 2 · Adaptive Pruning** — thresholds come from the agent's own distribution, computed over eligible rows only (`priority > 1`): `PERCENTILE_CONT` P5 and P15, floored at **delete ≤ 2.0, archive ≤ 4.0** so a skewed-high distribution can't authorize catastrophic pruning.
- Tier 1 DELETE (`status='deleted'`, rows survive): resonance < P5 **and** age > 30d **and** `decay_resistance ≤ 0.5`.
- Tier 2 ARCHIVE: resonance < P15 **and** age > 14d **and** `decay_resistance ≤ 0.4`.
- P0/P1 never pruned (excluded from percentile and both tiers); emotionally salient protected via `NOT EXISTS` on valence.
- Tier 3: all agent synapses ×= `(1 − decay_rate)`, then strength < 0.1 **hard-deleted**.
- Tier 4: `source_type='observation'` (screen captures) deleted at > 7 days — ephemeral by design.

**Phase 3 · Consolidation** — takes up to 300 active memories with resonance ≥ 5.0, builds a graph over synapses stronger than 0.3 (batched 50-in queries), finds connected components via **union-find**, keeps clusters of ≥ 3 (capped at 50 members). Per cluster: an **LLM abstractive summary** ("1–2 sentences of actual insight… do not list entities", 150 tokens, temp 0.3) with automatic extractive fallback when the LLM is unavailable; stored as a `cognitive_artifacts` `insight` row `{type:"consolidation", summary, memberIds, entities, tags, avgResonance}` at cluster-average resonance; intra-cluster synapses strengthened +0.2 (capped 1.0) with activation bumped.

## REM phases — association

**Phase 4 · Free Association** — random 50 active nodes, up to 200 sampled pairs: dense cosine in the **0.6–0.85 "novel" band** (below = unrelated, above = already associated) with no existing semantic edge ⇒ weak semantic synapse (strength `0.2+(sim−0.6)·0.4`, decay 0.02). Then a sparse pass (non-fatal): 30 random DG-coded memories, neighbors-within-5 pairs, sparse overlap 0.15–0.45 ⇒ structural-similar-but-semantically-distant synapse (`0.15+overlap·0.3`). First three discoveries become logged insights.

**Phase 5 · Synthesis** — `phaseSynthesis(agentId, hours=24)` (also exported for the `cortex_synthesize` tool): finds synapses created in the window with strength 0.2–0.4 whose endpoints have **different `source` values**, identifies shared entities as the "common thread," and writes a `synthesis` cognitive artifact per pair (marked `actionable` when entities overlap, resonance 5.0).

## Triggers and cadence

| Trigger | Path |
|---|---|
| Nightly/unattended | `npm run dream [agent] [cycle]` — one-shot CLI, exit 1 on unknown agent (no provisioning), designed for cron/scheduled tasks |
| Agent-initiated | `cortex_dream` MCP tool (full six-type enum) |
| Programmatic | `POST /api/v1/dream {agentId, cycleType}` — 404 on unknown agent, 400 on invalid cycleType |

## Honest status

- The **mechanism** is fully source-grounded above. The **compounding claim** is not settled: the project's own CogBench scores "Compounding Intelligence" (retrieval improvement after consolidation) at **44%** mean and "Emotional Recall" at 58% — the two weakest of seven tasks (`benchmarks/cogbench/results.json`). "Runs nightly, wakes up smarter" is direction supported by the pruning/consolidation machinery but *partially demonstrated* at the outcome level.
- README's production narrative (6+ months of nightly dreams, 0.00 drift) is operator-reported, unverifiable in-tree.
- `dream_cycle_logs.cycle_type`'s schema comment lists only `full/resonance_only/pruning_only/consolidation_only` — it omits the engine's `sws_only`/`rem_only`, and nothing validates the column, so logs can contain values the comment doesn't enumerate.

Related: Emotional Valence Layer · Hippocampal Encoding · Runtime Surfaces · Benchmarks and Paper Artifacts · Known Limitations and Documentation Drift.
