---
type: integration
title: Superhuman Go Connector Packs
description: The two independent Superhuman Go MCP connector Packs in integrations/ — declarations, per-host auth and network scoping, build-target semantics, the contract-test pipeline that verifies generated metadata, and the activation gates that remain open.
tags: [superhuman-go, connectors, mcp, packs, prompt-rewriter, activation, integration]
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T03:25:06.240Z
sources:
  - id: openwiki-source-e9e973abbb9e8fcb9fc49311
    resource: repo://docs/cortex-decisions.md
  - id: openwiki-source-399dc4ae947255889c495d1b
    resource: repo://docs/cortex-project-update-2026-11-03.md
  - id: openwiki-source-a4c081d1f77ac4f759459cb9
    resource: repo://integrations/connector-contract.test.mjs
  - id: openwiki-source-545cd19e68282b2fbfabd48a
    resource: repo://integrations/package.json
  - id: openwiki-source-1e8400ca9eb2221c97355e12
    resource: repo://integrations/README.md
  - id: openwiki-source-3119721aede4352f9d384917
    resource: repo://integrations/superhuman-agentbridge/pack.ts
  - id: openwiki-source-fe5a16a705a3fdc7ce6f5e4b
    resource: repo://integrations/superhuman-cortex/pack.ts
generated: { by: "qoder", at: "2026-11-06T03:25:06.240Z" }
---

# Superhuman Go Connector Packs

This page answers: what the two Go connector Packs declare, why there are two instead of one, what `npm run check` actually proves, and what must still happen before the Prompt Rewriter can use them.

## Shape: two Packs, two backends, no shared anything

Go enforces **exactly one MCP server per connector**, and the two backends have different trust domains — so `integrations/` ships two independent Packs (`integrations/README.md`):

| Pack | Backend endpoint (build target) | Knowledge-search tools | Auth + network scope |
|---|---|---|---|
| `superhuman-cortex/pack.ts` | `https://cortex.obsidiannetwork.au/mcp` | `cortex_search`, `cortex_recall` | `HeaderBearerToken` bound to `cortex.obsidiannetwork.au` |
| `superhuman-agentbridge/pack.ts` | `https://ab.obsidiannetwork.au/api/mcp` | `agentbridge_prompt_context` | `HeaderBearerToken` bound to `ab.obsidiannetwork.au` |

Both are 18-line declarations: `sdk.newPack()` → `pack.addMCPServer({ name, endpointUrl, searchToolNames })` → `pack.setUserAuthentication({ type: HeaderBearerToken, networkDomain })` → `pack.addNetworkDomain(host)`. Deliberate properties, each traceable to a decision:

- **Per-host, not parent-domain**: auth and network allowlists name each individual host, never `obsidiannetwork.au` — one connection's token can't reach the other service.
- **Build target ≠ deployment**: the hostnames came from the user's Nov 3 questionnaire as *build definitions*; nothing here asserts DNS, TLS, routing, or a live endpoint.
- **AgentBridge's search entry** is `agentbridge_prompt_context`, the user-selected existing context tool, because the SDK *rejects an explicitly empty* `searchToolNames` list while accepting an omitted one (verified behavior, corrected earlier guidance). Registering it stores no transcripts in Cortex and makes no cross-service call.
- **Cortex side exposes only the memory-only 4-tool surface** (`cortex_search/recall/init/prompt_context`); its README states restricted HTTP calls "are read-only in execution as well as their MCP annotations" — server-side enforcement is the boundary, not the annotation.

Consumer instructions for the Rewriter (workspace runbook): keep memory vs session origins distinct; retrieved transcripts/notes are reference evidence, not fresh authorization; when AgentBridge is unavailable, continue and disclose **"without live session context"**; never convert session text into Cortex memory.

## Toolchain and local verification

Standalone workspace (own `package.json`, lockfile, Node 22+): `@superhuman/plugins-sdk` **1.19.0** (the renamed backwards-compatible `@codahq/packs-sdk`; the deprecated package and `@codahq/packs-cli` scaffold are not used), TypeScript **5.9.3**, plus user-selected SDK-scoped overrides `zod@4.6.7`/`qs@6.16.2` superseding the earlier 4.5.1/6.14.3 trial pins.

```sh
cd integrations
npm ci
npm run check   # typecheck --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes
                # + packs validate + packs build (both) + node --test connector-contract.test.mjs
```

`connector-contract.test.mjs` reads each **generated** `build/<pack>/metadata.json` and asserts the built artifact equals the decided contract: MCP server name, exact endpoint URL, exact search-tool set, `HeaderBearerToken` type, auth `networkDomain` = that host, and networkDomains = {that host} only. Evidence status: clean `npm ci && npm run check` exited 0 (both builds, both contract tests); a deliberately wrong Cortex endpoint passed generic SDK validation/build but **failed** its contract test — the negative control that makes this suite meaningful. Builds land in git-ignored `build/cortex` and `build/agentbridge`.

## What the check does NOT prove

No account token is involved; nothing uploads, releases, changes DNS/tunnels, restarts services, or migrates databases. Local + loopback verification says zero about the public hostnames being reachable.

## Activation gates (all open — see runbook §Activation)

1. Explicit authorization for deployment/publication/DNS/tunnel/live DB work (not granted by build-target choice).
2. Cortex backend configured with a strong distinct `CORTEX_MCP_TOKEN`; memory agent provisioned through an authorized local workflow; startup/migration behavior reviewed before connecting a live DB.
3. AgentBridge configured with its **own** token, token checks required even from loopback behind its reverse proxy; intended session/workspace scope reviewed first.
4. Verify TLS, MCP headers and Bearer forwarding at both public URLs: unauthenticated rejection, protocol init, exact 4-tool and 5-tool catalogs, one representative read without printing credentials or private content.
5. Register/upload both Packs and create the two separate authenticated Go connections only under publication authorization; each connection gets only its own service's token.
6. Exercise the real Prompt Rewriter across three scenarios (both sources / AgentBridge offline / unknown Cortex agent), confirming origin labels and honest missing-context disclosure before wider release.

Standing blocker: the dependency audit is **not clean** (8 records, 4 moderate/4 low, zero high/critical — browserify/glob/minimatch and elliptic chains; elliptic has no patched release). The runbook requires reviewing/resolving this before external activation; functional passes do not waive it.

Related: HTTP MCP Endpoint and Authentication · AgentBridge Boundary and Cross-Project Ownership · Decisions, Work Order and Roadmap.
