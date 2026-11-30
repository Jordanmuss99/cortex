import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { run } from "./store.mjs";

const server = new McpServer({ name: "cortex-local-mcp", version: "1.0.0" });
const workspace = z.string().min(1).describe("Absolute active workspace directory. Its OmO mapping selects the memory store.");
const content = z.string().trim().min(1).max(16000);
const search = { workspace, query: z.string().trim().min(1).max(3000), limit: z.number().int().min(1).max(20).optional() };

function register(name, description, inputSchema, readOnlyHint) {
  server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint } }, async args => ({
    content: [{ type: "text", text: JSON.stringify(run(name, args)) }],
  }));
}

register("cortex_init", "Resolve the current workspace and index its local OmO Cortex memory.", { workspace }, true);
register("cortex_self_check", "Check workspace mapping, native store readability and JSON integrity, and build the index.", { workspace }, true);
register("cortex_search", "Search this workspace's local OmO memory with the installed Cortex ranker.", search, true);
register("cortex_recall", "Recall matching local OmO memories, including their IDs and fingerprints.", search, true);
register("cortex_ingest", "Store a novel fact with OmO novelty gating.", { workspace, content }, false);
register("cortex_reconsolidate", "Update a memory returned by search using its current ID and fingerprint.", {
  workspace, id: z.number().int().positive(), fingerprint: z.string().regex(/^[0-9a-f]{64}$/), content,
}, false);

await server.connect(new StdioServerTransport());
