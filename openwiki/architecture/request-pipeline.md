---
type: architecture
title: The Memory Pipeline — Ingest to Recall
description: End-to-end flow of one memory through CORTEX — chunking, embedding, entity extraction, hippocampal encoding, valence analysis, synapse formation, storage — and the recall path back out, with each step's real symbol and failure semantics.
tags: [ingestion, pipeline, embeddings, synapses, data-flow, hippocampus]
sources:
  - id: openwiki-source-5b84bd23166999666c4b830d
    resource: repo://src/db/schema.ts
  - id: openwiki-source-ff04bca5b634ea837210df4a
    resource: repo://src/hippocampus/ca1-novelty.ts
  - id: openwiki-source-173d433eade6183536aa33b7
    resource: repo://src/ingestion/chunker.ts
  - id: openwiki-source-862cdab7e216a2bf61f6137c
    resource: repo://src/ingestion/embeddings.ts
  - id: openwiki-source-d05c7a73ef5dbd3db05c3c57
    resource: repo://src/ingestion/entities.ts
  - id: openwiki-source-5f7976a4830aa3e4e7371978
    resource: repo://src/ingestion/ingest-limitless.ts
  - id: openwiki-source-f4d7f47da4d1ce3c00f6eb5e
    resource: repo://src/ingestion/ingest-markdown.ts
  - id: openwiki-source-fe087cf9c358cf14f52c296e
    resource: repo://src/ingestion/ingest-telegram.ts
  - id: openwiki-source-fcb5fd9899823111f4452ab7
    resource: repo://src/ingestion/surprise-gating.ts
  - id: openwiki-source-530909716d89b4407a4ede18
    resource: repo://src/ingestion/synapse-formation.ts
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# The Memory Pipeline — Ingest to Recall

This page answers: what exactly happens between "a chunk of text arrives" and "an agent retrieves it months later," which step writes which table, and where each step can fail silently versus loudly.

## Source of truth per stage

The canonical pipeline is `ingestFile()` in `src/ingestion/ingest-markdown.ts`, reused by the `cortex_ingest_file`/`cortex_ingest_corpus` MCP tools and the file watcher's markdown path. `POST /api/v1/ingest` and the `cortex_ingest` tool run the **same stages as a separate inline copy** (adding caller-provided entities/tags merged with auto-extracted ones; `cortex_ingest` was aligned to this pipeline in commit `b7ffd5b`). The watcher's **telegram and limitless paths (`ingestTelegramFile`, `ingestLimitlessFile`) were aligned to the same cognitive pipeline on 2026-11-06** — they previously stored bare rows (no sparse code, no valence, hardcoded resonance 3.0), which is what the backfill scripts were written for; they now run `hippocampalEncode` (base priority P3, CA1-adjusted on top), write `hippocampal_codes` + `novelty_score`, and attach the 6-D valence row. Legacy transcript memories ingested before that date still need the one-off backfills.

```
text → chunkText → extractEntities/extractSemanticTags → embedTexts
     → hippocampalEncode (dgEncode + computeNovelty) → INSERT memory_nodes
     → INSERT hippocampal_codes → analyzeValence → INSERT emotional_valence
     → formSynapses
```

## Stage by stage

**1. Dedup by source path.** Before anything, existing rows with the same `(agent_id, source)` are **deleted** and re-ingested — file re-ingestion is replace, not append (cascade removes their synapses too).

**2. Priority inference.** `inferPriority(filePath)` assigns from path/name alone: `MEMORY.md`, `STANDING-ORDERS.md`, `SOUL.md`, `AGENTS.md` → P0; `USER.md` or `YYYY-MM-DD.md` dailies → P1; `enhancement*` or `/logs/` → P2; `/telegram/` or `/limitless/` → P3; default P2. A caller-supplied `priority` overrides it.

**3. Chunking.** `chunkText()` (gpt-tokenizer cl100k) produces 256-token chunks with 25-token overlap — reduced from 512 to stay inside the mxbai-embed-large context limit. `countTokens()` is the same tokenizer used later by every budget computation, so chunk-time and recall-time token math agree.

