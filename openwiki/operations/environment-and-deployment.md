---
type: operations
title: Environment and Deployment
description: CORTEX configuration and hosting — every environment variable and what fails without it, Docker Compose topology, Vercel routes for the MCP surface, and the Neon serverless path.
tags: [configuration, env, docker, vercel, neon, deployment, operations]
sources:
  - id: openwiki-source-5f5b95b3d6a215fa02ceb945
    resource: repo://.env.example
  - id: openwiki-source-b79fbbd921df689b4bbdc82f
    resource: repo://docker-compose.yml
  - id: openwiki-source-bb1ebe868e35e9e500714501
    resource: repo://Dockerfile
  - id: openwiki-source-e9e973abbb9e8fcb9fc49311
    resource: repo://docs/cortex-decisions.md
  - id: openwiki-source-fe5a16a705a3fdc7ce6f5e4b
    resource: repo://integrations/superhuman-cortex/pack.ts
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-efbedc71e4dbe94fd1c4d3b3
    resource: repo://src/db/index.ts
  - id: openwiki-source-862cdab7e216a2bf61f6137c
    resource: repo://src/ingestion/embeddings.ts
  - id: openwiki-source-27db346e65e61e0fb04828d9
    resource: repo://src/lib/llm.ts
  - id: openwiki-source-ede9e2977ace846c05eec686
    resource: repo://src/mcp/auth.ts
  - id: openwiki-source-55831e92f29f8b3e9d43f58b
    resource: repo://vercel.json
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# Environment and Deployment

This page answers: what must be set for each surface to work, what silently degrades versus fails closed when it isn't, and which deployment topologies are actually wired in-tree.

## Environment variables

From `.env.example` (copy to `.env`; dotenv loads automatically in every entrypoint):

| Variable | Required | Effect when unset |
|---|---|---|
| `DATABASE_URL` | **yes** | `src/db/index.ts` reads it at import (`!` assertion); REST still boots but endpoints fail; MCP stdio logs a warning at init. A URL containing `neon.tech` switches the driver path to `ssl: require`. |
| `VOYAGE_API_KEY` or `OPENAI_API_KEY` or Ollama | one | Embedding calls fail → ingest/search break. Provider default is **Ollama** (`EMBEDDING_PROVIDER` unset ⇒ `ollama` at `http://localhost:11434`), Voyage recommended for quality. |
| `ANTHROPIC_API_KEY` | optional | Dream consolidation summaries and LLM NER fall back; `CORTEX_LLM_PROVIDER` selects anthropic (default) / openai / openrouter, model auto-detected unless `CORTEX_LLM_MODEL` set (`src/lib/llm.ts`). |
| `CORTEX_LLM_ENTITIES=true` | optional | Adds Claude semantic NER to ingest (~$0.001/ingest); default is regex-only and free. |
| `CORTEX_WORKSPACE` | optional | Root for watcher paths and `ingestCorpus`; defaults to `process.cwd()`. |
| `EMBEDDING_PROVIDER` / `EMBEDDING_MODEL` / `OLLAMA_URL` | optional | Provider selection; dimension is pinned 1024 either way. |
| `PORT` / `CORTEX_API_PORT` | optional | REST listen port: `CORTEX_API_PORT || PORT || **4000**` — the API default moved off 3100 so the OmO dashboard can own it. |
| `CORTEX_MCP_TOKEN` | for remote MCP | `/mcp` **fails closed** — every request 401s — when neither this static bearer nor OAuth is configured. Generate distinct high-entropy values; never reuse another service's secret. |
| `CORTEX_MCP_PUBLIC_URL` | for OAuth | Canonical resource URI (must equal the token `aud` and the public URL). |
| `CORTEX_OAUTH_ISSUER` | for OAuth | IdP issuer; tokens are verified, not minted (managed IdP only). |
| `CORTEX_OAUTH_JWKS_URI` | optional | Otherwise discovered via RFC 8414 from the issuer. |

OAuth is enabled only when **both** `CORTEX_MCP_PUBLIC_URL` and `CORTEX_OAUTH_ISSUER` are set; otherwise the endpoint is static-bearer-only, and `/.well-known/oauth-protected-resource` returns 404 by design. `.env.example` closes with the boundary note: Cortex tools are memory-only — AgentBridge is configured in its own connector, and combined context belongs to the consuming client. Legacy `AGENTBRIDGE_MCP_*` variables have no effect on Cortex runtime (negatively tested).

Never commit real values; `.env` is git-ignored, `.env.example` carries placeholders only.

## Topology 1 — local development

`npm install && cp .env.example .env` → `npx tsx scripts/run-migrations.ts` → surfaces via `npm run dev` (REST :4000), `npm run mcp` (stdio), `npm run watch`, `npm run dream`. Node **22+** is an engines requirement; scripts run TS directly through tsx (no build needed). `npm run db:generate/migrate/push/studio` wrap drizzle-kit against `drizzle.config.ts`.

## Topology 2 — Docker Compose

`docker-compose.yml` defines `db` (image `pgvector/pgvector:pg16`, user/pass/db all `cortex`, port 5432 published, named volume `cortex_data`) and `cortex` (build from `Dockerfile`, depends_on db, `DATABASE_URL` fixed to the compose network, `CORTEX_API_PORT: 4000` with a `4000:4000` mapping, and pass-through from the host shell of `VOYAGE_API_KEY`/`ANTHROPIC_API_KEY` plus `CORTEX_MCP_TOKEN` and the OAuth variables). The Dockerfile is `node:22-alpine`, installs all deps, typechecks at image-build time (`npx tsc --noEmit`), and runs `npx tsx src/index.ts`.

> Auth posture note: the compose environment block explicitly forwards the MCP auth variables with empty defaults — unset still means `/mcp` fails closed (401 by design); set them in the host shell/env file to enable the remote read-only surface on this topology. The compose DB credentials are dev-defaults, not production secrets.

## Topology 3 — Vercel + Neon (the hosted MCP path)

`vercel.json` builds `src/index.ts` with `@vercel/node` and routes exactly three entry classes: `/.well-known/oauth-protected-resource`, `/mcp`, and `/api/(.*)`. With `DATABASE_URL` pointed at Neon, `src/db/index.ts` detects `neon.tech`, forces SSL, and the `.rows/.rowCount` shim makes the entire raw-SQL codebase run on the serverless HTTP driver — hosting is a supported path, not a hack. Caveats recorded in the integration plan: Neon + pgvector hybrid-SQL behavior under the serverless driver is a named pre-Go-wiring gate (R8), and startup migrations run inside `initDatabase()` per cold start, so first-request latency includes them.

The plan's original D3 decision (host Cortex on Vercel + Neon) matches what's in-tree; the Superhuman Go connector build targets (`https://cortex.obsidiannetwork.au/mcp`) select a build definition, **not** evidence of a live deployment — TLS, routing, and token forwarding remain activation prerequisites.

## Health and first-line debugging

`GET /api/v1/health` (process alive), `GET /api/v1/status?agentId=…` (memory/synapse counts, resonance, breakdowns, last dream). MCP stdio logs go to stderr — stdout is JSON-RPC only. A 401 on `/mcp` with no config means fail-closed is working, not broken; check which auth mode is intended first.

Related: Runtime Surfaces and Entrypoints · HTTP MCP Endpoint and Authentication · Quickstart · Migrations and Operational Scripts.
