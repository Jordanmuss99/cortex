---
type: quickstart
title: Quickstart
description: New-contributor path for CORTEX — install, configure environment, initialize the database, run each surface, store and retrieve a first memory, and run the test suite, with each command verified against package scripts or source.
tags: [quickstart, setup, onboarding, local-development, first-run]
sources:
  - id: openwiki-source-f317ee207e1653d2033c81a4
    resource: repo://CONTRIBUTING.md
  - id: openwiki-source-b79fbbd921df689b4bbdc82f
    resource: repo://docker-compose.yml
  - id: openwiki-source-787d942e66f12b1fe783ce2d
    resource: repo://jest.config.ts
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-d97749830960179eb596fb3b
    resource: repo://scripts/run-migrations.ts
  - id: openwiki-source-e5a6338a92aa6c5791230c17
    resource: repo://src/api/search.ts
  - id: openwiki-source-efbedc71e4dbe94fd1c4d3b3
    resource: repo://src/db/index.ts
  - id: openwiki-source-d1fbef09192ffbab6eff0bc2
    resource: repo://src/index.ts
  - id: openwiki-source-862cdab7e216a2bf61f6137c
    resource: repo://src/ingestion/embeddings.ts
  - id: openwiki-source-f4d7f47da4d1ce3c00f6eb5e
    resource: repo://src/ingestion/ingest-markdown.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# Quickstart

Goal: from clone to a stored-and-recalled memory in ~10 minutes. Commands are verified against `package.json` scripts and source (not every path was executed end-to-end on one machine — the DB-backed run steps require Postgres; the test suite *was* executed and passes: 9 suites / 92 tests).

## 0. Prerequisites

- **Node 22+** (`engines` requirement), npm
- **PostgreSQL 15+ with pgvector** — local, Docker, or Neon (Neon URLs are auto-detected and SSL-forced)
- An embedding path: `VOYAGE_API_KEY`, **or** local **Ollama** (the default provider when `EMBEDDING_PROVIDER` is unset — `mxbai-embed-large` at `http://localhost:11434`), **or** `OPENAI_API_KEY`

## 1. Install

```bash
git clone https://github.com/Rezzyman/cortex.git
cd cortex
npm install
cp .env.example .env
```

Edit `.env`: set `DATABASE_URL` (e.g. `postgresql://cortex:cortex@localhost:5432/cortex` for the compose DB) and at least one embedding key. Full variable semantics: Environment and Deployment.

**Alternative — Docker Compose** (not verified on this wiki's machine, which lacks Docker): `docker compose up` starts `pgvector/pgvector:pg16` on 5432 and the app on 4000, passing through `VOYAGE_API_KEY`/`ANTHROPIC_API_KEY` plus `CORTEX_MCP_TOKEN`/OAuth variables (empty defaults) — leave them unset and `/mcp` correctly stays fail-closed.

## 2. Initialize the database

```bash
npm run migrate        # = tsx scripts/run-migrations.ts → initDatabase()
```

Idempotent startup DDL ("pgvector extension enabled, schema migrations applied"): creates the vector extension, all cognitive tables, temporal-validity columns, and performance indexes including HNSW. Safe to re-run anytime; every surface also self-applies it.

## 3. Run a surface

| Need | Command | Endpoint |
|---|---|---|
| REST API | `npm run dev` (watch) or `npm start` (built) | `http://localhost:4000` — check `GET /api/v1/health` (3100 is the OmO dashboard's port) |
| MCP for agents (stdio, full 29 tools) | `npm run mcp` | speak MCP; register in your client: |
| Remote read-only MCP | included in `npm run dev` once `CORTEX_MCP_TOKEN` is set | `POST /mcp` (401s fail-closed otherwise) |
| Auto re-ingest a workspace | `npm run watch [agentId]` | daemon over `CORTEX_WORKSPACE` paths |
| Dream cycle | `npm run dream [agentId] [cycleType]` | one-shot CLI |

`.mcp.json` registration (from README, matches `src/mcp/server.ts` behavior):

```json
{ "mcpServers": { "cortex": {
  "command": "npx", "args": ["tsx", "src/mcp/server.ts"],
  "env": { "DATABASE_URL": "[REQUIRED ENVIRONMENT VARIABLE]", "VOYAGE_API_KEY": "[REQUIRED ENVIRONMENT VARIABLE]" }
} } }
```

## 4. First memory in, first memory out

From an agent session (recommended): register the MCP server shown below, call `cortex_init` first, store with `cortex_ingest` — stdio auto-creates unknown agents — and retrieve with `cortex_search`:

```jsonc
// cortex_ingest arguments
{ "content": "DECISION_1: CORTEX uses hybrid 6-weight scoring",
  "agent_id": "demo", "source": "quickstart", "priority": 1 }
```

Prefer curl? Note REST ingest **404s until the agent row exists** (it never provisions) — create the agent via one stdio MCP call first, then:

```bash
curl -s localhost:4000/api/v1/search -H 'content-type: application/json' \
  -d '{"agentId":"demo","query":"hybrid scoring"}'
```

Bulk bootstrap: `npm run ingest [agentId]` ingests the whole V1 corpus layout (`MEMORY.md`, dated dailies, `context/telegram`, `context/limitless`, `logs`) under `CORTEX_WORKSPACE` — there is no single-file CLI flag; single files go through `cortex_ingest_file` or `POST /api/v1/ingest`.

## 5. Verify your checkout

```bash
npm test        # 9 suites / 92 tests — verified green 2026-11-06
npm run typecheck
```

Both must pass before a PR (CONTRIBUTING gate list). Test layout caveat: Jest only collects `src/__tests__/**/*.test.ts`.

## 6. Where next

- What actually happened to your text → **The Memory Pipeline**
- Why a search ranked that way → **Hybrid Search and Recall**
- Nightly maintenance → **Dream Cycle**
- Exposing memory to a hosted client → **HTTP MCP Endpoint** + **Environment and Deployment**
- Which README claims are current → **Known Limitations and Documentation Drift**
