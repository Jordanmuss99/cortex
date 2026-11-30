# Files

- [Database Schema and Data Model](database-and-data-model.md)
- [Hybrid Search, Recall and Pattern Completion](hybrid-search-and-recall.md) - How CORTEX scores memories on recall — the six-weight hybrid SQL used by REST and MCP, CA3 pattern-completion blending, token-budget recall, and the deliberate write asymmetries between transports.
- [Multi-Agent Isolation and Identity](multi-agent-isolation.md) - How CORTEX namespaces memories per agent via the agents table, why stdio auto-provisions agents but the restricted HTTP surface refuses unknown ones, and the project-vs-agent-vs-worktree identity rules from the ownership manifest.
- [The Memory Pipeline — Ingest to Recall](request-pipeline.md) - End-to-end flow of one memory through CORTEX — chunking, embedding, entity extraction, hippocampal encoding, valence analysis, synapse formation, storage — and the recall path back out, with each step's real symbol and failure semantics.
- [Runtime Surfaces and Entrypoints](runtime-surfaces.md) - CORTEX's five process entrypoints — REST API, stdio MCP server, Streamable HTTP MCP endpoint, file watcher, dream CLI — their startup sequences, ports, guards, and the shared database layer they all converge on.
- [Temporal Validity Model](temporal-validity.md) - How CORTEX tracks when a fact was true — valid_from/valid_until/superseded_by columns, what reconsolidation actually writes versus what the README claims, and how verbose search surfaces validity.
