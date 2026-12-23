# SPEC.md — NYCU Library MCP Wrapper

Technical design document. See [README.md](./README.md) for a high-level overview and [INSTALL.md](./INSTALL.md) for deployment steps.

## 1. Background

[NYCU Library](https://www.lib.nycu.edu.tw/) exposes an official MCP (Model Context Protocol) server at `https://mcp.lib.nycu.edu.tw/`, documented for direct use with Claude and ChatGPT. It authenticates end users via OAuth 2.1 against their own NYCU SSO credentials and exposes catalog search and personal account (loans/holds/purchase requests) tools.

The upstream server returns rich, UI-oriented structured payloads — e.g. a `viewType: "catalog"` result carrying a list of book records with per-campus availability, or an account dashboard result. These are designed for clients that can render bespoke cards from `structuredContent`. The problem this project solves: **card rendering and model-visible content are two separate concerns**, and not every MCP client guarantees the model itself sees full item-level detail.

Concretely:
- Some clients render `structuredContent` into a native UI card, but the model's own context window may still only receive a short summary string from the tool result's `content` field (e.g. `Displaying 10 catalog item(s).`).
- Other clients (e.g. Open WebUI, as of the version this project was built against) have no special rendering for this `viewType` convention at all — the user sees nothing informative, and the model sees only the same short summary.

Either way, the underlying data (titles, authors, availability, call numbers) risks being present in the payload but invisible to whichever party actually needs it to answer the user's question.

This project is an independent, unofficial wrapper. It is not affiliated with, endorsed by, or sponsored by National Yang Ming Chiao Tung University (陽明交通大學) or its Library.

## 2. Goals

- Guarantee that both `search` and `fetch` tool results carry complete, item-level information in the `content` field, in Markdown, regardless of which downstream MCP client is consuming them.
- Preserve the original upstream `structuredContent` payload unmodified, so clients capable of richer rendering can still use it.
- Handle the full two-legged OAuth 2.1 handshake transparently, including a self-service re-authentication path when the upstream token expires, so the end user is never stuck without a clear next step.
- Run entirely on Cloudflare's free tier with no server to operate or patch.
- Remain a thin, auditable proxy — no caching of catalog data beyond a single request/response cycle, no analytics, no logging of credentials or personal borrowing data.

### 2.1 Non-goals

- This wrapper does not attempt to add features the upstream server doesn't have (e.g. it does not implement checkout/renewal actions if the upstream API doesn't expose them).
- It does not attempt to work around the upstream's ~3-day access token lifetime; there is no refresh-token grant offered by NYCU Library's authorization server, so re-authentication is expected and treated as normal behavior, not an error state to suppress.
- It does not attempt to be a general-purpose OAuth proxy for arbitrary upstream MCP servers — the normalization logic in `library-tools.ts` and `research-tools.ts` is written against this specific upstream's response shapes (protocol revision negotiation is left to the official MCP client SDK, see §7).

## 3. Architecture

```
Any MCP-compatible AI workspace (Open WebUI / Claude / ChatGPT / etc.)
        │  OAuth 2.1 (Dynamic Client Registration + PKCE)
        │  MCP over Streamable HTTP
        ▼
┌───────────────────────────────┐
│  Cloudflare Worker (this repo)│
│  - OAuth 2.1 provider layer   │
│  - OAuth 2.1 client layer     │
│  - stateless MCP handler      │
│  - response normalizer        │
└───────────────────────────────┘
        │  OAuth 2.1 (DCR + PKCE)
        │  MCP over Streamable HTTP (negotiated by the SDK; 2025-06-18 as of 2026-10-08, see §7)
        ▼
   mcp.lib.nycu.edu.tw
   (NYCU Library's official MCP server)
```

The Worker plays two independent OAuth roles simultaneously:

