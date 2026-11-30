import * as sdk from "@superhuman/plugins-sdk";

// Consumer-side connector; Cortex itself remains memory-only.
export const pack = sdk.newPack();

pack.addMCPServer({
  name: "Cortex",
  endpointUrl: "https://cortex.obsidiannetwork.au/mcp",
  searchToolNames: ["cortex_search", "cortex_recall"],
});

pack.setUserAuthentication({
  type: sdk.AuthenticationType.HeaderBearerToken,
  networkDomain: "cortex.obsidiannetwork.au",
});

pack.addNetworkDomain("cortex.obsidiannetwork.au");
