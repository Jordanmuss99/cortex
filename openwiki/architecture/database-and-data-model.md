---
type: "Reference"
title: "Database Schema and Data Model"
openwiki_generated: true
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T03:25:06.240Z
sources:
  - id: openwiki-source-e5a6338a92aa6c5791230c17
    resource: repo://src/api/search.ts
  - id: openwiki-source-efbedc71e4dbe94fd1c4d3b3
    resource: repo://src/db/index.ts
  - id: openwiki-source-5b84bd23166999666c4b830d
    resource: repo://src/db/schema.ts
  - id: openwiki-source-862cdab7e216a2bf61f6137c
    resource: repo://src/ingestion/embeddings.ts
generated: { by: "qoder", at: "2026-11-06T03:25:06.240Z" }
---


# Database Schema and Data Model

This page answers: where does authoritative memory state live, which tables and columns carry semantics, how does the same code run on postgres-js and Neon serverless, and how are multiple agents isolated in one database?

The database is the single authority for all memory state. Every process surface (REST API, stdio MCP, HTTP MCP, watcher, dream CLI) reads and writes the same PostgreSQL database through one shared Drizzle module (`src/db/index.ts`, `src/db/schema.ts`).

## Connection and the Neon-compatibility shim

`src/db/index.ts` creates one `postgres` client from `DATABASE_URL`. If the URL contains `neon.tech` it forces `ssl: "require"`. The exported `db` object wraps Drizzle's `execute()` with a runtime shim that adds `.rows` and `.rowCount` to every result:

- postgres-js returns a RowList (array-like, no `.rows`).
- The Neon HTTP driver returns `{ rows, rowCount }`.
- The shim normalizes both, so the whole codebase can use `result.rows` unchanged on either driver.

Consequence: any query must be written so its result can be read via `.rows`, and raw `db.execute(sql\`...\`)` is the dominant query style for scoring SQL. This shim is also what makes serverless (Vercel + Neon) hosting a supported path rather than a hack.

## The custom pgvector type

`schema.ts` defines a Drizzle `customType` named `vector` with `dataType() => "vector(1024)"`, serializing number arrays to `[v1,v2,...]` strings and parsing them back. **1024 dimensions is a hard cross-layer contract**: the embedding engine (`src/ingestion/embeddings.ts`) pins `EMBEDDING_DIM = 1024` for both providers (Ollama `mxbai-embed-large`, Voyage `voyage-3`), the DG sparse encoder expects exactly 1024-dim input and throws otherwise, and HNSW indexes in the startup migration target `vector_cosine_ops` columns. Changing providers with a different dimension would require schema, encoder, and index changes together.

## Tables by cognitive layer

Twelve tables are declared in `src/db/schema.ts` (a thirteenth, `hippocampal_codes`, is also created as raw SQL in `initDatabase()` — see Migrations and Operational Scripts).

**Identity layer**
- `agents` — multi-agent isolation root. `external_id` (varchar 64) is NOT NULL UNIQUE; every other table references `agents.id`. Agent namespaces are separate from canonical project labels (see Multi-Agent Isolation).

**Episodic layer**
- `memory_nodes` — the core fact table. Semantically loaded columns:
  - `embedding vector(1024)` — Voyage/Ollama dense code;
  - `priority` 0–4 (P0 critical … P4 ephemeral, default 2) — drives scoring boost and pruning protection;
  - `resonance_score` real (default 5.0) — Ebbinghaus-style strength, rewritten each dream cycle;
  - `access_count`, `last_accessed_at` — recall telemetry (updated only on unrestricted surfaces);
  - `last_recalled_at` — the reconsolidation lability marker (see Temporal Validity);
  - `valid_from` / `valid_until` / `superseded_by` — when the fact was true and what replaced it;
  - `status` ∈ `active | archived | compressed | deleted` — the dream-prune lifecycle; only `active` rows are searched;
  - `entities`, `semantic_tags` text arrays with GIN indexes;
  - `novelty_score` — written by CA1 at ingest (added by the startup migration, not in the Drizzle definition).
- `memory_synapses` — associative edges between two `memory_nodes` (`memory_a`, `memory_b`, cascade on delete). `connection_type` ∈ `causal | temporal | semantic | entity_shared`; `connection_strength`, `activation_count`, `decay_rate`, `last_activated_at`. A unique index on `(memory_a, memory_b, connection_type)` makes each typed edge single-row, so repeated activation strengthens rather than duplicates.

**Hippocampal layer**
- `hippocampal_codes` — one DG sparse representation per memory (`memory_id` is UNIQUE, cascade FK): `sparse_indices` integer[], `sparse_values` real[], `sparse_dim` default 4096, plus `novelty_score`. GIN index on `sparse_indices` supports CA3 overlap queries.

**Emotional layer**
- `emotional_valence` — one row per memory (`memory_id` UNIQUE): six dimensions (`valence`, `arousal`, `dominance`, `certainty` in −1..1; `relevance` 0..1 default 0.3; `urgency` 0..1) plus derived `intensity`, and the two fields retrieval and pruning actually consume: `decay_resistance` and `recall_boost`.

**Procedural layer**
- `procedural_memories` — skills/workflows/patterns/preferences/heuristics with `proficiency` (novice→expert), `execution_count`, `success_count`, `success_rate`, `version`, own 1024-dim embedding, and `source_memory_ids` linking back to episodic origins.

**Meta-cognitive layers**
- `cognitive_artifacts` — typed JSONB records: `decision | learning | correction | insight` (reconsolidation writes the replaced content here as the audit trail).
- `dream_cycle_logs` — per-cycle `cycle_type`, JSONB `stats`, `insights_discovered`, start/completion timestamps.
- `self_diagnostics` — proprioception output: `drift_score`, `drift_details`, `alerts`, `overall_health` ∈ `healthy | degraded | critical`.
- `agent_state_logs` — agent journal: `energy_state`, `confidence`, `memory_quality`, `concerns`.
- `principal_state` — empathic model of the human: `energy`, `stress`, `focus_state`, `adhd_state`, `confidence_score`.
- `background_threads` — autonomous cognition: `thread_type` ∈ `strategic | operational | relational`, `status` machine, JSONB `findings` with default `{insights: [], actions: [], questions: []}`.
- `relationship_graph` — social memory, unique per `(agent_id, person_name)`: relationship type, contact cadence, importance, JSONB personality/open-items.

## Indexing strategy

Beyond per-column indexes, the startup migrations add the performance-critical ones: HNSW on `memory_nodes.embedding` (`m=16, ef_construction=64`), composite `(agent_id, status, priority)` for the common filter triple, `(agent_id, resonance_score) WHERE status='active'` for dream queries, and synapse `(memory_a|memory_b, connection_strength)` composites for CA3 traversal and pruning.

## Invariants worth remembering

- Every memory read path filters `agent_id = ? AND status = 'active'` — agent isolation and archive status are enforced at query level, not by separate databases.
- `hippocampal_codes.memory_id` unique: pattern separation keeps exactly one sparse code per memory; reconsolidation must re-encode into the same slot.
- Synapse rows cascade-delete with their memories; consolidation and dream phases rely on this to avoid orphan edges.
- `last_recalled_at` (lability) is distinct from `last_accessed_at` (telemetry): the HTTP read-only surface updates neither.

Related pages: Multi-Agent Isolation and Identity · Temporal Validity Model · Migrations and Operational Scripts.
