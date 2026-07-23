/**
 * OpenWebUI ephemeral chat client.
 *
 * Runs one query through OpenWebUI's chat pipeline and returns ONLY the final
 * answer text — WITHOUT persisting anything (hard requirement: no chat sticks
 * around). Mechanism (proven against the live OWUI; do not re-derive):
 *
 *   1. Mint a short-lived JWT (HS256, {id: userId}) signed with WEBUI_SECRET_KEY.
 *      The OWUI socket is JWT-ONLY (an sk- API key does NOT authenticate the
 *      socket). The SAME JWT also authorizes the HTTP POST (Bearer) — one credential.
 *   2. socket.io connect (websocket transport) → get `sid`, auto-join room user:{id}.
 *   3. POST /api/chat/completions with chat_id = "local:"+uuid. The `local:` prefix
 *      makes OWUI treat the chat as ephemeral and NEVER write it to the DB. The HTTP
 *      call returns only a task ack; the answer streams over the socket.
 *   4. Read `events`: for type "chat:completion", `data.output` is a GROWING SNAPSHOT
 *      array (reasoning / function_call / function_call_output / message items) — keep
 *      the LAST snapshot. The turn is DONE on a `chat:outlet` event (or a
 *      chat:completion with done=true) — key off THAT, never token-quiescence (tool
 *      execution can be silent for >10s and would false-trigger an early finish).
 *   5. The answer = the `message`-type item in the final snapshot, joining its
 *      content[].text.
 */

import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { io } from 'socket.io-client';

function mintJwt(cfg) {
  return jwt.sign(
    { id: cfg.owuiUserId, exp: Math.floor(Date.now() / 1000) + cfg.jwtTtlSeconds },
    cfg.owuiSecret,
    { algorithm: 'HS256' }
  );
}

/** Pull the final answer text out of a chat:completion `output` snapshot. */
function extractMessage(output) {
  if (!Array.isArray(output)) return '';
  // Last message-type item wins (the assistant's final turn).
  let text = '';
  for (const item of output) {
    if (item && item.type === 'message') {
      const parts = Array.isArray(item.content) ? item.content : [];
      text = parts.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('');
    }
  }
  return text;
}

/**
 * Ask OpenWebUI a single query and resolve with the answer string.
 * @param {object} cfg  loadConfig() result
 * @param {string} model  the OWUI model id
 * @param {string[]} toolIds  OWUI tool ids to enable (research mode); [] for none
 * @param {string} query  the user query
 * @returns {Promise<string>}
 */
export function askOpenWebUI(cfg, model, toolIds, query) {
  return new Promise((resolve, reject) => {
    const token = mintJwt(cfg);
    let settled = false;
    let lastOutput = null;

    const socket = io(cfg.owuiUrl, {
      path: cfg.socketPath,
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
      timeout: 20000,
    });

    const timer = setTimeout(() => {
      finish(new Error(`OpenWebUI query timed out after ${cfg.timeoutMs}ms`));
    }, cfg.timeoutMs);

    function finish(err, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.disconnect();
      } catch {
        /* already down */
      }
      if (err) reject(err);
      else resolve(value);
    }

    function done() {
      finish(null, extractMessage(lastOutput));
    }

    socket.on('events', (payload) => {
      const ev = (payload && payload.data) || {};
      const type = ev.type;
      const d = ev.data;
      if (type === 'chat:completion' && d && Array.isArray(d.output)) {
        lastOutput = d.output; // keep the LAST growing snapshot
        if (d.done) done();
      } else if (type === 'chat:outlet') {
        done(); // authoritative end-of-turn signal
      }
    });

    socket.on('connect_error', (err) => finish(new Error(`socket connect_error: ${err.message}`)));
    socket.on('error', (err) => finish(new Error(`socket error: ${err && err.message ? err.message : err}`)));

    socket.on('connect', async () => {
      try {
        // Announce presence so OWUI routes the completion events to our room.
        socket.emit('user-join', { auth: { token } });
        const body = {
          model,
          chat_id: 'local:' + randomUUID(), // ephemeral — OWUI never persists it
          session_id: socket.id,
          id: randomUUID(),
          messages: [{ role: 'user', content: query }],
          ...(toolIds.length ? { tool_ids: toolIds } : {}),
        };
        const res = await fetch(cfg.owuiUrl + '/api/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token, // same JWT authorizes the HTTP call
          },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          finish(new Error(`OWUI POST /api/chat/completions failed: ${res.status} ${detail.slice(0, 200)}`));
          return; // finish is idempotent, but return for clarity (nothing more to do)
        }
        // success body is only a task ack; the answer arrives over the socket
      } catch (err) {
        finish(err);
      }
    });
  });
}
