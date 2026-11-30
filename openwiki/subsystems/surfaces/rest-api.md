---
type: subsystem
title: REST API Surface
description: The Express /api/v1 HTTP surface — its eight routers, the behaviors unique to REST search (CA3 blending plus mandatory markLabile), inline-copy ingestion, error conventions, and the version-string drift.
tags: [rest, api, express, endpoints, search, ingest, graph]
sources:
  - id: openwiki-source-564c54d14c868b56e7146383
    resource: repo://src/api/dream.ts
  - id: openwiki-source-f2366aa6247592228229a49b
    resource: repo://src/api/graph.ts
  - id: openwiki-source-61c0a1f48b9a79338c1590bd
    resource: repo://src/api/health.ts
  - id: openwiki-source-5d96b08c026725e1da7ec0ed
    resource: repo://src/api/ingest.ts
  - id: openwiki-source-03c77b6b44c58dfa20929d38
    resource: repo://src/api/procedural.ts
  - id: openwiki-source-b0fb63978e9187d6cb16d827
    resource: repo://src/api/recall.ts
  - id: openwiki-source-777ba2d478077176fe042a6f
    resource: repo://src/api/reconsolidate.ts
  - id: openwiki-source-e5a6338a92aa6c5791230c17
    resource: repo://src/api/search.ts
  - id: openwiki-source-d1fbef09192ffbab6eff0bc2
    resource: repo://src/index.ts
  - id: openwiki-source-601e9023989c0c753f2694ad
    resource: repo://src/lib/version.ts
  - id: openwiki-source-c07c8997543bf1c082ac701c
    resource: repo://src/mcp/http-server.ts
  - id: openwiki-source-8a777d9f703caef5db943b21
    resource: repo://src/reconsolidation/index.ts
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# REST API Surface

This page answers: which HTTP endpoints exist, which REST behaviors differ from the MCP transports (they're not interchangeable), and what conventions errors and agent resolution follow.

Mounted in `src/index.ts` on the same Express app as `/mcp`: CORS enabled, global JSON body cap **10 MB**, listen `CORTEX_API_PORT || PORT ?? 4000` (moved off 3100 so the OmO dashboard can coexist; EADDRINUSE exits with a message naming the variable); `initDatabase()` failure degrades rather than blocks ("some endpoints will fail").

## Endpoint map (from route mounts and handlers)

| Endpoint | Router behavior |
|---|---|
| `POST /api/v1/search` | `hybridSearch(agent.id, query, limit)` — requires `query` + `agentId`; returns results with full `scoreBreakdown` (cosine/text/recency/resonance/priority/emotional/ca3). |
| `POST /api/v1/recall` | budget assembly: top-50 search, 80/20 memory/artifact split, default 4000 tokens; returns `{context, memories, artifacts, tokenCount, tokenBudget}`. |
| `POST /api/v1/ingest` | full cognitive pipeline **inline** (chunk→embed→entities→DG/CA1→store→valence→synapses); accepts optional caller `entities`/`semanticTags` **merged** with auto-extracted; `sourceType` default `api`, `priority` default 2. |
| `POST /api/v1/reconsolidate` | resolves the requesting `agentId` first (**404 if unknown**, mirroring the other routers) and passes its numeric id as the update scope; `not_found`→404, `not_labile`/`window_closed`→**409** with distinct messages. |
| `GET /api/v1/reconsolidate/labile?agentId=` | currently-labile memory ids. |
| `GET/POST /api/v1/procedural`, `POST /api/v1/procedural/retrieve`, `POST /api/v1/procedural/:id/execute`, `PATCH /api/v1/procedural/:id` | procedural layer over `storeProcedural/retrieveProcedural/recordExecution/refineProcedural`; GET lists active skills by name. |
| `GET /api/v1/graph?agentId=&limit=` | full memory graph JSON for the 3D dashboard (`dashboard/cortex-graph.html`): default limit 15,000, hard max 50,000; nodes fetched priority-first so important ones survive truncation; each tagged with one of eight keyword-classified categories and a mapped source type. |
| `POST /api/v1/dream` | triggers `runDreamCycle` synchronously; unknown agent 404; `cycleType` validated against the six engine values (400 otherwise) as of 2026-11-06. |
| `GET /api/v1/health`, `GET /api/v1/status[?agentId=]` | liveness; stats (counts, avg resonance, status/source breakdowns, last dream, agent count). |
| `GET /` | static service descriptor. |

## Conventions (uniform across routers)

- **Agent resolution never provisions**: every router looks up `agents.external_id` directly and answers **404 `Agent '<id>' not found`** — unlike stdio MCP's auto-create and unlike `resolveAgent`. Missing required fields → 400 with a naming message; unexpected throws → logged + generic 500 (no internals leaked).
- Search/recall/ingest all take JSON bodies; `agentId` here means the *external* id string.
- No authentication on `/api/v1/*` — these are trusted-local/behind-proxy endpoints by construction; the authenticated surface is `/mcp` only. Docker/compose and Vercel expose them as-is, and vercel.json routes `/api/(.*)` publicly, so exposing REST to the internet is a design decision to make explicitly, not a default.

## What only REST does

1. **CA3 pattern completion** — blended `+0.3·activation` with re-sort (`hybridSearch` is exported and is the *only* CA3 consumer).
2. **`markLabile()` — mandatory, unwrapped.** Recall opens reconsolidation windows only through REST search; the deliberate loudness (postmortem: silent failure caused the April 2026 7-day stall) makes this the behavioral fork agents must know: MCP-only usage means memories never become labile and `cortex_reconsolidate` will always answer `not_labile`.
3. Access-count telemetry covers hybrid ∪ CA3 ids (MCP stdio counts hybrid results only).

## Version reporting (drift resolved 2026-11-06)

Root descriptor, health and status previously hardcoded three different strings (2.2.0 / 0.1.0 / 0.1.0 vs package 2.4.0); all now derive from the single `PACKAGE_VERSION` in `src/lib/version.ts`. The root's endpoint list remains accurate against the mounts, including the labile GET.

Related: The Memory Pipeline · Hybrid Search and Recall · Runtime Surfaces · Memory Reconsolidation · Environment and Deployment.
