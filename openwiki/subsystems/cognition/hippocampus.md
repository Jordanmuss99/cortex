---
type: subsystem
title: Hippocampal Encoding — DG, CA1, CA3
description: CORTEX's digital hippocampus — deterministic Dentate Gyrus sparse pattern separation, CA1 predictive-coding novelty gating at encode time, and CA3 autoassociative pattern completion at recall time, including the 2026-04 defects that had silently disabled CA3.
tags: [hippocampus, dentate-gyrus, ca1, ca3, pattern-separation, novelty, pattern-completion]
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T03:25:06.240Z
sources:
  - id: openwiki-source-8514a8769f5c2a990854d1ab
    resource: repo://scripts/backfill-hippocampal.ts
  - id: openwiki-source-1aa5b38a9925b1a02baacb12
    resource: repo://src/__tests__/dentate-gyrus.test.ts
  - id: openwiki-source-e5a6338a92aa6c5791230c17
    resource: repo://src/api/search.ts
  - id: openwiki-source-ff04bca5b634ea837210df4a
    resource: repo://src/hippocampus/ca1-novelty.ts
  - id: openwiki-source-910f681f09aca9e179110e97
    resource: repo://src/hippocampus/ca3-pattern-completion.ts
  - id: openwiki-source-475ba13f80b5da1b1cbed1c3
    resource: repo://src/hippocampus/dentate-gyrus.ts
  - id: openwiki-source-57d67a0b42cbbc208f0a61d0
    resource: repo://src/hippocampus/index.ts
  - id: openwiki-source-fcb5fd9899823111f4452ab7
    resource: repo://src/ingestion/surprise-gating.ts
generated: { by: "qoder", at: "2026-11-06T03:25:06.240Z" }
---

# Hippocampal Encoding — DG, CA1, CA3

This page answers: where the three hippocampal mechanisms run (encode vs recall), with what constants and guarantees, what each one changes in storage or ranking, and why CA3 results before April 2026 should not be trusted.

Division of labor (`src/hippocampus/index.ts`): **DG** and **CA1** run inside `hippocampalEncode()` at ingest (and reconsolidation); **CA3** runs only at query time via `patternComplete()`. Added latency at encode is ~2–10 ms against a ~200–500 ms embedding call.

## DG — `dgEncode` (pattern separation)

Dense 1024-dim → sparse 4096-dim, four steps, all pure math:

1. **Random projection** through a deterministic 1024×4096 `Float32Array` — Mulberry32 PRNG seeded `314159265`, Box-Muller to N(0, 1/√1024), lazily built once per process (~16 MB). Same seed ⇒ identical matrix everywhere; this is why codes computed months apart remain comparable, and it throws on any non-1024-dim input.
2. **ReLU** (non-negative activations), 3. **k-Winners-Take-All** keeping the top **5%** (~204 of 4096), matching biological DG sparsity, 4. **L2-normalize** so dot product = cosine.

`sparseOverlap(a,b)` scores two codes by index-matched value dot product with a `sqrt(min/max support-size)` asymmetry correction, so equal-K codes give exact cosine and `sparseOverlap(v,v) === 1.0`; `sparseJaccard` gives index-set overlap independent of magnitudes. Effect: two inputs at 0.9 dense cosine activate partially *disjoint* 204-neuron sets — the "every Tuesday meeting looks the same" defense. `DG_CONFIG` exports all constants for tests.

**Tests** (`src/__tests__/dentate-gyrus.test.ts`): dimension, L2 normalization, determinism, wrong-dim rejection, 5% sparsity, ReLU non-negativity, overlap identity/symmetry/monotonicity, Jaccard identity.

## CA1 — `computeNovelty` (predictive-coding comparator)

At encode, per chunk (`src/hippocampus/ca1-novelty.ts`): fetch the agent's **top-5 dense neighbors across all time**, weight-average their embeddings into the network's *prediction*, then measure mismatch 0.6·dense + 0.4·sparse (the prediction centroid is itself DG-encoded for the sparse comparison). Two corrections on the raw blend:

- **Sparse gating** — if sparse overlap with the prediction exceeds 0.5 while dense mismatch is moderate (0.3–0.7), the pattern was *recognized*: novelty is damped by `0.4 + 0.6·(1−overlap)`. Incremental variation ≠ novelty.
- **Contradiction boost** — dense mismatch > 0.7 with sparse overlap < 0.1 multiplies novelty ×1.3 (capped 1.0).

Graded output drives storage: novelty > 0.7 → resonance ×1.6 and priority elevated one level; ≤ 0.3 → resonance ×0.6 (redundancy discount); empty store → novelty 0.8, resonance ×1.3, priority clamped to ≤ P1. Results land in `memory_nodes.novelty_score` and `hippocampal_codes.novelty_score`. It replaced the 24-hour-window `surprise-gating.ts`, still in-tree but off the active path.

## CA3 — `patternComplete` (autoassociative recall)

`src/hippocampus/ca3-pattern-completion.ts`, invoked only by REST `hybridSearch`:

1. DG-encode the query; find the top-20 initial activations by sparse overlap via a GIN-pre-filtered SQL CTE (`sparse_indices && query` then `SUM(LEAST(q.val, e.val))` overlap scoring in Postgres).
2. Load the induced synapse subgraph (edges ≥ 0.15 strength, symmetric adjacency).
3. **Two recurrent iterations**: activation = own score + Σ 0.3 · strength · neighbor-score; first iteration also *pulls in* never-activated neighbors above 0.5 strength, scoring them against the query.
4. Return ranked `{memoryId, activationScore, sparseOverlap, synapticBoost}`; search blends it as `+0.3 · activation`.

Hopfield-style: partial cues reconstruct full patterns through the connection graph rather than nearest-neighbor in vector space.

### ⚠ Historical validity warning (fixed 2026-04-10)

In-code postmortems record that until commits `3ca9bf7`/`1956dd0` era fixes, CA3 was **silently dead**: a CTE named `overlaps` collided with PostgreSQL's temporal predicate, and drizzle serialized the JS array parameters as composite `ROW(...)` that failed `::int[]` casting — `patternComplete`'s outer try/catch swallowed both into empty results, so the advertised "pattern completion boost" contributed nothing to any pre-fix benchmark or production recall. `loadSynapseGraph` had the same array-cast defect. Both now use explicit `sql.raw` ARRAY literals (the pattern `drizzle-array-cast.test.ts` guards). Any claim about CA3's contribution dated before 2026-04-10 needs re-measurement.

## Ops note

Memories ingested before the hippocampal build have no sparse codes, making them invisible to CA3 and unjudged by CA1 history: `scripts/backfill-hippocampal.ts [--agent arlo] [--batch 500] [--dry-run]` DG-encodes exactly those (`NOT EXISTS` on hippocampal_codes) and inserts codes with fresh novelty.

Related: The Memory Pipeline · Hybrid Search and Recall · Testing and Verification Evidence.
