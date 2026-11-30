---
type: evidence
title: Testing and Verification Evidence
description: CORTEX's test evidence — seven Jest suites and 80 tests verified passing on 2026-11-06, what boundary each guards, the red-first verification discipline behind the memory-boundary suites, and the offline audit tooling.
tags: [testing, jest, verification, boundary-tests, mcp, audit]
sources:
  - id: openwiki-source-6dcb2ede66733ff575faaa08
    resource: repo://audit/README.md
  - id: openwiki-source-f317ee207e1653d2033c81a4
    resource: repo://CONTRIBUTING.md
  - id: openwiki-source-e9e973abbb9e8fcb9fc49311
    resource: repo://docs/cortex-decisions.md
  - id: openwiki-source-399dc4ae947255889c495d1b
    resource: repo://docs/cortex-project-update-2026-11-03.md
  - id: openwiki-source-545cd19e68282b2fbfabd48a
    resource: repo://integrations/package.json
  - id: openwiki-source-787d942e66f12b1fe783ce2d
    resource: repo://jest.config.ts
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
  - id: openwiki-source-e3f57847a071e2968125129c
    resource: repo://src/__tests__/mcp-auth.test.ts
  - id: openwiki-source-9761781f120af4100f8098e2
    resource: repo://src/__tests__/mcp-memory-boundary.test.ts
  - id: openwiki-source-0dfd14ac48aa8ba3aade1474
    resource: repo://src/__tests__/reconsolidation.test.ts
  - id: openwiki-source-898305bc8445b45302870d2a
    resource: repo://src/__tests__/stdio-tool-catalog.test.ts
  - id: openwiki-source-8a777d9f703caef5db943b21
    resource: repo://src/reconsolidation/index.ts
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# Testing and Verification Evidence

This page answers: what is actually covered by tests, what was verified and when, which verification discipline produced the security-boundary suites, and what remains untested.

## Current state (locally verified 2026-11-06, post-fix)

`npm test` executed for this wiki on the working tree (main + uncommitted integration and finding-remediation changes):

```
Test Suites: 9 passed, 9 total
Tests:       92 passed, 92 total
Time:        ~13 s
```

`npm run typecheck` exits 0. The original Nov-3 checkpoint of 80 tests across seven suites (`docs/cortex-decisions.md`) remains historically accurate; the +12 delta is the two suites added 2026-11-06 when wiki findings were remediated in code. `README.md`'s "Testing" section (34 tests, hippocampus/entities/chunking only) is doubly stale.

## Suite inventory — what boundary each guards

| Suite | Boundary under test |
|---|---|
| `chunker.test.ts` | 256-token/25-overlap chunk contract; special-token handling (the `allowedSpecial` fix path, commits `3ca9bf7`/`1956dd0`) |
| `dentate-gyrus.test.ts` | DG invariants: 5% sparsity, determinism of the seeded projection, L2 normalization, pattern separation pushes similar inputs apart |
| `entities.test.ts` | Fast-path entity/tag extraction against the KNOWN_ENTITIES map and proper-noun regex |
| `drizzle-array-cast.test.ts` | The `sql.raw ARRAY[...]::int[]` workaround contract against drizzle's ROW-cast failure |
| `mcp-auth.test.ts` | Static bearer + OAuth JWT verification paths (injectable key resolver), fail-closed behavior, RFC 9728 metadata |
| `mcp-memory-boundary.test.ts` | The memory-only composition contract (see below) — real MCP protocol against synthetic DB/embedding fixtures |
| `prompt-context.test.ts` | Pure digest formatting in `prompt-context.ts` without a DB, including whole-digest token bounds with Unicode framing |
| `reconsolidation.test.ts` *(2026-11-06)* | Agent-scoped belief updates: scoped lookup + UPDATE predicate, cross-tenant `not_found` with zero writes, window statuses under fake timers, and a guard that the removed dead `valid_until=NOW()` write stays gone |
| `stdio-tool-catalog.test.ts` *(2026-11-06)* | The full 29-name stdio tool snapshot, the six-value `cortex_dream` enum, and the invariant that exactly the four curated tools carry `readOnlyHint` |

## How the boundary tests were verified (discipline, not just green)

`docs/cortex-decisions.md` records the process that produced `mcp-memory-boundary.test.ts`: the new boundary tests **first failed against the prior behavior** (which still fetched AgentBridge session context and updated counters), token-validation regressions were re-checked with the actual guard **temporarily removed** to confirm they could fail, then the guard was restored and the full suite passed. "No test was skipped to obtain a pass." That red-first evidence is why the suite is trusted as a contract, not decoration.

Mechanically, the suite: mocks `../db/index.js` with a synthetic one-memory fixture and an `insert` that throws on any agent provisioning; mocks embeddings; sets `AGENTBRIDGE_MCP_URL`/`TOKEN` env traps; drives real `Client`↔`McpServer` pairs over `InMemoryTransport` **and** an actual loopback `StreamableHTTPClientTransport` against a mounted `handleMcpRequest`, with a fetch spy denying any non-loopback origin. (Its evidence claims live on the HTTP MCP Endpoint and Multi-Agent Isolation pages.)

## Runner configuration

`jest.config.ts`: ts-jest ESM preset, `extensionsToTreatAsEsm: [".ts"]`, `.js`-suffix module mapping (source imports carry `.js`), roots `src`, match `__tests__/**/*.test.ts`. The npm script invokes Jest through `node --experimental-vm-modules node_modules/jest/bin/jest.js` — a direct-JS entrypoint ported from the side branch specifically to fix Windows (`docs/cortex-project-update-2026-11-03.md`), without its unrelated test-exclusion rules. `--passWithNoTests` means an empty match set exits green — a trap: suites live only under `src/__tests__`, so test files elsewhere are silently ignored.

## Out-of-band verification evidence

- **Connector contracts:** `integrations` workspace `npm run check` = strict typecheck + real SDK validator + both builds + `node --test connector-contract.test.mjs` (2 tests); verified clean `npm ci && npm run check` per the project update. Deliberately-wrong endpoints fail the contract test even though generic SDK validation passes — proven, recorded.
- **Telemetry/native-host probe:** two injected turns produced correctly-joined UUID outcomes (1 call/17 tokens; 1 call/29 tokens) against an owned loopback stub; memory provider and model replies were **synthetic**; retained under `.omo/evidence/cortex-integration-20261103/` (untracked). Explicitly does not prove live efficacy or module-cache state of already-running hosts.
- **Offline usage audit:** `audit/usage_audit.mjs` and `audit/recall_replay.mjs` measure real recall utilization vs placebo; the 2026-10-28 baseline reported strict utilisation **0%, same as placebo** and 72.3% injected-token redundancy — live evidence that retrieval wins do not yet translate to demonstrated answer improvement in that setting.

## What is not covered

No automated tests for: dream-cycle phases, CA1/CA3 (only DG is tested), ingestion paths beyond chunker/entities, the valence analyzer, or the Phase 1-6 self-awareness subsystems. Reconsolidation and the stdio tool catalog — both previously unguarded — gained dedicated suites on 2026-11-06. `CONTRIBUTING.md` and the README both acknowledge remaining coverage gaps.

Related: HTTP MCP Endpoint and Authentication · Multi-Agent Isolation and Identity · Benchmarks and Paper Artifacts · Decisions, Work Order and Roadmap.