1. **Provider**, towards the downstream AI workspace — implemented with [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider). This is what lets Open WebUI, Claude, ChatGPT, etc. register themselves as OAuth clients of the Worker and obtain their own access tokens for calling `/mcp`.
2. **Client**, towards NYCU Library's authorization server — the Worker itself performs Dynamic Client Registration against `mcp.lib.nycu.edu.tw`, then does the standard PKCE authorization-code flow on the end user's behalf, both on first login and whenever the upstream token needs to be refreshed (see §3.3).

These two token exchanges are fully decoupled. The downstream AI workspace only ever holds a Worker-issued token; it never sees the NYCU access token. The NYCU access token lives exclusively in Workers KV, keyed by an internal `grantId` generated by the OAuth provider layer.

### 3.1 Request lifecycle

1. AI workspace calls `initialize` on `/mcp` → the Worker's MCP handler (built on [`@modelcontextprotocol/server`](https://github.com/modelcontextprotocol/typescript-sdk)) responds.
2. AI workspace calls `tools/call` (`search`, `fetch`, `reauth`, or `remove_auth`).
3. The Worker's OAuth provider middleware resolves the caller's `grantId` from the Worker-issued access token, looks up the corresponding NYCU access token in KV.
4. If missing or expired, the query tools return a structured "please call `reauth`" result (`isError: true`, see §6 and §8) rather than a raw HTTP error, so it renders sensibly in chat and gives the model an explicit next action.
5. Otherwise, the Worker calls upstream using [`@modelcontextprotocol/client`](https://github.com/modelcontextprotocol/typescript-sdk)'s `Client` + `StreamableHTTPClientTransport`, authenticating via an `authProvider` that supplies the cached NYCU access token as a bearer token per request. The official client library handles protocol version negotiation and connection lifecycle — the wrapper no longer manages this by hand (see §7).
6. The upstream's JSON-RPC response is parsed into a `CallToolResult`, normalized into `content` + `structuredContent` (see §6), and returned to the AI workspace.

### 3.2 Statelessness

Tool calls are served via [`agents/mcp`](https://github.com/cloudflare/agents)'s `createMcpHandler`, not the older `McpAgent` Durable Object pattern. This means:
- No Durable Object binding is required in `wrangler.jsonc`.
- Each request is handled independently by whichever Worker isolate picks it up; the only shared state is what's persisted in KV (tokens, DCR client IDs, OAuth grants, reauth nonces).
- This keeps the Worker within the free tier (no Durable Object billing) and simplifies reasoning about concurrency.
- Each upstream tool call opens its own short-lived `Client`/`StreamableHTTPClientTransport` connection and closes it once the call completes — there is no persistent upstream session to manage across requests, which works regardless of which protocol revision the upstream negotiates (see §7).

### 3.3 Re-authentication flow

NYCU access tokens expire after ~3 days with no refresh grant (see §8). Rather than relying on the downstream AI workspace's own OAuth client to notice a failure and re-prompt login — which conflates the Worker↔AI-workspace token (still valid) with the Worker↔NYCU token (expired) — this wrapper exposes a dedicated, explicit re-authentication path:

1. `search` or `fetch` detects a missing/expired NYCU token and returns a result instructing the model to call `reauth`.
2. `reauth` generates a random one-time nonce, stores `{ grantId }` under `reauth_nonce:<nonce>` in KV with a 10-minute TTL, and returns a Markdown link to `<worker-origin>/reauth/<nonce>`.
3. The user opens that link in a browser. `auth-handler.ts` looks up the nonce, deletes it immediately (single-use), and redirects to NYCU's login page via a fresh PKCE flow — tagged internally with `mode: "reauth"` and the original `grantId`.
4. After the user logs in, `/callback` exchanges the code for a new NYCU token and, because `mode === "reauth"`, writes it back to the **same** `nycu_token:<grantId>` key rather than minting a new downstream grant. The user sees a plain confirmation page and returns to the chat to retry their original query.
5. `remove_auth` is the inverse operation: it deletes `nycu_token:<grantId>` on demand, for manual logout or when a token is suspected to be stale. This is a wrapper-local operation only — NYCU's authorization server exposes no revocation endpoint (see §7.1), so the deleted token itself remains valid upstream until its own expiry (at most ~3 days); the wrapper simply stops using it.

This keeps the two OAuth legs cleanly separated: the AI workspace's own session with the Worker is never touched by a NYCU token refresh, and vice versa.

## 4. Security Model

- **No static secrets.** Both OAuth legs use Dynamic Client Registration + PKCE. There is no client secret to provision, store, or rotate anywhere in this codebase.
- **`wrangler.jsonc` is safe to commit.** It only contains a KV namespace ID and a Cloudflare account ID — both are identifiers, not credentials. Knowing them does not grant access to anything; an attacker would still need a valid Cloudflare API token or account session to act on them.
- **NYCU access tokens are opaque to the downstream AI workspace.** They are stored in Workers KV under a key scoped to the internal `grantId` issued by the Worker's own OAuth provider layer, and are never included in logs, error messages, or tool responses.
- **Reauth nonces are single-use and short-lived.** Each `reauth_nonce:<nonce>` is deleted the instant it's read by `/reauth/:nonce`, and expires automatically after 10 minutes even if unused, limiting the window in which a leaked link (e.g. shared chat history) could be replayed. The nonce only carries a `grantId` — never a token — so possessing a stale nonce value alone grants no access.
- **No credential storage.** The Worker never sees or stores the user's NYCU SSO username/password — authentication happens entirely on NYCU's own login page during the OAuth redirect; the Worker only ever receives an authorization code, then an access token.
- **Read-only wrapping of upstream tools.** The upstream exposes ten tools (see `upstream/snapshot.json`); the wrapper exposes nine of them. The exception is `journal_subscribe`: it modifies the user's account (`readOnlyHint: false`, and `destructiveHint: true` since late 2026), and the upstream documents it as "App-only tool invoked by journal widget controls, not by the model". The `fetch_account_page` pagination helper that earlier versions of this document mentioned (and intentionally left unwrapped) no longer exists upstream.
- **Upstream internals are not relayed.** `REQUEST_FAILED` errors from the upstream include the URL (and IP) of its internal services. The wrapper replaces these messages instead of passing them through (§5.3).
- **Tool annotations (`readOnlyHint`, `destructiveHint`, etc., see §5) are advisory hints, not enforcement.** Per the MCP spec, clients must treat them as untrusted unless the server is trusted; whether a given AI workspace actually skips confirmation prompts based on them is entirely up to that client's own implementation.
- **Blast radius of a leaked Cloudflare API token** is the Worker's own deployment and KV namespace — not NYCU's systems. A leaked Worker-hosted NYCU access token would expose that one user's own library account (their own loans/holds) for up to ~3 days, scoped to whatever the upstream API itself allows.
- Anyone deploying this for users other than themselves should review NYCU Library's own terms of use for the MCP service (see §10) and this section before doing so.

## 5. Tools

Every tool declares [MCP tool annotations](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#annotations) (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) so that clients capable of reading them can decide whether a call needs explicit user confirmation. These are hints, not guarantees — see §4.

### 5.1 `search`

Wraps the upstream catalog search tool. Annotations: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`.

**Input parameters:**

| Parameter | Type | Description |
|---|---|---|
| `query` | string | Search terms (title, author, keyword). |
| `offset` | integer, optional | Pagination offset into the result set. |
| `resource_type` | string, optional | Filter by resource type (e.g. book, journal, thesis) as exposed by upstream. |
| `search_by` | string, optional | Which field to search against (e.g. title, author, keyword) as exposed by upstream. Defaults to `"title"`. |
| `access` | string, optional | Filter by access type (e.g. physical, electronic) as exposed by upstream. |
| `scope` | string, optional | Search scope as exposed by upstream (e.g. catalog-wide vs. a specific collection). |
| `sort` | string, optional | Sort order as exposed by upstream. |
| `max` | integer, optional | Caps how many results are rendered into `content` for this call, independent of how many the upstream returned — protects against extremely long chat messages. |

**Output:** see §6.

### 5.2 `fetch`

Wraps the upstream account-dashboard tool: current loans, active holds, and purchase requests for the authenticated user. Annotations: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`.

**Input parameters:** none beyond the caller's own authenticated session — the upstream tool is scoped entirely to "my account," there is no target user parameter.

**Output:** see §6.

### 5.3 Research tools

Seven read-only upstream tools, wrapped under the same names and parameters. Optional parameters are passed only when given, so the upstream's own defaults apply. Annotations for all: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`.

| Tool | Parameters | Upstream payload (verified 2026-12-23) |
|---|---|---|
| `search_academic_papers` | `query`, `year_start?`, `year_end?`, `scope?` (`global`/`taiwan`), `search_mode?` (`keyword`/`semantic`) | `structuredContent`: `{ data: [...], viewType: "academic" }`. Global items: `{graph_id, title, year, doi, venue, citations}`; Taiwan items: `{title, year, primo_id, hasAbstract, doi?, venue}`. |
| `get_paper_details` | `paper_ids` (DOIs or arXiv IDs) | JSON array in text: `[{doi?, arxiv_id?, title, abstract}]`. Unknown IDs are silently omitted; the wrapper reports how many. |
| `paper_deep_dive` | `paper_id` (DOI, arXiv ID, or corpus ID) | `{seed, upstream: [...], downstream: {papers, surveys}, parallel_work, summary}`. `parallel_work` is not in the upstream's description, and has only been seen empty. |
| `search_researchers` | `name?`, `topic?` (at least one), `limit?` (1–10) | JSON array in text. There is no ID field: the wrapper extracts the UUID from `portal_url` and shows it as "Researcher ID". Chinese topics match poorly (`量子計算` returns nothing, `quantum computing` returns 10+). |
| `get_researcher_papers` | `researcher_id`, `year_min?`, `year_max?`, `limit?` (1–100) | JSON array in text: `[{title, year, doi, type, subjects}]`. |
| `journal_search` | exactly one of `query` / `issn`, `offset?` | `query`: `{data: {total, journals: [{id, title, issn, sjrValue, browzineEnabled}]}}`; `issn`: `{data: {issn, title, issueTitle, publishDate, total_articles, offset, articles: [...]}}`. |
| `journal_subscriptions` | none | `{data: {total, journals: [...]}}`, each journal carrying the same latest-issue fields as the `issn` mode above. |

All query tools, including `search` and `fetch`, share one code path: `runUpstreamTool()` in `src/upstream.ts`, which needs only an access token. Normalizers are pure functions in `src/research-tools.ts` and `src/library-tools.ts` (`search`/`fetch`). Two upstream behaviors need explicit handling:
- Errors arrive with `isError: false` and a `{ "error", "message" }` JSON text; the wrapper converts them to `isError: true`.
- List tools with no matches return an empty `content` array; the wrapper returns an explicit "no results" message.

**Output:** same shape as §6. `viewType` is one of `academic_papers`, `paper_details`, `paper_deep_dive`, `researchers`, `researcher_papers`, `journal_search`, `journal_issue`, `journal_subscriptions`.

### 5.4 `reauth`

Not an upstream tool — implemented entirely by this wrapper. Returns a one-time link the user opens in a browser to refresh their NYCU token without disturbing their existing session with the downstream AI workspace. See §3.3 for the full flow. Annotations: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` (each call mints a new, distinct nonce/link), `openWorldHint: false`.

**Input parameters:** none.

**Output:** a single Markdown-formatted text block containing the reauth link and its 10-minute validity window.

### 5.5 `remove_auth`

Not an upstream tool — implemented entirely by this wrapper. Deletes the caller's cached NYCU token (`nycu_token:<grantId>`) from the Worker's KV on demand. It does not (and cannot — see §7.1) revoke the token at NYCU; the token stays valid upstream until it expires, but the wrapper will no longer use it. Intended for manual logout or when a user suspects their cached token is stale or compromised. Annotations: `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: true` (deleting an already-absent key is a no-op), `openWorldHint: false`.

**Input parameters:** none.

**Output:** a confirmation message pointing the user to `reauth` if they want to log back in immediately.

## 6. Response Normalization

Every query-tool response returned to the downstream AI workspace has this shape:

```json
{
  "content": [{ "type": "text", "text": "<Markdown, always item-level>" }],
  "structuredContent": {
    "summary": "<one-line summary, same string upstream would have used>",
    "viewType": "catalog | account_dashboard | <research tool types, see §5.3>",
    "normalized_data": { /* wrapper's own parsed items, shape depends on viewType */ },
    "model_content": "<same text as content[0].text, duplicated for clients that read structuredContent directly>",
    "original_payload": { /* untouched upstream structuredContent, verbatim */ }
  }
}
```

Design rule: **`content` must never degrade to a bare summary line.** This is the field every MCP client is contractually obligated to surface to the model (`structuredContent` is optional/client-dependent per the MCP spec), so it is the only field this wrapper treats as load-bearing for model visibility. Everything else is a convenience for clients that want it.

For `search`, `content` renders each result as a short block: title, author(s), resource type, access (`online`/`physical`), per-campus/per-branch availability (with the reason and due date when unavailable), call number, and a permalink if the upstream provided one — up to the `max` parameter (default 5). The upstream's actual payload shape is `{ data: [...], viewType: "catalog" }` — `data` is the array of items directly, not `{ items: [...] }` — and does not currently include a `has_more` flag; the wrapper derives `hasMore` by comparing the full item count against how many are rendered.

For `fetch`, `content` renders each loan/hold/purchase-request with title, author, and the relevant status/date fields: due date, fine, loan date, last renewal date and circulation desk for loans (dates are rendered in Taiwan time); `request_status`, pickup location and request date for holds; status, ISBN and request date for purchase requests. Hold and purchase-request field names follow the upstream `fetch` tool's own description and the upstream's own dashboard UI (`ui://widget/dashboard.html`), both checked on 2026-10-08 — holds: `{title, author, description, request_status, request_date, pickup_location}`; purchase requests: `{request_id, title, author, isbn, request_date, status, request_status}`, where `status` may be a plain string or an Alma-style `{ value, desc }` object (the wrapper reads `desc`, then `value`, then falls back to `request_status`, mirroring the upstream UI). Older guessed names (`status`/`pickupLocation` for holds, `created_at`/`createdAt` for purchase requests) are still accepted as fallbacks. Catalog `locations[].status` values seen so far are `available`, `unavailable`, and `available_in_institution` (appears with `scope: "ust"`, i.e. held and available at another university in the alliance); unknown values are shown verbatim. Unavailable locations may also carry `unavailableReason` (`Loan`, `Acquisition`, `In Process` seen so far) and, for loans, `dueDate`. Online items have an empty `locations` array. The upstream payload shape here is `{ data: { loans: [...], requests: [...], purchase_requests: [...] }, viewType: "dashboard" }` — note the upstream's own `viewType` value is `"dashboard"`, not `"account_dashboard"` (that string is this wrapper's own `structuredContent.viewType`, a separate, unrelated contract — see §6's response shape above). `routePayload` accepts either string, falling back to shape-inference (`data.loans`/`data.requests`/`data.purchase_requests` being arrays) either way, so this naming mismatch was never actually load-bearing — verified in 2026-09 against a real account's `fetch` response.

There are two distinct error shapes, both returned with `isError: true` rather than a raw HTTP error, so they render sensibly in chat:
- **Generic errors** (`buildErrorResult`) — any failure that isn't specifically about missing/expired NYCU authorization (e.g. an unexpected upstream error).
- **Auth-required errors** (`buildAuthRequiredResult`) — returned whenever the wrapper detects a missing NYCU token or an `UnauthorizedError` from the upstream client connection. The message explicitly instructs the model to call `reauth` next, rather than leaving it to guess.

## 7. Upstream Transport Details

The upstream (`mcp.lib.nycu.edu.tw`, `serverInfo`: `NYCU Library MCP Server` 1.16.0 as of 2026-10-08) speaks MCP over Streamable HTTP. Earlier versions of this document stated it ran the 2026-07-28 revision; on 2026-10-08, the same `@modelcontextprotocol/client` 2.0.0 the Worker uses (which supports up to 2026-07-28) negotiated **2025-06-18** with it. Whether the upstream changed or the earlier note was inaccurate is unknown — either way the SDK handles negotiation and the wrapper works unchanged. The wrapper talks to it using the official [`@modelcontextprotocol/client`](https://github.com/modelcontextprotocol/typescript-sdk) package (`Client` + `StreamableHTTPClientTransport`), which handles protocol version negotiation, request/response framing, and connection lifecycle internally.

Concretely, `callUpstreamTool()` in `src/upstream.ts`:
- Opens a fresh `StreamableHTTPClientTransport` per tool call, pointed at `UPSTREAM_MCP_URL`, with an `authProvider: { token: async () => accessToken }` supplying the cached NYCU bearer token.
- Connects a `Client`, calls `client.callTool({ name, arguments })`, and closes the connection in a `finally` block regardless of outcome.
- Catches `UnauthorizedError` (thrown by the transport when upstream returns 401) and rethrows it as the wrapper's own `AuthRequiredError`, which the query tools translate into the auth-required response shape described in §6.

This replaces an earlier implementation (prior to the upstream's 2026-07 protocol migration handled in 1.5.0) that manually performed the `initialize` handshake, cached an `Mcp-Session-Id` per grant in KV, and hand-parsed SSE-framed responses. None of that machinery exists anymore — the official client library owns it. If NYCU's upstream server changes protocol revisions again in the future, the fix is almost always an `npm update` of `@modelcontextprotocol/client` rather than a rewrite of transport-handling code in this repo.

To detect upstream changes, `scripts/upstream-snapshot.mjs` captures the negotiated protocol version, `serverInfo`, capabilities, instructions and every tool's full definition, and diffs it against the committed baseline in `upstream/snapshot.json` (usage in the script header; it needs a one-off NYCU login, kept in a git-ignored `.upstream-oauth.json`).

### 7.1 Upstream OAuth behavior (verified 2026-10-08)

Checked against the live authorization server, comparing what the wrapper sends/expects (`src/auth-handler.ts`) with what the upstream actually does:

- **Metadata** (`/.well-known/oauth-authorization-server`): `authorization_endpoint` `/oauth/authorize`, `token_endpoint` `/oauth/token`, `registration_endpoint` `/oauth/register`, `code_challenge_methods_supported: ["S256"]`, `grant_types_supported: ["authorization_code"]`, `token_endpoint_auth_methods_supported: ["none"]`. No `revocation_endpoint` or `introspection_endpoint`, and none exists at the usual paths (all 404). Protected-resource metadata names `https://mcp.lib.nycu.edu.tw/mcp` as the resource.
- **Registration (DCR)**: the wrapper's request body (`client_name`, `redirect_uris`, `grant_types: ["authorization_code"]`, `response_types: ["code"]`, `token_endpoint_auth_method: "none"`) is accepted; the response contains `client_id` (no secret), which is all the wrapper reads. The Worker's cached `nycu_dcr_client_id` is still accepted.
- **Authorization**: `/oauth/authorize` always redirects first to a privacy-notice page (`/declare`, agree via `POST /declare/agree`) and then to NYCU's IdM SSO (`idm.nycu.ust.edu.tw`). The upstream does **not** reject an unknown `client_id`, an unregistered `redirect_uri`, or a missing/`plain` PKCE challenge at this step — all are forwarded to SSO identically — so any parameter validation must happen after login. The wrapper always sends a registered `redirect_uri` and S256 PKCE, so this does not affect it, but it means a bad wrapper config would only surface after the user has logged in. The wrapper sends the RFC 8707 `resource` parameter (`https://mcp.lib.nycu.edu.tw/mcp`) on both the authorize redirect and the token exchange, as the MCP authorization spec requires. The upstream does not currently enforce it — tokens issued without it carry the same `aud: https://mcp.lib.nycu.edu.tw/mcp` — so this is for spec conformance and to avoid breaking if the upstream starts requiring it.
- **Token exchange**: response is `{ access_token, expires_in: 259200, token_type: "bearer" }` — no `refresh_token`, no `scope`. Invalid, replayed codes and other grant types (`refresh_token`, `client_credentials`) all get `400 {"error":"invalid_grant"}`. The access token is an HS256 JWT with claims `iss`, `aud`, `sub`, `iat`, `exp` (`exp - iat` = 259200 s).
- **Token validation**: `/mcp` requests with a missing, malformed, or tampered/expired token get `401` with `WWW-Authenticate: Bearer error="invalid_token" … resource_metadata=…`. With the same `authProvider: { token }` setup as `callUpstreamTool()`, the SDK raises `UnauthorizedError` in all of these cases, which the wrapper maps to its auth-required result (§6).
- **Revocation**: not supported upstream (see above). `remove_auth` is therefore local-only (§5.5).

## 8. Token & Session Lifecycle

KV is used for several independent purposes, effectively partitioned by key prefix:

| Key pattern | Purpose | Lifetime |
|---|---|---|
| `nycu_dcr_client_id` | Cached `client_id` from the Worker's own DCR registration against NYCU's authorization server. | Indefinite until manually deleted (e.g. when moving from local dev to production redirect URIs — see INSTALL.md §6). |
| `nycu_token:<grantId>` | The end user's NYCU access token, scoped to the Worker-issued OAuth grant. | Matches the upstream token's own lifetime, currently **~3 days**, no refresh grant available: since 1.6.1 the KV entry is written with `expirationTtl` = the token response's `expires_in` (minimum 60 s), so KV drops it when the upstream token expires (entries written by earlier versions have no TTL and stay until overwritten or deleted). Overwritten in place by the `reauth` flow (see §3.3); deleted by `remove_auth`. |
| `pkce:<stateId>` | Transient state for an in-flight NYCU OAuth handshake (either the initial login or a `reauth` refresh), tagged with `mode: "initial" \| "reauth"`. | 10-minute TTL, auto-expires via KV's native TTL support. |
| `reauth_nonce:<nonce>` | One-time token binding a `reauth` link back to an existing `grantId`, issued by the `reauth` tool and consumed by `/reauth/:nonce`. | 10-minute TTL; also deleted immediately on first use regardless of TTL. |

> **Note:** earlier versions of this wrapper also wrote a `session:<grantId>` key to cache an upstream MCP session ID. That mechanism was removed when the wrapper migrated to the official `@modelcontextprotocol/client` library (see §7), which manages upstream connections per-call instead of caching a session. `auth-handler.ts` still opportunistically deletes this key as part of the `reauth` completion step for backward compatibility with old KV data; the delete is a no-op on any KV that never wrote it.

When a tool call finds an expired or missing NYCU token, the query tools return the auth-required result described in §6, which instructs the model to call `reauth`. This is expected, routine behavior given NYCU's token policy, not a failure mode to work around.

### 8.1 Logs

`observability` is enabled in `wrangler.jsonc`, so Cloudflare already records every request to the Worker (retained 7 days at most). On top of that, `src/log.ts` writes structured JSON events, searchable in the dashboard under Workers Logs or live via `npx wrangler tail`:

| Event | Fields | Meaning |
|---|---|---|
| `login_start` | `flow`, `mode`, `userAgent` | User was redirected to NYCU. |
| `login_success` | `flow`, `mode`, `elapsedMs` | Token obtained. |
| `login_failed` | `reason`, plus `flow`, `mode`, `status`, `detail` or `oauthError` when known | The callback arrived but login could not complete. |
| `reauth_link_invalid` | — | Expired or already-used `reauth` link. |
| `tool_call` | `tool`, `outcome`, `ms`, `error` | One upstream tool call. |
| `tool_upstream_error` | `tool`, `code` | Upstream reported an error with `isError: false`. |

`flow` is a random ID that ties one login's events together. **A `login_start` with no later event for the same `flow` means the user got stuck on NYCU's side** (library server or SSO); the Worker cannot see which page or why. Events never contain tokens, authorization codes, `state`, `grantId`, tool arguments or library records. Cloudflare's own request log does include callback URLs, subject to its automatic redaction; the codes in them are single-use and PKCE-bound.

## 9. Known Limitations

- Automated test suite via Vitest + `@cloudflare/vitest-pool-workers` (see `test/`), covering the normalization/routing pure functions, the MCP tool handlers, and `auth-handler.ts`'s routes — including the `/callback` success paths for both `mode: "initial"` (real DCR + `/authorize` + `completeAuthorization` against the actual `@cloudflare/workers-oauth-provider` logic, ending in a redirect back to the downstream client with its own code/state) and `mode: "reauth"` (existing grant's token refreshed in place, stale `session:<grantId>` cleared). CI runs the suite on every push/PR. Only the NYCU-side token exchange (`fetch(TOKEN_URL, ...)`) is mocked in these tests; manual verification via [MCP Inspector](https://github.com/modelcontextprotocol/inspector) is still the way to exercise a real NYCU login end-to-end.
- `journal_subscriptions` has only been checked against an account that follows no journals. Its per-journal fields follow the upstream's own widget code (`ui://widget/dashboard.html`), not a real response.
- The response-normalization logic is written specifically against the current shape of NYCU Library's `viewType: "catalog"` and `viewType: "dashboard"` payloads; if NYCU changes their upstream schema, the normalizer will need corresponding updates.
- No refresh-token support is possible on this wrapper's side, since NYCU's authorization server does not issue refresh tokens for this service. The `reauth` flow (§3.3) makes re-authenticating a one-click action, but the underlying ~3-day expiry cannot be eliminated.
- Tool annotations (§5) are advisory only; whether a given MCP client actually uses them to skip confirmation prompts is outside this wrapper's control.
- `fetch`'s `loans` normalization (and `search`'s catalog normalization) has been confirmed against a real account's response as of 2026-09. `requests` (holds) and `purchase_requests` normalization has still not been checked against real records, since no account used during development has had an active hold or purchase request. Since 1.6.1 their field names follow the upstream's own tool description and dashboard UI code (§6) instead of guesses, which is much stronger evidence, but should still be confirmed against real data when possible.
- Deployment and connection instructions are written with Open WebUI as the primary worked example; other MCP clients are expected to work via the same standard protocol, but haven't all been individually verified.

## 10. Compliance Notes

This wrapper authenticates strictly as the end user, using that user's own NYCU SSO credentials via the standard OAuth 2.1 flow — it does not scrape, bypass authentication, or access any data the user couldn't otherwise access by logging into the official service directly.

At the time of writing, NYCU Library's MCP landing page (`https://mcp.lib.nycu.edu.tw/`) documents official connection steps for Claude and ChatGPT and does not publish a separate terms-of-service page restricting third-party or custom MCP clients. The service is built on OAuth 2.1 Dynamic Client Registration, which by design allows any spec-compliant client — including this wrapper — to register itself; NYCU's FAQ on that page also confirms that multiple platforms can be authenticated independently and concurrently under the same account, which is the same relationship this wrapper has with the upstream service.

That said, this is not legal advice, and NYCU Library's own policies may change. Anyone deploying this wrapper for others (rather than personal use) should:
- Re-check `https://mcp.lib.nycu.edu.tw/` for any updated terms before publishing or sharing a deployment.
- Avoid implying official endorsement — see the disclaimer in [README.md](./README.md) and the NOTICE section of [LICENSE](./LICENSE).
- Consider notifying NYCU Library via the feedback/contact channel linked on their MCP page, since the page explicitly invites feedback on how the service is used.

## 11. License

The code in this repository is licensed under the [MIT License](./LICENSE). The MIT grant covers the code only; it does not extend to use of NYCU's or National Yang Ming Chiao Tung University's names or marks, nor does it override NYCU Library's own terms of service for their MCP endpoint. See the NOTICE section in [LICENSE](./LICENSE).
