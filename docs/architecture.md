# Architecture

Layers, top to bottom: **clients** → **front doors** (`/mcp`; REST under `/api` with runs at `POST /api/calls` and the tools as OpenAPI at `/api/tools/openapi.json`; each pack's own address `/p/{pack}/`, where `/p/{pack}/mcp` and `/p/{pack}/api/*` are rewritten up front to `/mcp` and `/api/*` with that pack chosen (`features/clients/pack-choice.ts`) and the pack's own guide, OpenAPI document and docs page are served at `/p/{pack}/llms.txt`, `/p/{pack}/openapi.json` and `/p/{pack}/docs` (`features/packs/docs.ts`); passthrough `/u/{upstream}/mcp`; link proxy `/u/{upstream}/r/*`; `/oauth/*`; `/app` behind the owner's sign-in) → **core** pipeline → **adapters** (`mcp`, `http`, `composio`, `sample`) → **upstreams**. State beside the core: SQLite (registry, clients, pins, call log), the AES-GCM vault, the master key in `instance.json` or the environment, the meaning-search ledger, nightly snapshots in `/state/backups`.

## Call pipeline

authenticate → allowlist → scope (write tools need write) → resolve (live version) → arguments checked against the schema (defaults filled) → credential (key, or OAuth token refreshed by the SDK) → adapter call (one retry for reads on a stale connection) → links rewritten to the proxy (but for a path the upstream’s OpenAPI document opens for writing, such as an upload address that is its own key) → cap (MCP only, per client) → audit (call row, sealed payload 30 days, Langfuse metadata when configured).

## Flows

### A. An agent finds a tool and calls it

Claude Code connects once, searches across all upstreams and calls cookbook. Most calls take this path.

```mermaid
sequenceDiagram
  autonumber
  participant A as Agent (Claude Code)
  participant G as Yardhand /mcp
  participant R as Registry (SQLite)
  participant U as docs.example.test/mcp
  A->>G: initialize with client key
  G-->>A: instructions + meta-tools + this client's pinned tools
  A->>G: search_tools q = "a quick dinner recipe"
  G->>R: keyword + vector search, only allowed upstreams
  R-->>G: ranked tools
  G-->>A: cookbook.research_recipes, cookbook.search_recipes, ...
  A->>G: describe_tool cookbook.research_recipes
  G-->>A: input schema + when to use it
  A->>G: call_tool cookbook.research_recipes with args
  G->>G: scope check, decrypt cookbook key
  G->>U: tools/call research_recipes
  U-->>G: result
  G->>G: cap size, write call log, Langfuse metadata
  G-->>A: result, or first part + result id
```

### B. A script calls the same tool over REST

No MCP client in the script: one HTTP call, or the typed client generated from /api/tools/openapi.json.

```mermaid
sequenceDiagram
  autonumber
  participant S as Script (report.ts)
  participant G as Yardhand REST
  participant C as Composio MCP
  S->>G: GET /api/tools/openapi.json (once, pnpm gen:client)
  S->>G: POST /api/calls with tool composio.GMAIL_FETCH_EMAILS and query
  G->>G: script key allows composio only, read scope is enough
  G->>C: tools/call with Composio API key from the vault
  C-->>G: messages
  G->>G: call log + Langfuse metadata, no size cap on REST
  G-->>S: 200 JSON, structured result when the tool declares one
```

### C. claude.ai connects for the first time

The kit's OAuth server; you approve as the signed-in owner; the new client starts with the default allowlist.
Each sign-in is its own client, made as its first token is issued (the kit's `onGrant`, `features/clients/grants.ts`)
and known from then on by the kit's grant (`client_grants`), never by the name its app gives. A sign-in the kit
withdraws before its first token (ended while `onGrant` ran, or a write failed after it) takes that client along (the
kit's `onRevoke`, `withdrawn`). Sign-ins from before
0.6.4 were mapped once, at the first start of that version, to the row their name used (`features/clients/legacy.ts`).
Revoking a client ends every sign-in it stands for at once. A token whose sign-in has no client is refused with a 401
that points at the sign-in metadata, and that sign-in is ended, so the app signs in again.
Each sign-in is for the address it asked (RFC 8707's `resource`), read in one place, `classOf`
(`features/clients/resources.ts`): the root (`/`, `/mcp`, and the older `/mcp/p/<pack>`) is the whole gateway, and
`/p/<pack>/mcp` is that pack, its REST under `/p/<pack>/api` included. The 401 at a pack's address points at that
address's own metadata, whose authorization server is the gateway's root: there is one sign-in, at `/oauth/*`. An
app you approve at a pack's address gets a client locked to that pack (`joined_by: owner`), and its token is taken
only at that pack's own address, judged by its client's pack, never by the name it was issued for; anywhere else
it is told where to connect. A root token, and one from before audiences, is taken everywhere, and the client decides
what it reaches there, as it always has. With `PUBLIC_HOST` naming an address others reach, every sign-in document
and check names only that origin (the kit's `publicOrigin`); without one, each request's own host, as before.
The endpoints anyone may call (registration, the sign-in page, token misses) are limited per address, read from the
header `GATEWAY_ADDRESS_HEADER` names (a proxy's), else `x-forwarded-for` when `PUBLIC_HOST` is https (the gateway
serves plain HTTP only, so a proxy is in front), else the connection's own, as are the owner's sign-in and tool calls.
Signed in to the app, you can approve an app's sign-in (claude.ai, Cursor) without Cloudflare Access: the session
counts at `/oauth/authorize` only, so agent claims (`/oauth/claim`) still need Access. Arriving from the app's site,
the browser leaves the `SameSite=Strict` session cookie out, so a Continue page repeats the request from Yardhand's own
(`features/session`). Until 0.7.0 each step writes a `sign-in` line to the log with what the app sent, never a secret
(`features/session/sign-ins.ts`).

```mermaid
sequenceDiagram
  autonumber
  participant C as claude.ai
  participant G as Yardhand
  participant Y as You
  C->>G: POST /mcp without a token
  G-->>C: 401 + link to resource metadata
  C->>G: read protected-resource and authorization-server metadata
  C->>G: POST /oauth/register (dynamic client registration)
  C->>G: GET /oauth/authorize with PKCE challenge
  G-->>Y: consent page, for the signed-in owner only
  Y->>G: Continue (only when the app's site sent you without the session cookie)
  Y->>G: sign in (the owner key, or Cloudflare Access when it is in front)
  Y->>G: approve the client
  G-->>C: redirect with code
  C->>G: POST /oauth/token with code + verifier
  G->>G: make the client for this sign-in (write, every upstream), keyed by its grant
  G-->>C: access token (read, write) + refresh token
  C->>G: POST /mcp with token, flow A continues
```

### D. You add a new upstream in the UI

Adding a server: an MCP URL or an OpenAPI spec, a key, a trust level. Live in about a minute.

```mermaid
sequenceDiagram
  autonumber
  participant Y as You in /app
  participant G as Yardhand
  participant V as Vault (AES-GCM in SQLite)
  participant U as New upstream
  Y->>G: add upstream with kind, URL, auth header, trust level
  G->>V: encrypt the secret with the master key
  alt kind mcp
    G->>U: initialize + tools/list
    U-->>G: server instructions + tools
  else kind http
    G->>U: GET the OpenAPI spec
    U-->>G: operations with schemas
  end
  G-->>Y: preview, tick which tools to expose
  Y->>G: save
  G->>G: store tool versions + hashes, index for search
  G-->>Y: live over MCP, REST and passthrough
```

### E. You connect an OAuth upstream

This time the gateway is the OAuth client: discover, register, consent, store tokens, refresh them silently.

```mermaid
sequenceDiagram
  autonumber
  participant Y as You in /app
  participant G as Yardhand
  participant F as mcp.example.test
  participant AS as Its auth server
  Y->>G: Connect it
  G->>F: POST /mcp without a token
  F-->>G: 401 + resource metadata
  G->>AS: read metadata, register the gateway as a client
  G-->>Y: redirect to its consent page with PKCE
  Y->>AS: approve
  AS-->>G: callback with code
  G->>AS: exchange code for tokens
  G->>G: encrypt tokens, sync tools (review needed, third party)
  Note over G,AS: on expiry or 401 the gateway refreshes, rotates and retries once
```

An owner can also [authorize a scheduled monitor](credential-health.md) to check credential health
and refresh one OAuth access token ahead of expiry. The gateway checks the issuer and scope, stores the
rotated tokens in the vault and verifies the upstream tool list. The monitor sees no upstream keys.

The monitor publishes a timestamped report of provider checks to `POST /api/credential-health/report`.
The gateway keeps one report in the sealed enrollment and rejects out-of-order writes. The owner sees
it in **Tools → Credentials** at `/app/tools/credentials`. That page reads the report and the live
inventory separately. The owner sees provider grant deadlines separately from the shorter access token
lifetime. A scheduled observation cannot overwrite the upstream's authentication or status.

### F. An upstream changes its tools

Your own upstreams go live on sync. Third-party changes wait for your review, so a quietly rewritten tool description can't slip injected instructions past you.

```mermaid
sequenceDiagram
  autonumber
  participant J as Sync (on a schedule + list_changed)
  participant U as Upstream
  participant G as Registry
  participant Y as You in /app
  J->>U: tools/list
  U-->>J: tools
  J->>G: compare description + schema hashes
  alt trusted (servers you run)
    G->>G: new version goes live, search index refreshed
  else third party (anything else)
    G->>G: mark pending, old version keeps serving
    G-->>Y: badge + diff of what changed
    Y->>G: approve or reject
  end
```

### G. A result is too big for the agent

The gateway returns the first part and a handle; the agent pages only if it needs more.

```mermaid
sequenceDiagram
  autonumber
  participant A as Agent
  participant G as Yardhand
  participant U as assets.example.test
  A->>G: call_tool atlas.search_places
  G->>U: tools/call
  U-->>G: ~90k tokens of results
  G->>G: over this client's cap (25k), keep the full result briefly
  G-->>A: first 25k + call id c_7f3 + how to get more
  A->>G: get_result c_7f3 page 2
  G->>G: same as GET /api/calls/c_7f3/result?page=2
  G-->>A: next part
```

## Data model

```mermaid
erDiagram
  UPSTREAM ||--o{ TOOL : exposes
  TOOL ||--|{ TOOL_VERSION : "versions"
  UPSTREAM ||--o| SECRET : "authenticates with"
  UPSTREAM ||--o| OAUTH_CONNECTION : "connected by"
  CLIENT ||--o{ CLIENT_UPSTREAM : "is allowed"
  CLIENT ||--o{ CLIENT_GRANT : "signed in as"
  UPSTREAM ||--o{ CLIENT_UPSTREAM : "allowed for"
  CLIENT ||--o{ PIN : "overrides"
  TOOL ||--o{ PIN : "pinned as"
  CLIENT ||--o{ CALL : makes
  TOOL_VERSION ||--o{ CALL : "ran as"
  CALL ||--o| CALL_PAYLOAD : "payload"
  CALL ||--o| HELD_RESULT : "continuation"
  UPSTREAM {
    text id PK
    text kind "mcp http composio sample"
    text endpoint "URL, spec URL or command"
    text trust "trusted or review"
    text instructions "from the server"
    text status "live, paused, failing"
  }
  TOOL_VERSION {
    text id PK
    text tool_id FK
    text hash "description + schemas"
    text state "live, pending, rejected"
    json input_schema
    json output_schema
    json annotations
  }
  CLIENT {
    text id PK
    text name
    text auth "api key or oauth"
    text scope "read or write"
    int result_cap_tokens
    text joined_by "owner: approved at a pack's address"
  }
  CLIENT_GRANT {
    text grant PK "the kit's grant: one sign-in"
    text client_id FK
    int legacy "mapped by name from before 0.6.4"
  }
  PIN {
    text client_id "null means global default"
    text tool_id
  }
  SECRET {
    text upstream_id FK
    blob ciphertext "AES-GCM"
  }
  CALL {
    text id PK
    text client_id FK
    text tool_version_id FK
    text status
    int duration_ms
    int result_bytes
  }
  CALL_PAYLOAD {
    text call_id FK
    blob ciphertext "args + result, 30 days"
  }
```
