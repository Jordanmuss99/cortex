# Files

- [HTTP MCP Endpoint and Authentication](http-mcp-endpoint.md) - The remote read-only /mcp surface — four-tool allowlist as the trust boundary, stateless Streamable HTTP transport decisions, OAuth 2.1 resource-server verification with audience binding, static bearer fallback, and fail-closed behavior.
- [cortex_prompt_context Digest](prompt-context-digest.md) - The one-shot memory-context digest tool — hybrid rows plus aggregated entities plus P0/P1 constraints composed by a pure budget-enforced formatter, with hard token-budget validation before any memory access and a memory-only (never session) contract.
- [REST API Surface](rest-api.md) - The Express /api/v1 HTTP surface — its eight routers, the behaviors unique to REST search (CA3 blending plus mandatory markLabile), inline-copy ingestion, error conventions, and the version-string drift.
- [stdio MCP Tool Surface](stdio-mcp-tools.md) - The full 29-tool cortex_* MCP surface served over stdio — registration mechanism, allowlist filtering shared with HTTP, per-tool responsibilities and annotations, lifecycle behavior, and the README-name drift.
