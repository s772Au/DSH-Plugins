/**
 * Configuration defaults and the deep-merge that fills them in.
 *
 * `host/index.js` validates the plugin row with Schemastery (`Config`), which
 * supplies its own `.default(...)` values. This module carries the *same*
 * defaults in plain data and applies them again inside `mapConfig`, because the
 * two paths can be reached independently:
 *
 *  - the Loader validates the row before `apply` runs, so `apply` normally sees
 *    a fully populated object;
 *  - `apply` is also reachable from tests and from a host that skips schema
 *    validation, and a half-populated config must still produce a usable AWK
 *    configuration rather than `undefined` sections.
 *
 * Plain Node: no `@deepseek-ai/*` import, so it is testable in a bare process.
 *
 * @module @local/awk-webkit/host/config
 */

/** Backend types AWK accepts. Mirrors `BackendConfig.type` in CONTRACT.md §3. */
export const BACKEND_TYPES = /** @type {const} */ ([
  'tavily',
  'searxng',
  'serper',
  // Key-less engines driven through the renderer; no API key, no cost.
  'free-bing',
  'free-ddg',
  'free-wikipedia',
  'free-mwmbl',
  'free-searchmysite',
  'free-baidu',
  'free-startpage',
  'free-bing-news',
  'free-google-news',
  'platform-github',
  'platform-hackernews',
  'platform-stackexchange',
  'platform-huggingface',
  'platform-npm',
  'platform-openalex',
  'platform-devto',
  'platform-crossref',
  'platform-arxiv',
])

/** Output formats `WebFetch` can produce. Mirrors CONTRACT.md §5. */
export const OUTPUT_FORMATS = /** @type {const} */ (['markdown', 'text', 'json', 'html'])

/** Render strategies for `WebFetch`. Mirrors CONTRACT.md §5. */
export const RENDER_STRATEGIES = /** @type {const} */ (['auto', 'static', 'spa', 'none'])

/** Injection severities that block a fetch. */
export const BLOCK_SEVERITIES = /** @type {const} */ (['low', 'medium', 'high', 'critical'])

/** Egress ports offered when the target port is refused. */
export const ALLOWED_PORTS = /** @type {const} */ ([443, 8443, 80, 8080])

/**
 * Default backend roster. Free key-less engines are on out of the box; every
 * other source stays off until the operator opts in. Only DuckDuckGo Lite and
 * Startpage (general) and Wikipedia (encyclopedic) are on by default: the
 * 2026-12-18 audit found Bing degrading multi-word queries from this network
 * and Mwmbl too small to help a fusion. Startpage needs a proxy exit in CN.
 */
export const DEFAULT_BACKENDS = [
  { id: 'free-ddg', type: 'free-ddg', enabled: true, priority: 100, timeoutMs: 20_000 },
  { id: 'free-startpage', type: 'free-startpage', enabled: true, priority: 90, timeoutMs: 8_000 },
  { id: 'free-bing', type: 'free-bing', enabled: false, priority: 95, timeoutMs: 20_000 },
  { id: 'free-baidu', type: 'free-baidu', enabled: false, priority: 85, timeoutMs: 15_000 },
  { id: 'free-mwmbl', type: 'free-mwmbl', enabled: false, priority: 70, timeoutMs: 20_000 },
  { id: 'free-wikipedia', type: 'free-wikipedia', enabled: true, priority: 60, timeoutMs: 20_000 },
  { id: 'free-bing-news', type: 'free-bing-news', enabled: false, priority: 40, timeoutMs: 10_000 },
  { id: 'free-google-news', type: 'free-google-news', enabled: false, priority: 35, timeoutMs: 10_000 },
  { id: 'free-searchmysite', type: 'free-searchmysite', enabled: false, priority: 25, timeoutMs: 20_000 },
  { id: 'tavily', type: 'tavily', enabled: false, priority: 100, timeoutMs: 20_000 },
  { id: 'searxng', type: 'searxng', enabled: false, priority: 80, baseUrl: 'http://localhost:8080', timeoutMs: 20_000 },
  { id: 'serper', type: 'serper', enabled: false, priority: 60, timeoutMs: 20_000 },
]

