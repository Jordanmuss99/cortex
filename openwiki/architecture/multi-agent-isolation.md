---
type: architecture
title: Multi-Agent Isolation and Identity
description: How CORTEX namespaces memories per agent via the agents table, why stdio auto-provisions agents but the restricted HTTP surface refuses unknown ones, and the project-vs-agent-vs-worktree identity rules from the ownership manifest.
tags: [agents, isolation, identity, namespaces, security-boundary, mcp]
sources:
  - id: openwiki-source-e9e973abbb9e8fcb9fc49311
    resource: repo://docs/cortex-decisions.md
  - id: openwiki-source-ba5a537f93bcd16a2423624f
    resource: repo://docs/cortex-ownership.md
  - id: openwiki-source-9761781f120af4100f8098e2
    resource: repo://src/__tests__/mcp-memory-boundary.test.ts
  - id: openwiki-source-e5a6338a92aa6c5791230c17
    resource: repo://src/api/search.ts
  - id: openwiki-source-5b84bd23166999666c4b830d
    resource: repo://src/db/schema.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# Multi-Agent Isolation and Identity

This page answers: who owns a memory row, how an `agent_id` string becomes a namespace, why remote and local surfaces treat unknown agents differently, and what the project decided about sharing identity across repos.

## Row-level namespaces

Every cognitive table carries `agent_id` referencing `agents(id)`, whose `external_id` (varchar 64, unique) is the public handle agents pass as `agent_id` (default `"arlo"` in nearly every MCP tool schema). Isolation is query-level — every read filters `WHERE agent_id = ?` — not per-schema or per-database. One deployment can host many agents with disjoint memory graphs; synapses, hippocampal codes, and valence rows inherit the boundary through their memory FKs.

## Resolution asymmetry: stdio provisions, HTTP refuses

`resolveAgent(externalId, createIfMissing = true)` in `src/mcp/server.ts` looks up `agents.external_id` and, when allowed, inserts a missing row (name capitalized, `ownerId: "rez"`). What tools pass:

- **The five agent-scoped read/update tools** (`cortex_search`, `cortex_recall`, `cortex_init`, `cortex_prompt_context`, and since 2026-11-06 `cortex_reconsolidate`) call `resolveAgent(agent_id, !opts?.only)`: under stdio (no `only`) → **auto-provisions** unknown agents (and `cortex_search` runs counter telemetry); under the HTTP allowlist → **fails with `Unknown agent`** (`AgentNotFoundError`) and skips counter updates. For `cortex_reconsolidate` the resolved id is additionally passed into `reconsolidate()` so the memory UPDATE itself is agent-pinned.
- **Remaining mutating/self-awareness tools** (`cortex_ingest*`, `cortex_dream`, skills, phases 1-6, `cortex_labile`) call `resolveAgent(agent_id)` with the default `true` — always provision — which is safe only because the allowlist never registers them over HTTP.

Rationale recorded in `docs/cortex-decisions.md`: a remote caller with a valid bearer token must not be able to mint agent namespaces or mutate recall telemetry on a surface declared read-only.

## Boundary tests prove it

`src/__tests__/mcp-memory-boundary.test.ts` exercises the real MCP protocol (in-memory linked transport plus an actual loopback Streamable HTTP server) against synthetic DB fixtures, and asserts:

- `tools/list` over the allowlist equals exactly the four curated tools, every one annotated `readOnlyHint: true`, with no session selectors (`include_session`, `session_target`) in the context tool schema.
- Each curated tool "rejects unknown agents without provisioning them" — the mock `insert` throws if called; the test proves it isn't.
- A curated `cortex_search` performs exactly one DB execute (the SELECT) — no counter UPDATE.
- Invalid token budgets (`-1`, `1.5`) fail **before** any agent lookup or memory read.
- With `AGENTBRIDGE_MCP_URL`/`AGENTBRIDGE_MCP_TOKEN` deliberately set, `cortex_prompt_context` completes while a trap `fetch` mock rejects the moment anything calls out — a negative protocol test that Cortex contains no runtime AgentBridge client even when legacy environment variables remain configured.
- Importing the shared tool module does not run `initDatabase` (bootstrap calls on import asserted to be 0).

## Project vs agent vs worktree identity (decision layer)

`docs/cortex-ownership.md` defines canonical documentation identifiers — `cortex-server`, `simsonline`, `deadlock-ai` — and is explicit that these are **not** a runtime resolver and not a replacement for the database `agent_id`. The accepted decision (user questionnaire, November 3, 2026, recorded in `docs/cortex-decisions.md`) is **"Share project, preserve agents"**: worktree aliases may share a canonical project identity, but agent-owned notes/namespaces and provenance must not be flattened into one anonymous store. A matching worktree prefix or shared transport is never sufficient authority to combine stores.

The same manifest assigns source ownership: Cortex server memory (`src/db/`, `src/ingestion/`, `src/mcp/server.ts`), the remote read-only surface (`src/mcp/http-server.ts`, `src/mcp/auth.ts`), and prompt-context composition (`src/mcp/prompt-context.ts`) belong to this repo; local OmO filesystem notes and the frozen v3 ranker belong to the SimsOnline project, not to Cortex's database.

## Known sharp edges

- Auto-provisioning on stdio means a typo'd `agent_id` silently forks a new empty namespace rather than erroring — deliberate for single-user local use, but it makes agent-name discipline a caller responsibility.
- The REST API is the third pattern: `src/api/search.ts` returns **404 "Agent not found"** for an unknown `agentId` and never provisions (it queries `agents` directly, bypassing `resolveAgent`).
- `ownerId: "rez"` is hardcoded at provisioning; multi-owner deployments would need this changed.

Related: Database Schema and Data Model · HTTP MCP Endpoint and Authentication · Decisions, Work Order and Roadmap.
