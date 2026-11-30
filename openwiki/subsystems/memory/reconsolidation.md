---
type: subsystem
title: Memory Reconsolidation
description: CORTEX's belief-update mechanism — recall-triggered one-hour labile window, in-place update with re-embedding and DG re-encoding, correction artifacts as audit trail, distinct failure statuses, and a noted agent-scoping gap in the update path.
tags: [reconsolidation, labile-window, belief-update, memory, reconsolidate, audit-trail]
sources:
  - id: openwiki-source-0dfd14ac48aa8ba3aade1474
    resource: repo://src/__tests__/reconsolidation.test.ts
  - id: openwiki-source-777ba2d478077176fe042a6f
    resource: repo://src/api/reconsolidate.ts
  - id: openwiki-source-e5a6338a92aa6c5791230c17
    resource: repo://src/api/search.ts
  - id: openwiki-source-c07c8997543bf1c082ac701c
    resource: repo://src/mcp/http-server.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
  - id: openwiki-source-8a777d9f703caef5db943b21
    resource: repo://src/reconsolidation/index.ts
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# Memory Reconsolidation

This page answers: how a memory gets *corrected* instead of appended, what makes it editable, what the audit trail is, how failures are reported on each surface, and one isolation caveat to know before relying on it.

Biological basis (module header): Nader et al. 2000 — retrieved memories require restabilization and are modifiable during that window; Lee 2009 — updating needs activation **plus** new information. Implementation: retrieval marks lability; only labile memories accept `reconsolidate`.

## The mechanism (`src/reconsolidation/index.ts`)

**Opening the window.** `markLabile(memoryIds)` stamps `last_recalled_at = NOW()`. The **only** caller is REST `hybridSearch` (ids from hybrid results ∪ CA3 completions), deliberately **not** wrapped in try/catch — a silent failure here caused the recorded April 2026 7+ day stall. MCP `cortex_search`/recall/prompt-context do **not** open windows.

**Gate.** `LABILE_WINDOW_MS = 1 hour`. `reconsolidate(memoryId, newContent, reason)` returns typed statuses instead of throwing:
- `not_found` — row missing, not `active`, or outside the caller's agent scope;
- `not_labile` — never recalled (`last_recalled_at IS NULL`);
- `window_closed` — recalled > 1 h ago ("Recall it again to reopen");
- `reconsolidated` — success.

**Update sequence (in one row).** ① insert `cognitive_artifacts` type `correction` `{memoryId, originalContent, newContent, reason, reconsolidatedAt}` — the audit trail; ② re-embed new content; ③ full `hippocampalEncode` (new DG sparse code + fresh CA1 novelty against current network); ④ UPDATE the row: content, embedding, entities/tags, `novelty_score`, `resonance = min(old + 1.5, 10)` (correction is reinforcement), `valid_from = NOW()`, `valid_until = NULL`, `last_recalled_at = NULL` (restabilized), with the owner `agent_id` predicate re-applied on the WHERE as defense-in-depth; ⑤ delete + reinsert the single `hippocampal_codes` row. Existing synapses are untouched — edges survive belief updates. (A former step that stamped `valid_until = NOW()` before ④ nulled it again in the same call was dead work; removed 2026-11-06.)

**Inventory.** `getLabileMemories(agentId)` lists rows recalled within the hour ("what can I still fix?").

## Surfaces

| Surface | Path | Status → transport |
|---|---|---|
| MCP tool | `cortex_reconsolidate(agent_id, memory_id, new_content, reason)`; `cortex_labile(agent_id)` | resolves the agent (provisioning rules identical to the curated reads) and passes its numeric id as the update scope; statuses rendered as guidance strings |
| REST | `POST /api/v1/reconsolidate {agentId, memoryId, newContent, reason}`; `GET /api/v1/reconsolidate/labile?agentId=` | unknown `agentId` → **404** (route resolves the agent before update); `not_found` → 404; `not_labile`/`window_closed` → **409** with distinct messages; success → 200 result JSON |
| HTTP `/mcp` remote | **not exposed** — neither tool is in `CORTEX_READ_ONLY_TOOLS` | — |

## Agent-scoping boundary (fixed 2026-11-06, test-guarded)

`reconsolidate(memoryId, newContent, reason, agentId?)` now takes an optional owning-agent scope: the lookup gains `AND agent_id = ?` and the mutating UPDATE re-applies the owner predicate, so a foreign agent's memory reports `not_found` and is never touched. Both callers pass the scope — `cortex_reconsolidate` resolves via `resolveAgent(agent_id, !opts?.only)` (same provisioning rules as the curated reads), and the REST route 404s unknown `agentId` first, matching the other routers. `src/__tests__/reconsolidation.test.ts` (9 tests) pins this: scoped lookups, zero-write cross-tenant rejection, UPDATE predicate presence, legacy unscoped behavior, and window statuses under fake timers. Before this change the function updated by `memory_id` alone — the original source-observed gap the earlier revision of this page documented.

Related note: `markLabile()` still updates by id set without an agent filter, trusting upstream search scoping — retrieval is already agent-filtered, so no reachable bypass was identified.

## Design contrasts worth remembering

- Update-in-place + artifact trail, not versioned rows (`superseded_by` remains unwritten).
- Reconsolidation *boosts* resonance (+1.5) — corrected beliefs are strengthened, matching the "validated" biology framing.
- The labile window is the rate limiter on belief change: you cannot edit memories you haven't just recalled — deliberate anti-tamper ergonomics ("update, don't append" requires *retrieval* first).

Related: Temporal Validity Model · Hybrid Search and Recall · REST API Surface · Multi-Agent Isolation and Identity.
