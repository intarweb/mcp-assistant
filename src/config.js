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
    owuiSecret: required('ASSISTANT_OWUI_SECRET'), // the OpenWebUI signing secret
    owuiUserId: required('ASSISTANT_OWUI_USER_ID'), // dedicated least-priv service user
    socketPath: optional('ASSISTANT_SOCKET_PATH', '/ws/socket.io'),

    // Model selection per mode. research = full agentic model (tools); quick = fast.
    modelResearch: optional('ASSISTANT_MODEL_RESEARCH', ''),
    modelQuick: optional('ASSISTANT_MODEL_QUICK', ''), // wired later
    // Comma-separated OWUI tool ids / features for research mode.
    // Empty = auto-discover from the model's OWN saved config each call (see `discover`).
    toolIds: optional('ASSISTANT_TOOL_IDS', '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    features: optional('ASSISTANT_FEATURES', '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    // Auto-discover the model's tool_ids + default features from OWUI (GET /api/models
    // → info.meta) on every call. The model config is the source of truth, so the tool
    // surface tracks whatever is enabled on the model — no static list to update.
    // Explicit env lists (toolIds/features above) override discovery when set.
    discover: optional('ASSISTANT_DISCOVER', 'true').toLowerCase() !== 'false',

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
    return { model: cfg.modelQuick, toolIds: [], features: [], discover: false }; // quick = fast model, no tools
  }
  // research (default): full agentic model + tools (env lists or auto-discovered)
  return { model: cfg.modelResearch, toolIds: cfg.toolIds, features: cfg.features, discover: cfg.discover };
}
