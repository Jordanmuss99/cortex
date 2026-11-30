---
type: subsystem
title: Procedural Memory and Self-Awareness Phases
description: CORTEX's decay-resistant skill layer with proficiency progression, and the Phase 1-6 self-awareness subsystems — proprioception, empathy, background cognition threads, perception, social memory, metacognition — including which are environment-coupled or platform-limited rather than core.
tags: [procedural-memory, skills, proficiency, proprioception, empathy, background-threads, metacognition, perception]
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T03:25:06.240Z
sources:
  - id: openwiki-source-5de3cbf0a96792f90b731128
    resource: repo://benchmarks/cogbench/results.json
  - id: openwiki-source-9b2bd0b42b8b5f412a8ecb8f
    resource: repo://scripts/run-metacognition.ts
  - id: openwiki-source-cb0a68911c257d18fd3a2f18
    resource: repo://src/cognition/background-threads.ts
  - id: openwiki-source-5b84bd23166999666c4b830d
    resource: repo://src/db/schema.ts
  - id: openwiki-source-5b523fcba35b7b4e52bf587d
    resource: repo://src/empathy/state-model.ts
  - id: openwiki-source-81fbf0710e3da54b6c4afe92
    resource: repo://src/metacognition/audit.ts
  - id: openwiki-source-a011b03be2c4bb4786ae6119
    resource: repo://src/metacognition/reasoning.ts
  - id: openwiki-source-2a6065a8cdb79a940c3a20a8
    resource: repo://src/perception/screen-observer.ts
  - id: openwiki-source-e6c26e6f5f31e5dcc2ba282b
    resource: repo://src/procedural/index.ts
  - id: openwiki-source-96e5b80b1b611846d053f7cb
    resource: repo://src/proprioception/self-check.ts
generated: { by: "qoder", at: "2026-11-06T03:25:06.240Z" }
---

# Procedural Memory and Self-Awareness Phases

This page answers: how "knowing how" is stored apart from "knowing that," how skills level up, and which self-awareness features are general server capabilities versus operator-box-specific instrumentation.

## Procedural memory (`src/procedural/index.ts`, `procedural_memories` table)

Deliberately separate from episodic memory: **no time decay, no resonance scoring** — skills persist and strengthen through execution feedback, retrieved by task context rather than pure similarity.

- **`storeProcedural`** — embeds `"{name}. {trigger}. {description}. {steps}"` as one 1024-dim vector; starts `novice`, counts 0, `version 1`. Types: skill / workflow / pattern / preference / heuristic. `source_memory_ids` links back to episodic origins.
- **`retrieveProcedural`** — SQL ranks by **trigger match first** (`trigger_context ILIKE %first-80-chars-of-task%`), then cosine; labels each hit `trigger` / `semantic` (cosine > 0.7) / `domain`.
- **`recordExecution(id, success)`** — updates execution/success counts and rate, then evaluates the ladder: ≥20 execs & ≥90% ⇒ expert; ≥10 & ≥80% ⇒ proficient; ≥3 & ≥60% ⇒ competent. The candidate starts from the **stored** proficiency with only upgrade assignments, so proficiency is a one-way ratchet: a skill whose success rate later drops is never demoted by this code path.
- **`refineProcedural`** — merges updated fields, **re-embeds**, bumps `version`.

Surfaces: MCP `cortex_skill_store/retrieve/executed/refine` (README's `cortex_procedural_*` names are stale) and REST `/api/v1/procedural` (+ `/retrieve`, `/:id/execute`, `PATCH /:id`, GET list). CogBench's procedural-learning task scores **100%**.

## Self-awareness Phases 1–6 — status by coupling

These write to dedicated tables and are **MCP/CLI-only** (no REST routers except procedural); scheduled via `scripts/run-metacognition.ts`.

**Phase 1 · Proprioception** (`proprioception/`): `runSelfCheck` produces `self_diagnostics` rows — skills/cron/channels status, **drift score** (sycophancy flags, em-dash counts, unauthorized actions), alerts, health `healthy|degraded|critical`; `writeJournalEntry`/`cortex_journal` record agent energy/confidence/concerns to `agent_state_logs`. ⚠ **Environment-coupled**: it reads `~/.openclaw` (skills dir, `cron/jobs.json`, `openclaw.json`) — built for the operator's OpenClaw host, not a portable diagnostic. Its "0.00 drift" style outputs feed README claims that are unverifiable in-tree.

**Phase 2 · Empathy** (`empathy/state-model.ts`): `assessPrincipalState` infers the human's energy/stress/focus/ADHD state from **recent message patterns** into `principal_state`, returning communication guidance; `cortex_assess_state` / `cortex_state_history`. Heuristic inference, not a clinical claim.

**Phase 3 · Background threads** (`cognition/background-threads.ts`): three **deterministic** (no-LLM) reasoning queries over the DB — strategic (P0/P1 memories + recent decision artifacts → gaps/alignment), operational (cron/diagnostics; **no-ops without OpenClaw cron files**), relational (contact freshness; **no-ops until `relationship_graph` is seeded**) — persisting findings/nextAction into `background_threads` via `cortex_bg_thread` or the scheduled runner.

**Phase 4 · Perception** (`perception/screen-observer.ts`): `cortex_observe` shells out to the **macOS-only Peekaboo CLI** (`peekaboo list/image`), stores window/description observations as `source_type='observation'` memories (dream Tier-4 deletes them after 7 days). Every command failure returns `""` — silent degradation; non-macOS hosts get empty observations.

**Phase 5 · Social** (`social/relationships.ts`): `relationship_graph` CRUD — profile, cadence, importance, personality model, open items — via `cortex_relationship(s|_update)` + `addOpenItem`.

**Phase 6 · Metacognition** (`metacognition/`): `storeReasoningTrace` writes structured decision traces (options, rationale, confidence, reversibility, impacts) as `cognitive_artifacts` of type **`reasoning_trace`** — a fifth type beyond the `cortex_artifact` tool's enum (decision/learning/correction/insight) and the schema comment. `runWeeklyAudit` analyzes the week's traces for consistency, confidence calibration, bias indicators and SOUL.md/PRIME-CONTEXT.md alignment → recommendations; `cortex_monologue` records inner thoughts as artifacts. ⚠ Audit alignment checks read operator workspace files, same coupling caveat as self-check.

## Cross-cutting honesty

- **No automated tests** cover any Phase 1–6 module or the procedural layer (see Testing evidence) — behavior here is source-read, not regression-protected.
- README bundles these under "Self-Awareness (Phases 1-6)" as shipped capability; the accurate framing is: **implemented and wired into tools/tables, partially environment-locked** (Phases 1/3/4/6 depend on OpenClaw files, Peekaboo, or seeded data), with the general-purpose parts being the DB-backed journal/state/relationship/trace storage itself.

Related: stdio MCP Tool Surface · Dream Cycle · Decisions and Work Order · Known Limitations and Documentation Drift.
