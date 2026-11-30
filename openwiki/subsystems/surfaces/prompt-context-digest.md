---
type: subsystem
title: cortex_prompt_context Digest
description: The one-shot memory-context digest tool — hybrid rows plus aggregated entities plus P0/P1 constraints composed by a pure budget-enforced formatter, with hard token-budget validation before any memory access and a memory-only (never session) contract.
tags: [prompt-context, digest, token-budget, mcp, memory-only, formatting]
sources:
  - id: openwiki-source-986740dc412771eeea097e00
    resource: repo://docs/superhuman-go-mcp-integration-plan.md
  - id: openwiki-source-9761781f120af4100f8098e2
    resource: repo://src/__tests__/mcp-memory-boundary.test.ts
  - id: openwiki-source-c2c69fc53646096a99cfa12a
    resource: repo://src/__tests__/prompt-context.test.ts
  - id: openwiki-source-7e75487705faa0486fdb3452
    resource: repo://src/mcp/prompt-context.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# cortex_prompt_context Digest

This page answers: what the one-shot enrichment digest contains, how its token budget is actually enforced, why the formatter is a separate pure module, and what guarantees its memory-only contract.

`cortex_prompt_context` (one of the four HTTP-allowlisted tools) turns a query into a single markdown block sized for another agent's prompt: **"One-shot memory context: hybrid-relevant CORTEX memories, active entities and stored constraints, trimmed to a token budget."**

## Split: retrieval in `server.ts`, formatting in `prompt-context.ts`

The tool handler is three lines of substance: resolve agent (no provisioning under `only`), `runHybridSearch(query, agentId, limit)` (default limit 8, budget default **1200**, Zod-validated `int.nonnegative()`), then `buildPromptContextDigest(query, rows, agent_id, token_budget)`. The builder is **deliberately side-effect free** — no DB, no embeddings — so the entire budget/section algorithm is unit-testable with synthetic rows (`prompt-context.test.ts`), and `PromptContextRow` is a minimal structural view satisfied by `HybridRow` typing.

## Digest anatomy and budget arithmetic

Three sections, assembled greedily against `countTokens` (gpt-tokenizer):

1. **`## Relevant memories (scored)`** — numbered lines `N. [P<priority>, r<resonance>, <date>] <200-char snippet>`, capped at **70%** of the budget (`MEMORY_SHARE = 0.7`); the header rides on the first numbered line so it is counted in the fit check and `usedTokens`; the loop breaks at the first line that wouldn't fit (unlike recall's truncation retry, no partial-fit attempt).
2. **`## Active entities`** — entities aggregated across matched rows, most-mentioned-first, max 15; included **only if the whole section still fits** the remaining budget.
3. **`## Constraints from prior sessions`** — the subset of rows with `priority ≤ 1`, 160-char snippets, filling remaining budget, break-on-overflow; the header attaches to the first bullet so its tokens are included in the same accounting.

Footer `[CORTEX: <n> nodes, ~<used> est. tokens, agent=<id>]`, query echoed trimmed to 200 **code points** (Unicode-safe `Array.from`), and a final hard guarantee: the whole output is re-tokenized and **sliced to exactly `tokenBudget` tokens** before returning — so framing text and multibyte queries can never push the digest over, which is precisely what the plan's budget fix landed ("Includes framing and long Unicode query text").

**Validation ordering:** negative/fractional budgets are rejected by the Zod schema (`z.number().int().nonnegative()`) *before* the handler runs — tests assert no agent lookup and no DB execute occur for `-1` and `1.5`. Empty result sets render "No relevant memories found." plus a zero-node footer rather than an error.

## Memory-only contract

The tool description itself states the boundary ("Live session context belongs to a separate service and is not fetched by Cortex"), backed by three layers: the code has no session-fetching dependency at all (the AgentBridge client was retired); the input schema exposes no `include_session`/`session_target` selectors; and a boundary test traps `fetch` with `AGENTBRIDGE_MCP_*` env vars set and proves the digest completes without any outbound call. Rationale (plan scope note, decision 2026-10-29): coupling server-side would break one-server-per-connector, bypass AgentBridge's redaction boundary, and add an availability dependency — composition belongs on the Go side.

## Limits to know

- "Constraints" are just P0/P1 memories in the result set — there is no separate constraint store; quality of that section is exactly hybrid-search quality.
- Budget accounting is header-complete as of 2026-11-06 (every section header's tokens ride on its first counted line); the only remaining uncounted pieces are the `---` separator and footer, which the final hard slice still absorbs — the footer's "~est. tokens" is therefore an honest running count of section content, not of the whole output.
- The estimate is cl100k tokenization, not the consumer model's tokenizer.

Related: HTTP MCP Endpoint and Authentication · Hybrid Search, Recall and Pattern Completion · AgentBridge Boundary · Superhuman Go Connector Packs.
