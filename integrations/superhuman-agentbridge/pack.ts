import * as sdk from "@superhuman/plugins-sdk";

// The selected search hook returns AgentBridge session context, not Cortex memory.
export const pack = sdk.newPack();

pack.addMCPServer({
  name: "AgentBridge",
  endpointUrl: "https://ab.obsidiannetwork.au/api/mcp",
  searchToolNames: ["agentbridge_prompt_context"],
});

pack.setUserAuthentication({
  type: sdk.AuthenticationType.HeaderBearerToken,
  networkDomain: "ab.obsidiannetwork.au",
});

pack.addNetworkDomain("ab.obsidiannetwork.au");
