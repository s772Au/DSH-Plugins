/**
 * Logging helpers: a tolerant logger plus secret redaction.
 *
 * The plugin logs configuration at load and any degradation afterwards. Those
 * messages may contain user-supplied API keys, so every string passes through
 * {@link redact} before it reaches the sink. Redaction is deliberately
 * pattern-based and runs on the whole message: interpolating an object with
 * `JSON.stringify` is exactly the path by which a key would otherwise leak.
 *
 * Plain Node: no `@deepseek-ai/*` import.
 *
 * @module @local/awk-webkit/host/log
 */

/**
 * Secret-like token patterns, applied longest-prefix first.
 *
 * The `tvly-`/`sk-` prefixes are the documented Tavily and OpenAI-style shapes;
 * the bare-hex and long-alphanumeric arms catch generic bearer tokens and
 * SearXNG-style secret keys that carry no recognizable prefix.
 */
const SECRET_PATTERNS = [
  /\b(?:sk|tvly|srpr|xoxb|ghp|gho|AKIA)[-_][A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /\b[A-Fa-f0-9]{32,}\b/g,
  /\b[A-Za-z0-9_-]{40,}\b/g,
]

/**
 * Replace anything that looks like a credential with `***`.
 *
 * @param {unknown} value - message, error, or object to render.
 * @returns {string} a string safe to log.
 */
export function redact(value) {
  let text
  if (typeof value === 'string') text = value
  else if (value instanceof Error) text = value.message || String(value)
  else {
    try {
      text = JSON.stringify(value)
    } catch {
      text = String(value)
    }
  }
  if (text === undefined || text === null) return ''
  let out = String(text)
  // Credentials in URL userinfo (`http://user:password@proxy:7890`) match none of
  // the token shapes above, and operator configs use exactly that form for an
  // authenticated proxy or a database/webhook URL.
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+):([^\s/@]+)@/gi, '$1***:***@')
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '***')
  return out
}

/**
 * Key names whose value is a credential, whatever shape the value takes.
 *
 * Matched against the *whole* key with `apiKey`/`api_key` etc. as one pattern:
 * a bare `key` would also hit object keys like `keys` or `hotkey` in ordinary
 * settings and destroy their diagnostic value.
 */
const SECRET_KEY = /(?:api[-_]?key|access[-_]?key|private[-_]?key|secret|token|password|passwd|credential|authorization|bearer|cookie|dsn|connection[-_]?string|webhook|session[-_]?id)/i

/**
 * Deep-copy `value` with every credential removed, for diagnostics written to disk.
 *
 * Two layers, in this order:
 *
 *  1. a string or number under a secret-named key is replaced by `***` outright —
 *     the value never reaches the file, not even its shape;
 *  2. every other string passes through {@link redact}, so a key stored under an
 *     innocent-looking name (or echoed inside a message) is still masked.
 *
 * Cycles become `'[Circular]'`; shared (non-cyclic) references are serialised
 * once per occurrence, which is fine for a diagnostics dump.
 *
 * @param {unknown} value - configuration or message payload.
 * @param {Set<object>} [seen] - ancestors on the current path (cycle guard).
 * @returns {unknown} a JSON-safe copy with credentials masked.
 */
export function redactValue(value, seen = new Set(), secretBranch = false) {
  if (typeof value === 'string') return secretBranch ? '***' : redact(value)
  if (typeof value === 'number') return secretBranch ? '***' : value
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) return value.map((item) => redactValue(item, seen, secretBranch))
    const out = {}
    for (const [key, child] of Object.entries(value)) {
      const childSecret = SECRET_KEY.test(key)
      if (childSecret && (typeof child === 'string' || typeof child === 'number')) {
        out[key] = '***'
        continue
      }
      // A secret-named *container* keeps its shape (so a provider object stays
      // diagnosable) but every scalar leaf inside it is masked: that closes the
      // `apiKey: { raw: 'abc' }` / `tokens: ['a','b']` leak without turning the
      // whole structure into `'***'`.
      out[key] = redactValue(child, seen, secretBranch || childSecret)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/**
 * Build a logger that tolerates both `ctx.logger(name)` and `ctx.logger`.
 *
 * Every call is wrapped: a broken sink must never take the plugin down, since
 * this plugin's whole contract is "degrade, do not crash".
 *
 * @param {unknown} ctx - the cordis context.
 * @param {string} [pluginName] - child logger name.
 * @returns {{ warn: (message: string) => void, info: (message: string) => void, error: (message: string) => void }} logger.
 */
export function makeLogger(ctx, pluginName = 'awk-webkit') {
  const maybeLogger = Reflect.get(Object(ctx ?? {}), 'logger')
  const sink = typeof maybeLogger === 'function' ? maybeLogger(pluginName) : maybeLogger
  const emit = (level) => (message) => {
    try {
      const fn = Reflect.get(Object(sink ?? {}), level)
      if (typeof fn === 'function') fn.call(sink, redact(message))
    } catch {
      /* logging is best-effort */
    }
  }
  return {
    warn: emit('warn'),
    info: emit('info'),
    error: emit('error'),
  }
}
