---
type: integration
title: AgentBridge Boundary and Cross-Project Ownership
description: The authority boundaries between Cortex memory, AgentBridge session context, and OmO local filesystem memory — the memory-only composition decision, the retired Cortex-side bridge client, canonical project/agent/worktree identity rules, and what the ownership manifest does and does not do.
tags: [agentbridge, ownership, boundaries, memory-only, identity, omo, cross-project]
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T03:25:06.240Z
sources:
  - id: openwiki-source-e9e973abbb9e8fcb9fc49311
    resource: repo://docs/cortex-decisions.md
  - id: openwiki-source-ba5a537f93bcd16a2423624f
    resource: repo://docs/cortex-ownership.md
  - id: openwiki-source-986740dc412771eeea097e00
    resource: repo://docs/superhuman-go-mcp-integration-plan.md
  - id: openwiki-source-9761781f120af4100f8098e2
    resource: repo://src/__tests__/mcp-memory-boundary.test.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
generated: { by: "qoder", at: "2026-11-06T03:25:06.240Z" }
---

# AgentBridge Boundary and Cross-Project Ownership

This page answers: which system owns which state, why Cortex never calls AgentBridge, how project vs agent vs worktree vs session identity is kept separate, and what "consolidation" means here (a staged order of work — not a done merge).

Two documents govern this territory, both written as **source/authority manifests, not migration plans**: `docs/cortex-ownership.md` (boundaries) and `docs/cortex-decisions.md` (accepted choices with provenance — user questionnaire answers from November 3, 2026, explicitly *not* a delegated architect ruling).

## The three stores and who owns them

| Store | Owner / location | What it is authoritative for |
|---|---|---|
| **Cortex server memory** | this repo: `src/db/`, `src/ingestion/`, `src/mcp/server.ts` | Database-backed agent memory; its agent namespaces are *not* the local notes filesystem. |
| **Remote Cortex access** | this repo: `src/mcp/http-server.ts`, `src/mcp/auth.ts` | Authenticated, curated read-only HTTP surface. Caveat on its own face: "a read-only tool declaration does not prove every dependency is memory-only." |
| **Prompt memory context** | this repo: `src/mcp/prompt-context.ts` | Stored memories/entities/constraints **only** — Cortex does not fetch AgentBridge session context, even when legacy env vars remain configured. |
| **Local OmO memory** | **SimsOnline project**: `tools/omo/extensions/cortex-memory.next.js`, its config + install.py | Filesystem notes, agent-specific memory, federation. Which copy is loaded is a separate observation from which source revision exists. |
| **Frozen v3 ranker** | SimsOnline: `tools/omo/extensions/cortex-v3/` | Baseline `7b727bf3`, ranker `cortex-v3-recall/2-lennorm` — telemetry repairs belong *outside* this directory; do not retune it for live fixes. |
| **Live injection + outcome telemetry** | SimsOnline: `cortex-v3-inject.js` / `cortex-v3-inject/` | Prompt event identity, holdout wiring, outcome attribution; uses `cortex-live-recall` messages, kept distinct from benchmark messages. |
| **AgentBridge** | its own server + separate connector | Session history, live inspection, transport. **Cortex has no runtime AgentBridge client.** Any composition of bridge context with Cortex memory belongs to the consuming client. |

## The memory-only composition decision (current, enforced)

User decision D2: *"Cortex memory tools return memory context only. AgentBridge session context remains a separate service; any combined result belongs to the consuming client."* In force because it is *implemented and negatively tested*, not just declared:

- The Cortex-side AgentBridge client (`src/mcp/agentbridge-client.ts`), session selectors, and the optional digest section were **retired** during server reconciliation.
- `cortex_prompt_context`'s description states the boundary in its tool contract; its schema exposes no `include_session`/`session_target`.
- `mcp-memory-boundary.test.ts` sets `AGENTBRIDGE_MCP_URL`/`AGENTBRIDGE_MCP_TOKEN` and traps `fetch` — proving no session-service request occurs **even with legacy environment configuration present**.

Why the design kept them apart (rationale recorded in the integration plan's scope note): server-side coupling would violate one-MCP-server-per-connector, let the Cortex bearer token surface transcript data past AgentBridge's own allowlist+redaction boundary, and add a hard availability dependency.

## Identity rules that prevent accidental merging

From the ownership manifest — these are documentation identifiers, **not** a runtime resolver and not a replacement for the DB `agents.external_id`:

- Canonical project labels: `cortex-server`, `simsonline`, `deadlock-ai`. Branches/worktrees are source checkouts, never new memory authorities.
- Record separately: **Project** (intended namespace) · **Agent** (owner of notes/namespace) · **Worktree** (root/branch/revision = code context only) · **Session** (host session identity) · **Prompt** (opaque UUID carried unchanged into its outcome) · **Provenance** (repo/path/revision for reused code).
- A path alias must state which project/store it resolves to *and why sharing is intended*; neither a matching worktree prefix nor a shared transport authorizes combining stores. Existing sharing isn't evidence of a violation; changing it requires checking configured intent.
- Accepted scope (D3): "Share project, preserve agents" — aliases may share canonical project identity; agent-owned namespaces and provenance are never flattened.

## Telemetry interpretation rules (boundary of evidence)

The manifest also disciplines how injection telemetry may be read: prompt IDs are full-UUID joins (never parsed suffixes); outcomes are bounded by the originating zero-based user turn; `openedAny`/`openedInjected` prove a *request* was observed, not reading/application/success; exposure, access, application and outcome need **separate** evidence; zero recorded recall calls cannot distinguish unavailable/unused/unrecorded; historical duplicate IDs are preserved, not repaired retroactively; and telemetry repair never justifies retuning the frozen ranker or claiming new efficacy.

## Consolidation order — deliberately not done

The manifest's five-step order (repair/verify injection identity → assign each reused implementation one source owner → reconcile server/OAuth/migration/connector work in separately verified changes preserving unrelated edits → verify loaded config and end-to-end host behavior before rollout → collect a fresh unambiguous evaluation window before judging efficacy) is the **roadmap**, gated step by step. Nothing in this repo's current state means the stores have merged or the connector is deployed; see the work-order page for what has actually passed checkpoint.

Related: cortex_prompt_context Digest · Multi-Agent Isolation and Identity · Superhuman Go Connector Packs · Decisions, Work Order and Roadmap.
