# Superhuman Go connector - AgentBridge

Connects Prompt Rewriter to read-only session and fleet context independently of
Cortex's memory connector.

- Selected build target: `https://ab.obsidiannetwork.au/api/mcp`.
- Exposed tools: `agentbridge_list_sessions`, `agentbridge_inspect_session`,
  `agentbridge_read_session_transcript`, `agentbridge_get_fleet_pulse`,
  `agentbridge_prompt_context`.
- The user selected `agentbridge_prompt_context` as this Pack's search entry;
  its output remains session context, not Cortex memory. The SDK also permits
  omitting the field, but rejects an explicitly empty list. The selected
  registration and the other four MCP tools are unchanged.
- Authentication and network access are scoped to `ab.obsidiannetwork.au`.
  Use a distinct AgentBridge token, never the Cortex connection's token.

The backend remains in the AgentBridge repository. This workspace is the
canonical pair of consumer definitions; it does not replace or modify that
repository's existing work.

See the parent [connector runbook](../README.md) for local checks and activation
prerequisites.
