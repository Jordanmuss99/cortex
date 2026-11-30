---
type: architecture
title: Runtime Surfaces and Entrypoints
description: CORTEX's five process entrypoints — REST API, stdio MCP server, Streamable HTTP MCP endpoint, file watcher, dream CLI — their startup sequences, ports, guards, and the shared database layer they all converge on.
tags: [entrypoints, runtime, processes, rest, mcp, watcher, dream-cli]
sources:
  - id: openwiki-source-61c0a1f48b9a79338c1590bd
    resource: repo://src/api/health.ts
  - id: openwiki-source-efbedc71e4dbe94fd1c4d3b3
    resource: repo://src/db/index.ts
  - id: openwiki-source-d760c3b96ceab0963ab76a3f
    resource: repo://src/dream/dream-cycle.ts
  - id: openwiki-source-d1fbef09192ffbab6eff0bc2
    resource: repo://src/index.ts
  - id: openwiki-source-601e9023989c0c753f2694ad
    resource: repo://src/lib/version.ts
  - id: openwiki-source-c07c8997543bf1c082ac701c
    resource: repo://src/mcp/http-server.ts
  - id: openwiki-source-58d6268974199194888de10a
    resource: repo://src/mcp/server.ts
  - id: openwiki-source-42f2c6257f228f0b84a229fe
    resource: repo://src/watcher.ts
generated: { by: "qoder", at: "2026-11-06T04:24:03.200Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# Runtime Surfaces and Entrypoints

This page answers: what can actually be launched, in what startup order, on which ports, and what each surface shares with the others.

All surfaces are TypeScript ESM executed directly from source via `tsx` (no build step required in dev; `npm run build` emits `dist/` for `npm start`). All of them import the same `src/db/index.ts` singleton — one connection pool, one schema, one migration path — so no surface holds private state; the PostgreSQL database is the only coordination point.

## 1. REST API — `src/index.ts` (`npm run dev` / Docker CMD / Vercel)

Startup: dotenv → Express app with CORS and 10 MB JSON bodies → mount eight routers under `/api/v1` (search, recall, ingest, reconsolidate, procedural, graph, dream, health last as catch-all prefix) → two MCP mounts (`GET /.well-known/oauth-protected-resource`, `POST /mcp` with 1 MB JSON cap) → `listen(CORTEX_API_PORT || PORT || 4000)` — the API moved off 3100 because the OmO 3D dashboard owns that port by default, and a busy port now exits with an `EADDRINUSE` message naming the variable to change instead of a stack trace.

`start()` calls `initDatabase()` inside try/catch: a database failure logs "Starting without database — some endpoints will fail" and the server still boots. All reported version strings (root descriptor, health, status, MCP `SERVER_INFO`) derive from the single `PACKAGE_VERSION` in `src/lib/version.ts`, which reads `package.json` once — the historical three-way drift (0.1.0 / 2.2.0 / 2.4.0) was resolved on 2026-11-06.

## 2. stdio MCP server — `src/mcp/server.ts` (`npm run mcp`, `npx tsx src/mcp/server.ts`)

The agent-facing surface (Claude Code, Cursor, any MCP client). Structure:

- `createServer()` wraps `new McpServer(SERVER_INFO)`; `registerTools(server, opts?)` registers **every** `cortex_*` tool on any McpServer instance.
- `main()` (guarded by `import.meta.url === pathToFileURL(process.argv[1]).href` at the file's end, so importing the module for tests or the HTTP adapter does **not** start stdio or touch the database) runs `initDatabase()` with a warning-only catch, connects `StdioServerTransport`, and logs to **stderr** so stdout stays clean for JSON-RPC.
- Lifecycle hardening: stdin `end`/`close`/`error` handlers self-terminate the process because on Windows killing the launching cmd.exe does not reliably kill this child — the fix for a process/connection leak (commit `4e85027`).

## 3. Streamable HTTP MCP — mounted on the REST process (`/mcp`)

Not a separate process: `src/mcp/http-server.ts`'s `handleMcpRequest` runs inside surface 1. Per request: OPTIONS short-circuit, POST-only (405 otherwise), `authenticate()` (OAuth JWT verify or static bearer, fail-closed), then a **fresh** `createServer()` + `registerTools(server, { only: CORTEX_READ_ONLY_TOOLS })` + stateless `StreamableHTTPServerTransport` (`sessionIdGenerator: undefined`, `enableJsonResponse: true` — no SSE, no session bookkeeping, no cross-request leakage). Details on the HTTP MCP Endpoint page.

## 4. File watcher — `src/watcher.ts` (`npm run watch`)

Long-running daemon for a workspace: `initDatabase()` → ensure/create the agent named by `argv[2]` (default `arlo`) → chokidar-watch `memory/`, `MEMORY.md`, `STANDING-ORDERS.md`, `context/telegram`, `context/limitless`, `logs` under `CORTEX_WORKSPACE` with `awaitWriteFinish` stability 2 s → on add/change queue `.md` re-ingestion with a **5-minute per-file debounce**, routing by path to `ingestTelegramFile`/`ingestLimitlessFile`/`ingestFile`. SIGINT closes the watcher. Errors per file are logged, not fatal.

## 5. Dream cycle CLI — `src/dream/dream-cycle.ts` (`npm run dream`)

Same file exports `runDreamCycle`, and when executed directly (`argv[1]` ends with dream-cycle.ts/js) it runs a cron-friendly one-shot: `initDatabase()`, resolve `argv[2]` agent (default `arlo`; **exit 1 if unknown** — unlike the watcher, it never provisions), run `argv[3]` cycle type (default `full`), print final stats JSON, `process.exit(0)`. Designed for nightly scheduling; the REST `POST /api/v1/dream` and `cortex_dream` tool are the synchronous in-process triggers.

Also script-shaped: `src/ingestion/ingest-markdown.ts` has its own direct-run corpus CLI, and `scripts/` holds backfill/migration one-shots.

## Shared layer contract

| Concern | Shared implementation |
|---|---|
| Connection + Neon shim | `src/db/index.ts` (single module instance per process) |
| Startup migrations | `initDatabase()` — idempotent, run by surfaces 1, 2, 4, 5 |
| Hybrid scoring | `runHybridSearch` (single MCP source for all three read tools) / REST `hybridSearch` |
| Tool definitions | `registerTools` — identical set for stdio and the HTTP allowlist-filtered instance |
| Tokenization | `chunker.countTokens` for chunking, budgets, digests |

Consequence for debugging: a behavior seen on one surface (counter updates, agent provisioning) may be absent on another because of the `opts.only`/router-level guards, not because of a bug — see Multi-Agent Isolation and Hybrid Search pages for the asymmetry tables.

Related: The Memory Pipeline · HTTP MCP Endpoint and Authentication · stdio MCP Tool Surface · Environment and Deployment.
