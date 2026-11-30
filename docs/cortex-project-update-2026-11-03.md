# Cortex project update - November 3, 2026

## Current result

The local telemetry verification, memory-only server reconciliation, and two
consumer connector definitions are implemented and functionally verified.
This is not a production deployment or a claim that Prompt Rewriter is already
connected in Go. The SDK dependency audit is not clean.

The accepted choices and their scope are recorded in
[cortex-decisions.md](cortex-decisions.md). They came from the user's native
questionnaire answers, not an architect's inferred approval.

## What each system owns

| System | Responsibility |
|---|---|
| Cortex server | Curated memory, retrieval and memory-only MCP context. |
| OmO local notes/memory | Local note storage and its own project/agent ownership. It is not the Cortex server database. |
| Frozen Cortex V3 ranker | The existing local retrieval baseline; not changed by this integration. |
| Injector and telemetry | Inject selected local context and attribute outcomes to the originating user turn. Access flags are evidence of requests, not proof of useful application. |
| AgentBridge | Read-only session/fleet context and separate coordination infrastructure. It is not Cortex's memory store. |
| Go consumer | Connect the two independent services and distinguish their returned evidence. |

The ownership map is in [cortex-ownership.md](cortex-ownership.md).
Canonical project/worktree labels do not flatten agent namespaces or constitute
an installed alias resolver. No memory-store migration or anonymous merge was
performed.

## Telemetry repair and verification

The earlier source repair in the SimsOnline checkout changed the injector,
not the frozen ranker:

- Prompt IDs use crypto UUIDs rather than a reload-reset local counter.
- Outcome attribution uses the originating zero-based user-turn ordinal and
  stops at the next user, rather than mixing timestamp/model-call indices.
- Deterministic regressions cover reload collisions, unfinished turns,
  historical timestamps and multiple replies.

The recorded source verification passed 60 related tests, with a subsequent
18-test injector run after fixture-cleanup changes. The frozen V3 baseline was
unchanged. These source suites were not rerun during the later native probe.

A fresh installed `omo.exe` then loaded the actual tracked entry/core, injected
two real recall messages, and completed two synthetic turns through an owned
loopback backend. Both UUID outcomes joined correctly and recorded one call per
turn with 17 and 29 input tokens, not a cumulative total. The native run exited 0.

The native host and injector were real; the memory provider and model replies
were synthetic. This does not prove normal-profile indexing, live relevance,
new efficacy, already-running module-cache state or real-provider billing.
Mandatory MCP surfaces appeared as connecting, so it is not a zero-background-
network audit. Owned native processes and the probe tree were cleaned up.

Retained evidence:
`.omo/evidence/cortex-integration-20261103/telemetry/native-verification.md`.
The normal project profile references the tracked extension directly; there is
no global copied injector installation to replace.

## Server reconciliation

Current main was retained. Only compatible completed behavior was ported;
the separate unfinished lifecycle/OAuth rollout and migrations 009/010 were not
merged, applied or promoted.

- Removed Cortex's AgentBridge client, session-enrichment selectors, optional
  digest section and obsolete feature tests. Legacy Bridge configuration cannot
  make Cortex fetch session context.
- Kept the four-tool authenticated HTTP surface: `cortex_search`,
  `cortex_recall`, `cortex_init`, `cortex_prompt_context`.
- Fixed shared-tool-module imports starting stdio/database initialization.
- Restricted HTTP calls reject unknown agents without provisioning rows and
  search does not update access counters. Legacy full stdio behavior remains.
- Fixed the Windows Jest entrypoint in the normal package scripts.
- Enforced the complete digest token budget, including framing and long Unicode
  queries. Negative/fractional token counts fail before memory access.

Verification: all 80 tests across seven suites passed, and server TypeScript
checking exited 0. The new boundary coverage uses actual MCP protocol calls and
loopback HTTP, with synthetic database/embedding fixtures rather than live data.
Token guards were deliberately removed to prove the regressions failed, then
restored before the final passing run.

Key source: `src/mcp/server.ts`, `src/mcp/prompt-context.ts`,
`src/__tests__/mcp-memory-boundary.test.ts`.

## Connector implementation

The canonical consumer workspace is [integrations](../integrations/README.md).
It contains separate Packs and separately scoped authentication declarations:

| Pack | Build endpoint | SDK search entry |
|---|---|---|
| Cortex | `https://cortex.obsidiannetwork.au/mcp` | `cortex_search`, `cortex_recall` |
| AgentBridge | `https://ab.obsidiannetwork.au/api/mcp` | `agentbridge_prompt_context` |

The supported SDK accepts an omitted search list but rejects an explicitly empty
one. The user selected AgentBridge's existing context tool as its search entry;
that selection is retained. The registration does not store session text in
Cortex or make one backend call the other.

The workspace uses `@superhuman/plugins-sdk` 1.19.0, its actual CLI, a lockfile,
strict TypeScript 5.9.3 checking and tests against generated deployment metadata.
The current selected patched-pin trial uses SDK-scoped Zod 4.6.7 and qs 6.16.2,
superseding the earlier 4.5.1/6.14.3 pins. Clean installation, both SDK
validators/builds, both contract tests, URL-helper behavior and bounded metadata
acceptance/rejection checks pass. The generated connector metadata is unchanged.
The deprecated package and placeholder documentation URL were removed.
Network/authentication declarations name each individual host rather than their
shared parent domain. Credentials are not embedded.

Both definitions passed strict checking, real SDK validation and actual builds.
Both generated-contract tests passed. A deliberately wrong Cortex endpoint still
passed generic SDK validation/build but failed its deployment-contract test;
the source was restored and the complete positive check passed.
A subsequent clean `npm ci && npm run check` also exited 0, including both builds
and both contract tests, so the result does not rely on the earlier scaffold's
installed dependencies.

AgentBridge's existing synthetic HTTP suite also passed all 17 tests, covering
authentication, protocol negotiation, allowlisting, redaction and response caps.
Its backend working changes were not modified. The new workspace does not
replace that repository's existing scaffold or other work.

Artifacts are under `integrations/build/cortex` and
`integrations/build/agentbridge`. Local reproduction:

```sh
cd integrations
npm ci
npm run check
```

## Remaining activation and release work

The full SDK audit now exits 1 with **eight affected dependency records**:
four moderate and four low, with **zero high/critical** and no Zod/qs records.
The remaining findings trace to the unchanged browserify/glob/minimatch and
elliptic chains. These counts include propagated findings, not eight distinct
exploits. The earlier exact-pin run recorded 13; the fresh immediate pre-trial
snapshot was 10. The [detailed audit](sdk-dependency-audit-2026-11-03.md) preserves
both snapshots and the controlled trial's verification.

Public TLS/routing, real credentials, authenticated checks against the selected
public URLs, two Go account connections, and real Prompt Rewriter behavior remain
activation prerequisites. Test both sources available, AgentBridge unavailable,
and an unknown Cortex agent; verify clear origin labels and honest missing-
context disclosure. The consumer instructions are in the connector runbook.

No application commit, history merge/rewrite, deployment, publication, DNS/tunnel
change, global injector update, production restart or live database migration was
performed. The build-hostname and SDK-entry decisions do not authorize those
operations. Other agents' unrelated changes were preserved.
