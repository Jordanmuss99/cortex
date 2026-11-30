# Superhuman Go connector - Cortex

Connects Superhuman Go's **Prompt Rewriter** to the CORTEX read-only memory MCP endpoint
so it can recall relevant memories before rewriting a prompt.

- Backend: `src/mcp/http-server.ts` (`POST /mcp`), gated by `CORTEX_MCP_TOKEN` (Bearer).
- Exposed tools: `cortex_search`, `cortex_recall`, `cortex_init`,
  `cortex_prompt_context`. Restricted HTTP calls are read-only in execution as
  well as their MCP annotations.
- Search tools: `cortex_search`, `cortex_recall`. The context digest contains
  Cortex memory only.
- Selected build target: `https://cortex.obsidiannetwork.au/mcp`.
- Authentication and network access are scoped to `cortex.obsidiannetwork.au`,
  not its sibling AgentBridge host.

Build and validate from the parent [connector workspace](../README.md). Its
runbook separates local verification from endpoint activation and publication.
