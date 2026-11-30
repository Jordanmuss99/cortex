---
type: planning
title: Known Limitations and Documentation Drift
description: Honest register of CORTEX gaps — README/BENCHMARKS/paper statements contradicted by current code, unverified production claims, deliberate transport asymmetries that look like bugs, open security and activation gates, and operational incident history.
tags: [limitations, doc-drift, risks, incident, unverified-claims, honest-status]
sources:
  - id: openwiki-source-6dcb2ede66733ff575faaa08
    resource: repo://audit/README.md
  - id: openwiki-source-53bda653b3b0455274701b8f
    resource: repo://BENCHMARKS.md
  - id: openwiki-source-b79fbbd921df689b4bbdc82f
    resource: repo://docker-compose.yml
  - id: openwiki-source-f938908c100c3c705f285822
    resource: repo://docs/sdk-dependency-audit-2026-11-03.md
  - id: openwiki-source-986740dc412771eeea097e00
    resource: repo://docs/superhuman-go-mcp-integration-plan.md
  - id: openwiki-source-1e8400ca9eb2221c97355e12
    resource: repo://integrations/README.md
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
  - id: openwiki-source-9b2bd0b42b8b5f412a8ecb8f
    resource: repo://scripts/run-metacognition.ts
  - id: openwiki-source-e5a6338a92aa6c5791230c17
    resource: repo://src/api/search.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
  - id: openwiki-source-2a6065a8cdb79a940c3a20a8
    resource: repo://src/perception/screen-observer.ts
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# Known Limitations and Documentation Drift

This page answers: what is *not* true (or not yet proven), where the docs lie (usually just lag), and which surprising behaviors are deliberate. Every entry names the controlling source. Rule of this wiki: **code controls over prose; dated evidence controls over memory; a checkpoint is not a release.**

## Documentation drift register (docs stale against code)

| Stale statement | Where | Current truth (controlling source) |
|---|---|---|
| Scoring is 5-factor `0.50/0.20/0.15/0.10/0.05` | README "Search Scoring" | Six-weight `0.45/0.18/0.12/0.10/0.05/0.10-emotional` in the live SQL (`src/api/search.ts`, `src/mcp/server.ts`); also the in-code doc-comment in search.ts repeats the old weights while its own SQL doesn't |
| CA3 boost applies in `cortex_search --verbose` | README | MCP search runs no CA3 at all; only REST search blends it (`src/api/search.ts` L98–L194) |
| Tools `cortex_procedural_store` / `cortex_procedural_retrieve` | README tool table | Registered as `cortex_skill_store/retrieve/executed/refine` (`src/mcp/server.ts`) |
| "34 tests" | README Testing | 9 suites / 92 tests, re-verified passing 2026-11-06 |
| "16 tables across 6 cognitive layers" | README Database | 13 declared tables (`src/db/schema.ts`) |
| Reconsolidation writes `valid_until` on old row + `superseded_by` chains | README Reconsolidation | Same-row in-place update; `superseded_by` never written anywhere; old text lives in `cognitive_artifacts` (see Temporal Validity) |
| "500/500 LongMemEval" | BENCHMARKS.md headline | Conflicts with the v2.4 paper's R@1 89.4 on the same version — unresolved; also CogBench table 56.5% vs results.json 58.0% emotional recall |
| "reproducible from a single `make bench`" | paper technical note | No Makefile exists; use `paper/reproducer/run_full.sh` |

## Resolved 2026-11-06 (previously listed here; fixed in code, retained as dated record)

- ~~Version strings 0.1.0 / 2.2.0 / 2.4.0~~ → all reporting sites now derive from `PACKAGE_VERSION` in `src/lib/version.ts`.
- ~~`cortex_dream` tool enum unreachable `sws_only`/`rem_only`~~ → enum now exposes all six engine cycle types; REST `/api/v1/dream` additionally validates `cycleType`.
- ~~`cortex_recall` divergent inline scoring SQL~~ → deleted; recall reuses `runHybridSearch`.
- ~~Docker Compose omitted MCP auth vars~~ → compose forwards `CORTEX_MCP_TOKEN` + OAuth vars with empty-safe defaults (still fail-closed unset).
- ~~Bare telegram/limitless ingest pipelines~~ → both now run hippocampal encoding + valence.
- ~~`cortex_reconsolidate`/REST updated memories without agent scoping~~ → core + both callers are agent-scoped, guarded by `reconsolidation.test.ts`.
- ~~Dead intermediate `valid_until = NOW()` write~~ → removed; guarded against returning.
- ~~Unguarded stdio tool catalog~~ → `stdio-tool-catalog.test.ts` snapshots all 29 names.

