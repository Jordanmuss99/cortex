---
type: subsystem
title: HTTP MCP Endpoint and Authentication
description: The remote read-only /mcp surface — four-tool allowlist as the trust boundary, stateless Streamable HTTP transport decisions, OAuth 2.1 resource-server verification with audience binding, static bearer fallback, and fail-closed behavior.
tags: [mcp, http, streamable-http, oauth, authentication, security-boundary, jwt, rfc-9728]
sources:
  - id: openwiki-source-e3f57847a071e2968125129c
    resource: repo://src/__tests__/mcp-auth.test.ts
  - id: openwiki-source-9761781f120af4100f8098e2
    resource: repo://src/__tests__/mcp-memory-boundary.test.ts
  - id: openwiki-source-d1fbef09192ffbab6eff0bc2
    resource: repo://src/index.ts
  - id: openwiki-source-ede9e2977ace846c05eec686
    resource: repo://src/mcp/auth.ts
  - id: openwiki-source-c07c8997543bf1c082ac701c
    resource: repo://src/mcp/http-server.ts
  - id: openwiki-source-55831e92f29f8b3e9d43f58b
    resource: repo://vercel.json
generated: { by: "qoder", at: "2026-11-06T03:25:06.240Z" }
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T04:24:03.200Z
---

# HTTP MCP Endpoint and Authentication

This page answers: what the remote surface exposes, why each transport choice is what it is, how a request gets authenticated, and where the enforcement actually lives.

## The allowlist *is* the trust boundary

`src/mcp/http-server.ts` declares `CORTEX_READ_ONLY_TOOLS = {cortex_prompt_context, cortex_search, cortex_recall, cortex_init}` and registers the shared tool module through `registerTools(server, { only: CORTEX_READ_ONLY_TOOLS })` — everything else in the 29-tool surface (ingest, dream, reconsolidate, skills, self-awareness) is **not constructible** over HTTP. Per-request a *fresh* `McpServer` + `StreamableHTTPServerTransport` is built with:

- `sessionIdGenerator: undefined` — **stateless**: no `Mcp-Session-Id` bookkeeping, no cross-request leakage (the mitigation for plan risk R3);
- `enableJsonResponse: true` — plain `application/json`, never SSE: Go and the connector contract can't consume streams, and a negative test culture says "confirm we never emit `text/event-stream`";
- `res.on("close")` closes transport + server; failures answer 500 only if headers aren't sent yet.

Method policy: `OPTIONS` → 204, anything but `POST` → 405 with `Allow`. The mount lives on the REST process (`src/index.ts`: `POST /mcp` with a 1 MB JSON cap, distinct from the API's 10 MB) and `vercel.json` routes both `/mcp` and the metadata path.

Request-side restrictions (enforced in the shared tools via the `only` flag): unknown agents are **rejected, never provisioned**; `cortex_search` updates **no access counters**; and prompt-context fetches **no session services** — all four negatively tested with real protocol calls (see Multi-Agent Isolation, Testing evidence).

## Authentication model (`src/mcp/auth.ts`)

Cortex is an OAuth 2.1 **resource server only**: a managed IdP (Auth0/Stytch/Cloudflare Access/…) mints JWTs; Cortex *verifies* — no hand-rolled authorization server. `authenticate(req)` order:

1. **OAuth path** (only when both `CORTEX_MCP_PUBLIC_URL` and `CORTEX_OAUTH_ISSUER` are set): `jwtVerify` via `jose` against the remote JWKS with issuer match, **RFC 8707 audience binding** (`aud` must equal the canonical resource URI — tokens minted for other services are rejected), 5 s clock tolerance. JWKS URI explicit or RFC 8414-discovered from `<issuer>/.well-known/oauth-authorization-server`, cached per-URI (`resetKeySetCache()` for rotation/tests).
2. **Static fallback**: `CORTEX_MCP_TOKEN` compared with `timingSafeEqual` over length-checked buffers. Any bearer that isn't a JWT this AS signed *falls through* to the static check rather than 401-ing immediately.
3. **Fail closed**: nothing configured → every request 401s; the error never reveals which path failed.

401 responses carry `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource"` (origin derived from `x-forwarded-host`, so it works behind tunnels/Vercel domains); that public metadata route answers RFC 9728 PRM `{resource, authorization_servers:[issuer], bearer_methods_supported:["header"], scopes_supported:["mcp:read"]}` when OAuth is configured and **404 by design** in static-bearer-only deployments (which is what Superhuman Go uses).

## Test evidence (`src/__tests__/mcp-auth.test.ts`)

Uses a locally generated RS256 keypair and `SignJWT`-minted tokens with an injected `keyResolver` (zero network): accepts matching iss+aud; **rejects wrong audience, wrong issuer, expired, and `alg:none` unsigned JWTs**; accepts OAuth-verified bearer; falls back to static when OAuth is unconfigured *and* when a non-JWT token arrives under configured OAuth; rejects when nothing matches (fail-closed); asserts PRM fields and the `x-forwarded-host`-honoring `resource_metadata` URL; sanity-guards that the test JWK has no private component. The companion `mcp-memory-boundary.test.ts` adds the 401-before-any-DB-access check on a real loopback HTTP server.

## Consequences and caveats

- Annotations (`readOnlyHint`) are *descriptions*; enforcement is the allowlist plus the `only` guards — a principle the connector runbook repeats.
- Stateless per-request server construction costs a little latency for a clean isolation win; there's no session resume, by design.
- OAuth subject (`sub`) is authenticated but not yet used for per-user scoping — agent selection remains the `agent_id` parameter's job, and see the multi-agent page for its asymmetries.
- The staged OAuth **authority** work (migrations 009/010, lifecycle) remains unmerged on the side branch; this resource-server layer is what's on main.

Related: stdio MCP Tool Surface · cortex_prompt_context Digest · Superhuman Go Connector Packs · Environment and Deployment.
