# mcp-assistant

A **minimal MCP server** exposing a single tool, `assistant`, that runs a query
through **OpenWebUI** (Sparx for `research`, a fast model for `quick`) and returns
the answer as a plain string — **persisting nothing** (the chat is ephemeral and
never written to OpenWebUI's database).

It speaks the **Model Context Protocol** over native **Streamable HTTP**, so it
plugs directly into the lan MCP bus (e.g. bifrost) with no gateway shim.

```
caller ──MCP/StreamableHTTP──▶ mcp-assistant ──JWT+socket.io──▶ OpenWebUI ──▶ model (Sparx / fast)
                                    │
                                    └── reads the answer off the socket, returns text, stores nothing
```

## The tool

| | |
|---|---|
| **name** | `assistant` |
| **input** | `{ query: string, mode: "quick" \| "research" }` (mode defaults to `research`) |
| **output** | a single **string** — the assistant's answer |

- `research` → the full agentic model (`ASSISTANT_MODEL_RESEARCH`, default `sparx`) **with tools** (`ASSISTANT_TOOL_IDS`).
- `quick` → a fast model (`ASSISTANT_MODEL_QUICK`), no tools. *(Quick is wired later; if `ASSISTANT_MODEL_QUICK` is unset, `mode:"quick"` returns a clear error.)*

## Configuration (environment)

All configuration is environment-driven. **Nothing sensitive is persisted or logged.**

> 🚧 **Auth model is being finalized.** The credential rows below (`ASSISTANT_OWUI_SECRET` / `ASSISTANT_OWUI_USER_ID` / `ASSISTANT_JWT_TTL_SECONDS`) describe the current mint-a-JWT path. Minting from the master `WEBUI_SECRET_KEY` inside the MCP is **being replaced** by a dedicated, scoped OWUI service identity (Tyr's proposal, Justin's decision pending). These rows will change when that lands — the `owui.js` auth path is intentionally on hold until then.

| Env var | Required | Default | Description |
|---|---|---|---|
| `ASSISTANT_OWUI_URL` | no | `http://open-webui:8080` | OpenWebUI base URL (lan). |
| `ASSISTANT_OWUI_SECRET` | **yes** | — | The OWUI credential (currently `WEBUI_SECRET_KEY`; becoming a scoped service credential per the note above). From locket. **Secret — inject via env/locket, never commit.** |
| `ASSISTANT_OWUI_USER_ID` | **yes** | — | The single OWUI service identity the assistant runs as. **One fixed, dedicated least-privilege service account — NOT per-caller / per-user** (the assistant never impersonates the end user). |
| `ASSISTANT_MODEL_RESEARCH` | no | `sparx` | Model id for `mode:"research"`. |
| `ASSISTANT_MODEL_QUICK` | no | *(empty)* | Model id for `mode:"quick"`. Unset ⇒ quick mode errors clearly. |
| `ASSISTANT_TOOL_IDS` | no | *(empty)* | Comma-separated OpenWebUI tool ids enabled in research mode (e.g. `server:mcp:bifrost`). |
| `ASSISTANT_PORT` | no | `8000` | HTTP listen port. |
| `ASSISTANT_SOCKET_PATH` | no | `/ws/socket.io` | OpenWebUI socket.io path. |
| `ASSISTANT_TIMEOUT_MS` | no | `240000` | Hard per-query timeout (ms). |
| `ASSISTANT_JWT_TTL_SECONDS` | no | `600` | Lifetime of the per-request JWT (s). *(Relevant only while the mint-path stands; see the auth note above.)* |

> 🔴 **Security:** the assistant authenticates to OpenWebUI as **one fixed, dedicated, least-privilege service identity** (never per-user, never an admin/human account) — scoped to only what it needs: `POST /api/chat/completions` + its own socket events. The credential is injected from **locket** at deploy time; never baked into the image or committed. *(The exact credential form — scoped service login vs long-lived token vs the current master-secret mint — is being finalized per Tyr's proposal.)*

## Usage

Endpoint: `POST http://<host>:<port>/mcp` (Streamable HTTP). On the lan bus:
`http://mcp-assistant:8000/mcp`. Liveness: `GET /healthz`.

Example MCP `tools/call`:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "assistant",
    "arguments": { "query": "List my Vikunja projects.", "mode": "research" }
  }
}
```

The result's `content[0].text` is the answer string.

## Architecture

- **`src/index.js`** — Express app + MCP server. Exposes `POST /mcp` (Streamable
  HTTP, **stateless**: a fresh `McpServer` + `StreamableHTTPServerTransport` per
  request, so there is no session state to leak or wedge) and `GET /healthz`.
- **`src/owui.js`** — the OpenWebUI mechanism (`askOpenWebUI`):
  1. Mint a short-lived **JWT** (`HS256`, `{ id: userId }`) signed with
     `WEBUI_SECRET_KEY`. The OWUI socket is **JWT-only** (an `sk-` API key does not
     authenticate the socket); the same JWT also authorizes the HTTP `POST` — one
     credential.
  2. **socket.io** connect (websocket transport) → get `sid`, auto-join `user:{id}`.
  3. `POST /api/chat/completions` with `chat_id = "local:"+uuid`. The `local:`
     prefix makes OWUI treat the chat as **ephemeral** and never persist it. The
     HTTP call returns only a task ack; the answer streams over the socket.
  4. Read `events`: for `chat:completion`, `data.output` is a **growing snapshot**
     array — keep the **last** one. The turn is **done** on a `chat:outlet` event
     (or `chat:completion` with `done:true`) — keyed off that, **not**
     token-quiescence (tool execution can be silent >10s and would false-finish).
  5. The answer = the `message`-type item in the final snapshot, joining
     `content[].text`.
- **`src/config.js`** — environment resolution + per-mode model selection.

## Develop / run

```bash
npm install
ASSISTANT_OWUI_URL=http://open-webui:8080 \
ASSISTANT_OWUI_SECRET=… ASSISTANT_OWUI_USER_ID=… \
ASSISTANT_MODEL_RESEARCH=sparx ASSISTANT_TOOL_IDS=server:mcp:bifrost \
npm start            # or: npm run dev  (watch mode)

# smoke test (no OWUI needed for the handshake):
curl -s localhost:8000/healthz
curl -s -X POST localhost:8000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Build (Docker)

```bash
docker build -t ghcr.io/intarweb/mcp-assistant:latest .
```

CI (`.github/workflows/ghcr.yml`) builds and pushes
`ghcr.io/intarweb/mcp-assistant:latest` on every push to `main` (and version tags).

## Deploy

1. **Njord** runs the image on the lan with the env above, injecting
   `ASSISTANT_OWUI_SECRET` (= `WEBUI_SECRET_KEY`) from **locket** and pointing
   `ASSISTANT_OWUI_USER_ID` at the dedicated service user. Bus address:
   `http://mcp-assistant:8000/mcp`.
2. **Mimir** wires it into bifrost (`assistant_direct` / `assistant_code` →
   `http://mcp-assistant:8000/mcp`, VK bindings, restart).

Flow: author → Justin review + Idunn gate → Njord deploys → Mimir wires bifrost.