**4. Entities and tags.** `extractEntities()` runs fast mode always: substring match against a hardcoded `KNOWN_ENTITIES` alias map in `src/ingestion/entities.ts` plus a capitalized-phrase proper-noun regex. Setting `CORTEX_LLM_ENTITIES=true` supplements with LLM semantic NER (~$0.001/ingest). `extractSemanticTags()` produces the GIN-indexed tags. The known-entity list is checked into source and contains personal/project aliases — entity coverage is a config-by-editing-code situation.

**5. Embedding.** `embedTexts()` batches (32/batch) through Voyage-3 or Ollama `mxbai-embed-large`, both 1024-dim, with exponential-backoff retries (3 attempts) for transient socket/5xx failures.

**6. Hippocampal encoding.** Per chunk, `hippocampalEncode(agentId, embedding, filePriority)` (`src/hippocampus/index.ts`):
- `dgEncode` — deterministic random projection 1024→4096, ReLU, k-WTA top 5% (~204 active), L2-normalized. Pure math, ~1–5 ms.
- `computeNovelty` — CA1 comparator: top-5 dense neighbors form the network's "prediction"; mismatch is measured in dense (0.6 weight) and sparse (0.4) space, with sparse gating that *dampens* novelty when the pattern was recognized and a ×1.3 *boost* when dense mismatch > 0.7 and sparse overlap < 0.1 (possible contradiction). Output adjusts the stored priority (novel → elevate one level) and resonance (novel ×1.6, redundant ×0.6, empty-store ×1.3).

**7. Store.** INSERT into `memory_nodes` with the *adjusted* priority/resonance, then the raw `novelty_score` is written by a follow-up UPDATE, and the sparse code lands in `hippocampal_codes` (one per memory, unique FK).

**8. Valence.** `analyzeValence(chunk)` computes the 6-D vector plus derived salience (`intensity`, `decayResistance`, `recallBoost`, `dominantDimension`) into `emotional_valence`.

**9. Synapses.** After all chunks are stored, `formSynapses(agentId, insertedIds)` (`src/ingestion/synapse-formation.ts`) creates three edge kinds, all deduplicated by the `(memory_a, memory_b, connection_type)` unique index via `onConflictDoUpdate`:
- **semantic** — pgvector cosine > 0.85 against existing active memories (top 10 per node); strength = similarity (kept via `GREATEST` on conflict), decayRate 0.005.
- **entity_shared** — memories mentioning the same entity (top 20 per entity); fixed strength 0.6; conflict bumps `activation_count`.
- **temporal** — siblings from the same source file (limit 5); strength 0.4, fastest decay 0.02.
Node pairs are canonicalized `(min, max)` so edges are undirected. Semantic per-node failures are logged and skipped — synapse formation degrades rather than aborts the ingest.

## Recall side

Retrieved memories re-enter the same structures from the other direction: hybrid SQL scores against `embedding`, `emotional_valence.recall_boost`, resonance and recency (see Hybrid Search); REST search additionally runs CA3 `patternComplete` over `hippocampal_codes` + synapses, updates access telemetry best-effort, and calls `markLabile()` **unwrapped** — the recorded April 2026 incident showed silent lability failure is worse than a loud one. Recall feeds token-budget assembly (`countTokens` again) back to the agent. `surprise-gating.ts` (`computeSurpriseGating`) is the superseded 24h-window predecessor of CA1 novelty, kept in-tree; the active ingest path uses `computeNovelty`.

## Corpus and CLI

`ingestCorpus()` ingests core files (`MEMORY.md`, `STANDING-ORDERS.md`, `AGENTS.md`, `SOUL.md`, `USER.md`, `TOOLS.md`) first, then walks `memory/`, `logs/`, `context/telegram/`, `context/limitless/*` under `CORTEX_WORKSPACE`, skipping already-covered core paths. Running the module directly (`npm run ingest`) provisions the agent then ingests the whole corpus.

## Where state ends up

One 256-token chunk produces: 1 `memory_nodes` row (embedding, priority, resonance, novelty), 1 `hippocampal_codes` row, 1 `emotional_valence` row, and 0–35 `memory_synapses` rows. Nothing is authoritative anywhere else — the filesystem workspace is an *input*, and the OmO local notes store is a different project's system entirely (see AgentBridge Boundary).

Related: The Memory Pipeline's scoring sibling page Hybrid Search and Recall · Hippocampal Encoding · Emotional Valence Layer · Runtime Surfaces.
