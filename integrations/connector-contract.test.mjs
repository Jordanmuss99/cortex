import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const connectors = [
  {
    name: "Cortex",
    artifact: "cortex",
    endpointUrl: "https://cortex.obsidiannetwork.au/mcp",
    host: "cortex.obsidiannetwork.au",
    searchToolNames: ["cortex_search", "cortex_recall"],
  },
  {
    name: "AgentBridge",
    artifact: "agentbridge",
    endpointUrl: "https://ab.obsidiannetwork.au/api/mcp",
    host: "ab.obsidiannetwork.au",
    searchToolNames: ["agentbridge_prompt_context"],
  },
];

for (const connector of connectors) {
  test(`${connector.name} build targets its selected service and credential scope`, async () => {
    const metadata = JSON.parse(
      await readFile(
        new URL(`build/${connector.artifact}/metadata.json`, import.meta.url),
        "utf8",
      ),
    );

    const server = metadata.mcpServers.find((item) => item.name === connector.name);

    assert.ok(server, "The selected MCP server must be present in the built Pack.");
    assert.equal(server.endpointUrl, connector.endpointUrl);
    assert.deepEqual(new Set(server.searchToolNames), new Set(connector.searchToolNames));
    assert.equal(metadata.defaultAuthentication.type, "HeaderBearerToken");
    assert.equal(metadata.defaultAuthentication.networkDomain, connector.host);
    assert.deepEqual(new Set(metadata.networkDomains), new Set([connector.host]));
  });
}