/** Complete default configuration. Every user field overrides a key here. */
export const DEFAULTS = Object.freeze({
  search: {
    enabled: true,
    defaultMaxResults: 10,
    backends: DEFAULT_BACKENDS,
  },
  fetch: {
    enabled: true,
    formats: ['markdown'],
    maxHtmlBytes: 10_485_760,
    timeoutMs: 30_000,
    renderStrategy: 'auto',
  },
  security: {
    ssrf: {
      allowPrivateIps: false,
      allowLoopback: false,
      maxRedirects: 5,
    },
    injection: {
      blockSeverity: 'high',
    },
  },
  script: {
    enabled: false,
    headless: true,
    humanize: false,
    timeoutMs: 30_000,
    /** Empty = let Playwright resolve its bundled browser. */
    chromePath: '',
  },
  proxy: {
    enabled: false,
    mode: 'direct',
    endpoint: 'http://127.0.0.1:7890',
    username: '',
    password: '',
    clashConfigPath: '',
    clashBinaryPath: '',
    clashPort: 7891,
  },
  model: {
    baseUrl: '',
    apiKey: '',
    model: '',
  },
})

/**
 * Recursively merge `patch` over `base` and return a new object.
 *
 * Arrays are replaced, not concatenated: the backends list is a user-authored
 * roster, and merging it index-wise would resurrect disabled defaults. `null`
 * never overwrites a default — a UI that clears a field sends `null`, and that
 * must fall back rather than poison the AWK config with a null section.
 *
 * @param {unknown} base - default tree.
 * @param {unknown} patch - user tree (may be partial, may be `undefined`).
 * @returns {unknown} merged tree; `base` when `patch` is not a plain object.
 */
export function deepMerge(base, patch) {
  // An array is a value, not a container: replacing it wholesale is the only
  // correct merge. Merging element-wise would keep the default rows and lose the
  // user's, which silently disabled every configured search backend.
  if (Array.isArray(patch)) return patch
  if (!isPlainObject(patch)) return patch === undefined ? base : patch
  if (!isPlainObject(base)) return patch
  const out = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (value === null) continue
    out[key] = key in base ? deepMerge(base[key], value) : value
  }
  return out
}

/**
 * Fill every missing field of `config` from {@link DEFAULTS}.
 *
 * @param {unknown} config - raw plugin config from the Loader.
 * @returns {typeof DEFAULTS} a complete configuration tree.
 */
export function resolveConfig(config) {
  return /** @type {typeof DEFAULTS} */ (deepMerge(DEFAULTS, config))
}

/**
 * Map the plugin's configuration onto the AWK facade's `GlobalConfig`
 * (CONTRACT.md §8).
 *
 * Two shape differences are resolved here rather than in AWK:
 *
 *  1. **Backend rows.** The UI offers `{ id, type, enabled, priority, apiKey?,
 *     baseUrl?, timeoutMs }`. `@awk/search`'s `BackendConfig` instead wants
 *     `{ id, name, priority, costPerRequest, enabled, config, timeoutMs,
 *     maxRetries }` — a display `name`, a cost, and a nested `config` bag. The
 *     type is preserved inside `config.type` so nothing is lost.
 *  2. **Security.** The UI groups `ssrf` / `injection` under `security`; the
 *     facade forwards that section straight to `@awk/security` as
 *     `SecurityGateConfig`, so the nesting is passed through unchanged.
 *
 * `model` is only emitted when a model is actually named: an empty `baseUrl` or
 * `model` would make `WebScript.workflow` resolve a provider to nothing useful,
 * and omitting the key lets AWK report that cleanly instead.
 *
 * @param {unknown} config - raw plugin config from the Loader.
 * @returns {Record<string, unknown>} argument for `awk.configure()`.
 */
/**
 * Unwrap Schemastery's `volatile()` references into plain JSON values.
 *
 * A volatile field resolves to a reference object carrying `get()` (and a
 * write symbol) rather than the value itself, because the Host keeps those
 * fields live-editable. Everything downstream — AWK's `configure()`, the tool
 * implementations — needs plain data, so unwrap once at the boundary.
 *
 * @param {unknown} value - resolved config, possibly containing references.
 * @returns {unknown} the same shape with every reference read.
 */
export function plainConfig(value) {
  if (value === null || typeof value !== 'object') return value
  if (typeof value.get === 'function') return plainConfig(value.get())
  if (Array.isArray(value)) return value.map(plainConfig)
  const out = {}
  for (const [key, child] of Object.entries(value)) out[key] = plainConfig(child)
  return out
}

