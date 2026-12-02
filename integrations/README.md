# Local Cortex Integrations

This directory contains local client integrations for OmO Cortex memory:

- [`local-mcp/`](./local-mcp/server.mjs): Client-agnostic stdio MCP server (`cortex-local-mcp`) connecting any local MCP client to this workspace's OmO Cortex store (`~/.omo/memory/agents/<namespace>`).
  - Exposes `cortex_init`, `cortex_self_check`, `cortex_search`, `cortex_recall`, `cortex_ingest`, and `cortex_reconsolidate`.
  - Uses file-level cross-process SQLite locking (`cortex-local-*.lock.sqlite`), staged atomic two-file publishing, and a `.cortex-local-pending.json` crash-recovery journal (with legacy `.codex-cortex-pending.json` replay support).
  - Sets `source` on ingested facts via `CORTEX_LOCAL_MCP_SOURCE` (default: `"local-mcp"`).

## Verification

From the repository root (Node `>= 22`):

```sh
node --test integrations/local-mcp/server.test.mjs
```

Cortex remains strictly memory-only across all MCP surfaces.
