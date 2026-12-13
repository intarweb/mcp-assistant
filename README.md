# mcp-assistant

A **minimal MCP server** exposing a single tool, `assistant`, that runs a query
through [OpenWebUI](https://github.com/open-webui/open-webui) and returns the
answer as a plain string — **persisting nothing** (the chat is ephemeral and
never written to OpenWebUI's database).

It speaks the **Model Context Protocol** over native **Streamable HTTP**, so it
plugs into any MCP client or gateway with no extra shim.

```
caller ──MCP/StreamableHTTP──▶ mcp-assistant ──JWT+socket.io──▶ OpenWebUI ──▶ model
                                    │
                                    └── reads the answer off the socket, returns text, stores nothing
```

## The tool

| | |
|---|---|
| **name** | `assistant` |
| **input** | `{ query: string, mode: "quick" \| "research" }` (mode defaults to `research`) |
| **output** | a single **string** — the assistant's answer |

- `research` → the full agentic model (`ASSISTANT_MODEL_RESEARCH`) **with tools**
  — auto-discovered from the model's own OpenWebUI config each call
  (`GET /api/models → info.meta`: tool ids + native features), so the surface
  tracks whatever is enabled on the model. Explicit `ASSISTANT_TOOL_IDS` /
  `ASSISTANT_FEATURES` override discovery.
- `quick` → a fast model (`ASSISTANT_MODEL_QUICK`), no tools. *(Quick is wired
  later; if `ASSISTANT_MODEL_QUICK` is unset, `mode:"quick"` returns a clear
  error.)*

## Configuration (environment)

All configuration is environment-driven. **Nothing sensitive is persisted or logged.**

> 🚧 **Auth model note:** the current path mints a short-lived JWT from the
> OpenWebUI `WEBUI_SECRET_KEY` inside the MCP. A dedicated, scoped OpenWebUI
> service identity is planned; the credential env vars will evolve with it.

| Env var | Required | Default | Description |
|---|---|---|---|
| `ASSISTANT_OWUI_URL` | no | `http://open-webui:8080` | OpenWebUI base URL. |
| `ASSISTANT_OWUI_SECRET` | **yes** | — | The OpenWebUI signing secret. **Secret — inject via your secret store, never commit.** |
| `ASSISTANT_OWUI_USER_ID` | **yes** | — | The single OpenWebUI user identity the assistant runs as. One fixed, dedicated least-privilege service account — NOT per-caller / per-user. |
| `ASSISTANT_MODEL_RESEARCH` | no | *(empty → OpenWebUI default)* | Model id for `mode:"research"`. |
| `ASSISTANT_MODEL_QUICK` | no | *(empty)* | Model id for `mode:"quick"`. Unset ⇒ quick mode errors clearly. |
| `ASSISTANT_TOOL_IDS` | no | *(empty)* | Comma-separated OpenWebUI tool ids enabled in research mode. Overrides auto-discovery. |
| `ASSISTANT_FEATURES` | no | *(empty)* | Comma-separated native feature ids toggled on in research mode (e.g. `web_search,code_interpreter`). Overrides auto-discovery. |
| `ASSISTANT_DISCOVER` | no | `true` | Auto-discover the model's tool ids + default features from OpenWebUI (`GET /api/models → info.meta`) on every call, so the tool surface follows the model config. `false` → env lists only. |
| `ASSISTANT_PORT` | no | `8000` | HTTP listen port. |
| `ASSISTANT_SOCKET_PATH` | no | `/ws/socket.io` | OpenWebUI socket.io path. |
| `ASSISTANT_TIMEOUT_MS` | no | `240000` | Hard per-query timeout (ms). |
| `ASSISTANT_JWT_TTL_SECONDS` | no | `600` | Lifetime of the per-request JWT (s). *(Relevant only while the mint-path stands; see the auth note above.)* |

> 🔴 **Security:** the assistant authenticates to OpenWebUI as **one fixed,
> dedicated, least-privilege service identity** (never per-user, never an
> admin/human account) — scoped to only what it needs: `POST /api/chat/completions`
> + its own socket events. The credential is injected from your secret store at
> deploy time; never baked into the image or committed.

## Usage

Endpoint: `POST http://<host>:<port>/mcp` (Streamable HTTP). Liveness: `GET /healthz`.

Example MCP `tools/call`:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "assistant",
    "arguments": { "query": "Summarize the attached document.", "mode": "research" }
  }
}
```

The result's `content[0].text` is the answer string.

## Architecture

- **`src/index.js`** — Express app + MCP server. Exposes `POST /mcp` (Streamable
  HTTP, **stateless**: a fresh `McpServer` + `StreamableHTTPServerTransport` per
  request, so there is no session state to leak or wedge) and `GET /healthz`.
- **`src/owui.js`** — the OpenWebUI mechanism (`askOpenWebUI`):
  1. Mint a short-lived **JWT** (`HS256`, `{ id: userId }`) signed with the
     OpenWebUI signing secret. The OWUI socket is **JWT-only**; the same JWT also
     authorizes the HTTP `POST` — one credential.
  2. **socket.io** connect (websocket transport) → get `sid`, auto-join `user:{id}`.
  3. `POST /api/chat/completions` with `chat_id = "temporary:<socket sid>:<uuid>"`. The `temporary:`
     prefix makes OWUI treat the chat as **ephemeral** and never persist it. The
     HTTP call returns only a task ack; the answer streams over the socket.
  4. Read `events`: for `chat:completion`, `data.output` is a **growing snapshot**
     array — keep the **last** one. The turn is **done** on a `chat:outlet` event
     (or `chat:completion` with `done:true`) — keyed off that, **not**
     token-quiescence (tool execution can be silent >10s and would false-finish).
  5. The answer = the `message`-type item in the final snapshot, joining
     `content[].text`.

  **Tool surface** (research mode): when discovery is on, `GET /api/models` →
  `info.meta` is read before the socket call and the model's own `toolIds`
  (`tool_ids`) + `defaultFeatureIds` (`features`) are echoed into the completion
  body — so the request uses exactly the tools enabled on the model, tracking
  changes automatically. Explicit `ASSISTANT_TOOL_IDS` / `ASSISTANT_FEATURES`
  override discovery.
- **`src/config.js`** — environment resolution + per-mode model selection.

## Develop / run

```bash
npm install
ASSISTANT_OWUI_URL=http://open-webui:8080 \
ASSISTANT_OWUI_SECRET=… ASSISTANT_OWUI_USER_ID=… \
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

CI (`.github/workflows/build.yml`) builds and pushes
`ghcr.io/intarweb/mcp-assistant:latest` on every push to `main` (and version tags).

## License

MIT — see [LICENSE](LICENSE).
