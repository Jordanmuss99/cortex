---
type: planning
title: Decisions, Work Order and Roadmap
description: The accepted November 3, 2026 Cortex integration decisions with provenance and scope, the three-item work order and its verification checkpoints, what each decision explicitly does not authorize, and the outstanding gates before activation.
tags: [decisions, roadmap, work-order, governance, integration, authorization]
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T03:25:06.240Z
sources:
  - id: openwiki-source-8037e2358a2c4f9b2c722a11
    resource: repo://AGENTS.md
  - id: openwiki-source-e9e973abbb9e8fcb9fc49311
    resource: repo://docs/cortex-decisions.md
  - id: openwiki-source-f938908c100c3c705f285822
    resource: repo://docs/sdk-dependency-audit-2026-11-03.md
  - id: openwiki-source-545cd19e68282b2fbfabd48a
    resource: repo://integrations/package.json
  - id: openwiki-source-1e8400ca9eb2221c97355e12
    resource: repo://integrations/README.md
generated: { by: "qoder", at: "2026-11-06T03:25:06.240Z" }
---

# Decisions, Work Order and Roadmap

This page answers: what has actually been decided (by whom, with what scope), where the integration work stands, and what still requires separate authorization before anything is live.

Provenance matters here: everything in the decision table came from **the user's own native-questionnaire answers on November 3, 2026** — not a delegated architect ruling — as recorded at the head of `docs/cortex-decisions.md`. Per `AGENTS.md`, future material decisions follow the same questionnaire default, with explicit distinction between user answers and architect rulings.

## Accepted decisions (current layer)

| # | Question | Decision | Scope boundary |
|---|---|---|---|
| D1 | Next track | **Verify repaired telemetry** | Verify source, loading provenance and observed telemetry *before* claiming a live repair or new efficacy result. |
| D2 | Composition | **Memory-only Cortex** | Cortex memory tools return memory context only; AgentBridge session context is a separate service; combined results belong to the consuming client. |
| D3 | Memory scope | **Share project, preserve agents** | Worktree aliases may share canonical project identity; agent-owned notes/namespaces and provenance must not be flattened. |
| D4 | Server baseline | **Keep main, selective ports** | Reconcile compatible completed work onto main; do **not** absorb the side branch's unfinished lifecycle/migration rollout or advance its release gates. |
| D5 | Connector build targets | **Documented hostnames** — `https://cortex.obsidiannetwork.au/mcp`, `https://ab.obsidiannetwork.au/api/mcp` | These select build definitions, **not** publication or deployment. |
| D6 | AgentBridge SDK search entry | **Use context tool** (`agentbridge_prompt_context`) | SDK rejects empty search lists; the registration keeps session context separate from Cortex memory. |

Follow-up planning answers (also user-questionnaire): SDK findings first; preserve existing hosting placement; scope = all the user's workspaces for the Go connection. These are **planning selections** — no service placement, token policy, workspace-access setting, sharing, deployment or publication changed as a result.

SDK dependency pin history is itself a decision chain worth tracking: exact pins Zod 4.5.1 / qs 6.14.3 (user's literal instruction) → after compatibility passed but the audit worsened 10→13 records, the user chose **"Trial patched pins"** → Zod 4.6.7 / qs 6.16.2, now live in `integrations/package.json` overrides and superseding the earlier pins for the current trial. Deep browserify/glob/elliptic chains stay untouched by design — no force-overrides that risk breaking upstream packages.

## Work order (user's literal addendum)

> "And reconcile server intergration then finish connecctor integration"

Executed order: **1.** verify repaired telemetry → **2.** reconcile server integration under the memory-only boundary → **3.** finish connector integration against verified server contracts. The decisions authorize this *ordered implementation and verification work* — nothing more. Application commits, history merges/rewrites, publication, live migrations, and deployments each retain **separate** authorization and capability requirements; a questionnaire answer never manufactures a missing capability.

## Verification checkpoints (status: checkpoint, not release)

| Track | Checkpoint per `docs/cortex-decisions.md` |
|---|---|
| Telemetry | Bounded fresh-native-host verification passed: tracked entry/core loaded, two injected turns produced correctly-joined UUID outcomes with exact non-cumulative calls/tokens (1/17, 1/29). Host and injector real; provider and model replies **synthetic**. Not proof of live relevance, efficacy, or already-running hosts' module cache. |
| Server | Main reconciled to the memory-only boundary; 80 tests / seven suites + typecheck green — independently re-verified by this wiki on 2026-11-06. Staged side-branch release/migration work remains separate. |
| Connectors | Both Packs pass strict checking, real SDK validation/build, and two generated-contract tests; AgentBridge's 17 existing HTTP tests pass. SDK audit findings and activation prerequisites remain open. |

Selective-reconciliation disposition (what came over from the side branch, what did not) is itself documented: four-tool HTTP surface and auth **retained**; Cortex-side AgentBridge enrichment **retired** with negative protocol tests; unknown-agent provisioning and HTTP counter updates **removed**; Jest entrypoint **ported**; OAuth authority + memory lifecycle (migrations 009/010, cutover, rollback) **not merged or activated**.

## Open gates before anything is "live"

1. **SDK audit:** full audit exits 1 with **8 affected dependency records** (4 moderate, 4 low, zero high/critical) tracing to browserify/glob/minimatch and elliptic chains — two advisory families, not eight exploits; Zod/qs records cleared. Review required before external activation; passing functional checks do not waive it.
2. **Public TLS/routing** at both hostnames; the URLs are build targets only.
3. **Real credentials** + authenticated checks against the public URLs (unauthenticated rejection, exact 4-tool/5-tool catalogs, no credential/content leakage in logs).
4. **Two Go account connections** + real Prompt Rewriter behavior: both sources available, AgentBridge unavailable (must disclose "without live session context"), unknown Cortex agent (must error cleanly).
5. **Migrations 009/010** lifecycle rollout — staged on the side branch with its own gates; silence, timeouts, or a resumed session never grant autonomy to advance them.

## What this page is not

Not a second issue tracker: execution detail lives elsewhere; this is the decision/evidence layer. Not a release note: nothing here has been deployed, published, or migrated. And not a license: per the ownership manifest, "a read-only tool declaration does not prove every dependency is memory-only" — verify loaded configuration and end-to-end host behavior before any rollout, and collect a fresh unambiguous evaluation window before judging live efficacy.

Related: AgentBridge Boundary and Cross-Project Ownership · Superhuman Go Connector Packs · Known Limitations and Documentation Drift · Testing and Verification Evidence.
