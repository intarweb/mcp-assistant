/**
 * Environment-driven configuration. All operational values come from the
 * environment (12-factor); nothing is hardcoded except safe defaults. The OWUI
 * signing secret is read once at boot and never logged.
 *
 * See the README env table for the authoritative list + descriptions.
 */

function required(name) {
  const v = process.env[name];
  if (!v) {
    throw new Error(`missing required env ${name} (see README env table)`);
  }
  return v;
}

function optional(name, fallback) {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadConfig() {
  return {
    // OpenWebUI endpoint + auth.
    owuiUrl: optional('ASSISTANT_OWUI_URL', 'http://open-webui:8080').replace(/\/+$/, ''),
    owuiSecret: required('ASSISTANT_OWUI_SECRET'), // WEBUI_SECRET_KEY (locket)
    owuiUserId: required('ASSISTANT_OWUI_USER_ID'), // dedicated least-priv service user
    socketPath: optional('ASSISTANT_SOCKET_PATH', '/ws/socket.io'),

    // Model selection per mode. research = full agentic model (tools); quick = fast.
    modelResearch: optional('ASSISTANT_MODEL_RESEARCH', 'sparx'),
    modelQuick: optional('ASSISTANT_MODEL_QUICK', ''), // Justin wires quick later
    // Comma-separated OWUI tool ids for research mode (e.g. "server:mcp:bifrost").
    toolIds: optional('ASSISTANT_TOOL_IDS', '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),

    // Server + limits.
    port: intEnv('ASSISTANT_PORT', 8000),
    timeoutMs: intEnv('ASSISTANT_TIMEOUT_MS', 240000),
    // JWT lifetime (s). Short-lived, minted per request.
    jwtTtlSeconds: intEnv('ASSISTANT_JWT_TTL_SECONDS', 600),
  };
}

/** Resolve the model for a given mode; throws if quick is requested but unconfigured. */
export function modelForMode(cfg, mode) {
  if (mode === 'quick') {
    if (!cfg.modelQuick) {
      throw new Error(
        'mode "quick" requested but ASSISTANT_MODEL_QUICK is not set (quick model not yet wired)'
      );
    }
    return { model: cfg.modelQuick, toolIds: [] }; // quick = fast model, no tools
  }
  // research (default): full agentic model + tools
  return { model: cfg.modelResearch, toolIds: cfg.toolIds };
}