export function mapConfig(config, extras = {}) {
  // `apply` already normalises a malformed root, but `mapConfig` is exported and
  // also called from `buildToolSpecs`; a null/array root must not make the
  // mapping throw on its first section access.
  const c = plainConfig(resolveConfig(isPlainObject(config) ? config : {}))
  const headerPlan = extras.headerPlan
  const portFallback = extras.portFallback
  const exit = resolveProxyEndpoint(c)
  const backends = (Array.isArray(c.search.backends) ? c.search.backends : [])
    // Unknown adapter types must not be silently rewritten to a different
    // adapter (the old `custom` fallback had no factory, so such rows vanished
    // inside SearchService after looking configured). Drop them at the boundary.
    .filter((b) => isPlainObject(b) && typeof b.id === 'string' && b.id !== '' && BACKEND_TYPES.includes(String(b.type ?? '')))
    .map((b) => {
      // `@awk/search` reads adapter settings from a nested `config` bag
      // (`config.type`, `config.apiKey`, `config.baseUrl`); a flat object makes
      // its factory throw on the first property access.
      const adapterOptions = isPlainObject(b.options) ? b.options : {}
      const adapterConfig = {
        ...adapterOptions,
        type: String(b.type),
        // The exit applies to search backends as much as to fetches. Backends
        // speak through axios, so they carry the endpoint here and pick it up in
        // their HTTP client; without it `web_search` dialled out directly while
        // `web_fetch` honoured the proxy.
        ...(exit !== undefined ? { proxy: exit } : {}),
        ...(typeof b.apiKey === 'string' && b.apiKey !== '' ? { apiKey: b.apiKey } : {}),
        ...(typeof b.baseUrl === 'string' && b.baseUrl !== '' ? { baseUrl: b.baseUrl } : {}),
        ...(typeof b.site === 'string' && b.site !== '' ? { site: b.site } : {}),
        ...(typeof b.sort === 'string' && b.sort !== '' ? { sort: b.sort } : {}),
        ...(typeof b.maxResults === 'number' && Number.isFinite(b.maxResults) && b.maxResults > 0
          ? { maxResults: Math.min(250, Math.floor(b.maxResults)) }
          : {}),
      }
      return {
        id: b.id,
        // Display name; `@awk/search` requires it and the UI only supplies a type.
        name: typeof b.name === 'string' && b.name !== '' ? b.name : String(b.type ?? b.id),
        enabled: b.enabled !== false,
        priority: numberOr(b.priority, 50),
        weight: numberOr(b.weight, 1),
        timeoutMs: numberOr(b.timeoutMs, 20_000),
        maxRetries: numberOr(b.maxRetries, 1),
        config: adapterConfig,
      }
    })

  const global = {
    search: {
      backends,
      fusion: { strategy: 'rrf', rrfK: 60 },
      // CONTRACT.md §3 names this `{ strategy, hammingThreshold }`, but
      // `@awk/search`'s own `DedupeConfig` is `{ normalizeUrl, simHash: {
      // enabled, threshold, shingleSize }, keepStrategy }`. The host is the
      // adapter, so we emit what the implementation actually reads.
      dedupe: {
        normalizeUrl: true,
        simHash: { enabled: true, threshold: 3, shingleSize: 3 },
        keepStrategy: 'best-score',
      },
      defaults: {
        // A bad operator value used to reach SearchService as maxResults=0,
        // which disabled truncation. Match tools/provider and fall back to 10.
        maxResults: positiveIntOr(c.search.defaultMaxResults, 10),
        timeoutMs: 20_000,
      },
      logLevel: 'warn',
    },
    security: {
      ssrf: {
        allowPrivateIps: c.security.ssrf.allowPrivateIps === true,
        allowLoopback: c.security.ssrf.allowLoopback === true,
        maxRedirects: numberOr(c.security.ssrf.maxRedirects, 5),
        // A proxy resolves hostnames itself, so a local lookup is not the address
        // the connection will use. Under a fake-ip resolver (FlClash, mihomo) that
        // answer is a stub in a reserved range and denying on it blocks ordinary
        // sites. Resolution policy belongs to the exit the operator chose.
        trustProxyResolver: exit !== undefined,
      },
      injection: {
        blockSeverity: oneOf(c.security.injection.blockSeverity, BLOCK_SEVERITIES, 'high'),
      },
    },
    extract: {
      formats: (() => {
        const wanted = (Array.isArray(c.fetch.formats) ? c.fetch.formats : []).filter((f) => OUTPUT_FORMATS.includes(f))
        // An explicit list made only of unknown values would otherwise arrive as
        // `[]` and leave the extractor with no output format at all.
        return wanted.length > 0 ? wanted : [...DEFAULTS.fetch.formats]
      })(),
      ...(headerPlan !== undefined ? { headerPlan } : {}),
      ...(portFallback !== undefined ? { portFallback } : {}),
      maxHtmlBytes: numberOr(c.fetch.maxHtmlBytes, 10_485_760),
      timeoutMs: numberOr(c.fetch.timeoutMs, 30_000),
      render: oneOf(c.fetch.renderStrategy, RENDER_STRATEGIES, 'auto'),
      ...(typeof c.script.chromePath === 'string' && c.script.chromePath !== ''
        ? { launchOptions: { executablePath: c.script.chromePath } }
        : {}),
    },
    script: {
      headless: c.script.headless !== false,
      timeoutMs: numberOr(c.script.timeoutMs, 30_000),
      ...(typeof c.script.chromePath === 'string' && c.script.chromePath !== ''
        ? { launchOptions: { executablePath: c.script.chromePath } }
        : {}),
    },
    // `humanize` is not a `SessionPoolConfig` member: `@awk/script` takes it as a
    // sibling option. Emitted at the top level of GlobalConfig so the facade can
    // forward it, rather than nested under `script` where it would be dropped.
    humanize: { enabled: c.script.humanize !== false },
  }

  // Emitted as one endpoint object rather than the config's own shape: the
  // facade forwards `{ server, username?, password? }` to `@awk/extract` and
  // `@awk/script`, and a resolved endpoint cannot be misread as a raw config.
  // Always assign, even when `exit` is `undefined`. `@awk/facade`'s
  // `mergeSection` keeps whatever the previous configure left behind, so a key
  // that is simply absent never clears the earlier value: a proxy would keep
  // routing after the operator switched it off. Writing the key with `undefined`
  // makes the shallow merge overwrite it.
  global.extract.proxy = exit
  global.proxy = exit

  if (c.model && typeof c.model.model === 'string' && c.model.model !== '' &&
      typeof c.model.baseUrl === 'string' && c.model.baseUrl !== '') {
    global.model = {
      baseUrl: c.model.baseUrl,
      model: c.model.model,
      ...(c.model.apiKey !== '' ? { apiKey: c.model.apiKey } : {}),
    }
  }

  return global
}