Remaining README drift (still true): scoring weights, CA3-in-verbose claim, `cortex_procedural_*` tool names, test count, table count, supersession-chain description.

## Unverified production-scale claims (published, no in-tree evidence)

README's intro — fleet of agents, 5,000+ active memories and 1.9M+ synapses *per agent*, 6+ months of nightly dreams, **0.00 identity drift score** — is operator testimony, not repo-verifiable. Treat as plausible positioning; do not cite as measured. Likewise cortex-python/cortex-lite parity claims live in external repos.

## Deliberate asymmetries that look like bugs

- **HTTP `/mcp` updates no access counters and never provisions agents** while stdio does both (`opts.only` guards in `registerTools`). Read-only means read-only (boundary-tested).
- **REST search calls `markLabile()` unwrapped** — a loud crash there is intentional telemetry of a core learning mechanism (see incidents); access-count updates beside it are try/catch'd.
- **`AGENTBRIDGE_MCP_*` env vars do nothing in Cortex** — the retired enrichment client is negatively tested so legacy config can't resurrect outbound calls.

## Open technical and security items (status: not resolved)

1. **SDK dependency audit is not clean** and does not waive on functional passes: 8 records (4 moderate/4 low, 0 high/critical), Zod/qs cleared, browserify/glob/minimatch + elliptic chains untouched; elliptic has **no patched release** per its advisory (GHSA-848j-6mx2-7j84, fixed=null). Minimatch's first fix is a major bump (11.0.1) incompatible with glob 7's contract (audit doc).
2. **Connector activation**: public TLS/routing, real tokens, authenticated URL checks, Go connections, and the three-scenario Prompt Rewriter test (both-available / AgentBridge-offline / unknown-agent) all remain prerequisites — nothing is deployed.
3. **Migrations 009/010** (OAuth authority, memory lifecycle) are staged on the side branch: not merged, not applied, own gates preserved.
4. **Live efficacy unproven**: the 2026-10-28 usage audit measured strict utilisation **0% — same as placebo** — and 72.3% injected-token redundancy; CogBench's emotional recall (58%) and compounding intelligence (44%) are the weakest scores. Retrieval benchmarks do not yet translate into demonstrated answer improvement in the one measured setting.
5. **Screen observer is macOS/Peekaboo-only** and swallows every command failure to `""` (`src/perception/screen-observer.ts`) — silent degradation by design.
6. **Background threads partially no-op**: operational without OpenClaw cron, relational until `relationship_graph` is seeded (run-metacognition header).
7. **Test coverage holes**: no automated tests for dream phases, CA1/CA3, REST routers, valence analyzer, or self-awareness subsystems (reconsolidation gained its suite 2026-11-06).
8. Hardwired defaults: agent `arlo`, owner `"rez"`; entity coverage requires editing `KNOWN_ENTITIES` in source.
9. Known runtime incident history (April 2026): silent `markLabile` failure caused a **7+ day procedural memory stall** — the reason for the loud-failure design; nothing has yet replaced it as an assurance mechanism beyond the split itself.

## Reading-order guardrails

The integration plan's §0–§12 body predates the November 3 checkpoint and labels its own planning sections **historical context** — its process IDs, infra assumptions, and SDK claims must not be executed as current instructions. Ownership-manifest statements like "a read-only tool declaration does not prove every dependency is memory-only" apply wiki-wide: annotations describe contracts, **server-side enforcement is the boundary**.

Related: Hybrid Search and Recall · Temporal Validity · Benchmarks and Paper Artifacts · Testing and Verification Evidence · Decisions, Work Order and Roadmap.