/**
 * Turn the plugin's `proxy` config into a dialable endpoint, or `undefined`.
 *
 * Returns `undefined` when the feature is off or the mode has no endpoint yet
 * (`clash` supplies one only after the core is up), so callers can treat
 * "no proxy" and "proxy not ready" the same way.
 *
 * @param {typeof DEFAULTS} c - resolved config.
 * @returns {{ server: string, username?: string, password?: string } | undefined} the endpoint.
 */
export function resolveProxyEndpoint(c) {
  if (c.proxy?.enabled !== true) return undefined
  const mode = c.proxy.mode
  if (mode === 'direct') return undefined
  if (mode === 'clash') {
    // Served by the core we launch; the port is the only part we know up front.
    return {
      server: `http://127.0.0.1:${Number(c.proxy.clashPort) || 7891}`,
      ...(c.proxy.username ? { username: c.proxy.username } : {}),
      ...(c.proxy.password ? { password: c.proxy.password } : {}),
    }
  }
  const endpoint = typeof c.proxy.endpoint === 'string' ? c.proxy.endpoint.trim() : ''
  if (endpoint === '') return undefined
  return {
    server: endpoint,
    ...(c.proxy.username ? { username: c.proxy.username } : {}),
    ...(c.proxy.password ? { password: c.proxy.password } : {}),
  }
}

/** Whether a value is a plain object (not `null`, not an array). */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Coerce to a finite number, falling back to `fallback`. */
function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** Coerce to a positive safe integer, falling back to `fallback`. */
function positiveIntOr(value, fallback) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

/** Keep `value` when it is in `allowed`, otherwise use `fallback`. */
function oneOf(value, allowed, fallback) {
  return allowed.includes(/** @type {never} */ (value)) ? value : fallback
}
