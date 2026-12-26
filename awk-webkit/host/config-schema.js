/**
 * The plugin's Schemastery configuration schema.
 *
 * Kept apart from `index.js` because TWO Loader entries share it: the
 * agent-preset rows (which mount the tools) and the host-level config row
 * (the package-root row (`./index.js` with `configOnly: true`)). The config row seeds
 * the schema with the operator file's values so the form opens on the settings
 * actually in effect, and so a save does not start from `DEFAULTS` and silently
 * drop them.
 *
 * The schema has to be real Schemastery: the Loader only projects a `Config` that
 * satisfies the protocol (`Symbol.for('schemastery')`, `type`, `meta`), and the
 * Settings client rebuilds it with `new Schema(serialized)`. The implementation is
 * vendored under `../vendor/` because a profile-installed bundle cannot resolve
 * the Harness's own packages.
 *
 * @module @local/awk-webkit/host/config-schema
 */

import {
  ALLOWED_PORTS,
  BACKEND_TYPES,
  BLOCK_SEVERITIES,
  OUTPUT_FORMATS,
  RENDER_STRATEGIES,
  resolveConfig,
} from './config.js'
import { z as fallbackZ } from './schema.js'

let realZ
try {
  const mod = await import('../vendor/node_modules/@deepseek-ai/schemastery/lib/index.mjs')
  realZ = mod.default ?? mod.Schema ?? mod
} catch {
  realZ = undefined
}

/** Whether the vendored real Schemastery loaded (the Settings form needs it). */
export const vendored = realZ !== undefined

/**
 * Build a closed-set union from the same constants `mapConfig` and the client
 * use. Hand-written lists drifted: `custom` (offered by the client), `critical`
 * (offered by the client and accepted by `BLOCK_SEVERITIES`), and numeric ports
 * were all rejected by the real Schemastery validator even though the rest of
 * the plugin expected them.
 */
const unionOf = (z, values) => z.union(values.map((value) => z.const(value)))

export function buildConfig(defaults = {}) {
  const z = realZ ?? fallbackZ
  // Seed every leaf default, not only the root `.default(defaults)`. The Loader
  // validates the row's own object (`{ configOnly: true }` / a saved row), and
  // real Schemastery does NOT merge a root `default(object)` into a provided
  // input: only the child defaults are applied. With unseeded children, the
  // Loader resolved the config row to DEFAULTS, and `effectiveConfig` then gave
  // the row precedence over the operator file — wiping the file's settings.
  const seeded = resolveConfig(defaults)
  // An unconfigured row starts from the real default roster (free engines,
  // paid rows off) instead of an empty list. An explicit [] in the operator
  // file still wins, so "no backends" remains a representable choice.
  const seededBackends = Array.isArray(defaults?.search?.backends)
    ? defaults.search.backends
    : seeded.search.backends
  const backends = z.array(
    z.object({
      id: z.string().default('backend').description('Identifier shown in logs.'),
      type: unionOf(z, BACKEND_TYPES)
        .default('tavily')
        .description('Backend adapter. free-* engines need no API key.'),
      // Array-element fields cannot carry `volatile`: the Host requires a fixed
      // object path, and an array index is not one. The whole array is marked
      // volatile below instead, which keeps the list editable as one value.
      enabled: z.boolean().default(true).description('Query this backend.'),
      priority: z.number().default(50).description('Lower runs first.'),
      apiKey: z.string().default('').role('secret').description('API key (Tavily / Serper).'),
      baseUrl: z.string().default('').description('SearXNG instance URL.'),
      site: z.string().default('').description('Stack Exchange site (e.g. stackoverflow, security).'),
      sort: z.string().default('').description('Optional platform sort parameter (e.g. votes, relevance).'),
      maxResults: z.number().default(0).description('Per-backend result cap; 0 means the request default.'),
      timeoutMs: z.number().default(20_000).description('Per-request timeout.'),
    }),
  ).default(seededBackends).volatile().description('Search backends, tried in priority order.')

  return z.object({
    search: z.object({
      enabled: z.boolean().default(seeded.search.enabled).volatile()
        .description('Route DSH web_search through AWK.'),
      defaultMaxResults: z.number().default(seeded.search.defaultMaxResults).volatile()
        .description('Results returned when the caller sets no limit.'),
      backends,
    }).description('Web_Search'),

    fetch: z.object({
      enabled: z.boolean().default(seeded.fetch.enabled).volatile()
        .description('Route DSH web_fetch through AWK.'),
      formats: z.array(unionOf(z, OUTPUT_FORMATS))
        .default(seeded.fetch.formats).volatile().description('Output formats.'),
      maxHtmlBytes: z.number().default(seeded.fetch.maxHtmlBytes).volatile()
        .description('Reject pages larger than this.'),
      timeoutMs: z.number().default(seeded.fetch.timeoutMs).volatile()
        .description('Fetch timeout.'),
      renderStrategy: unionOf(z, RENDER_STRATEGIES)
        .default(seeded.fetch.renderStrategy).volatile().description('When to render with a browser.'),
    }).description('Web_Fetch'),

    security: z.object({
      ssrf: z.object({
        allowPrivateIps: z.boolean().default(seeded.security.ssrf.allowPrivateIps).volatile()
          .description('Allow RFC1918 / private destinations.'),
        allowLoopback: z.boolean().default(seeded.security.ssrf.allowLoopback).volatile()
          .description('Allow 127.0.0.0/8 destinations.'),
        maxRedirects: z.number().default(seeded.security.ssrf.maxRedirects).volatile()
          .description('Maximum redirect hops; each hop is re-checked.'),
      }).description('SSRF guard'),
      injection: z.object({
        blockSeverity: unionOf(z, BLOCK_SEVERITIES)
          .default(seeded.security.injection.blockSeverity).volatile()
          .description('Refuse content at or above this prompt-injection severity.'),
      }).description('Prompt-injection guard'),
    }).description('Security'),

    script: z.object({
      enabled: z.boolean().default(seeded.script.enabled).volatile()
        .description('Enable Web_Script tools.'),
      headless: z.boolean().default(seeded.script.headless).volatile()
        .description('Run the browser headless.'),
      humanize: z.boolean().default(seeded.script.humanize).volatile()
        .description('Apply human-like mouse / typing / scroll behaviour.'),
      timeoutMs: z.number().default(seeded.script.timeoutMs).volatile()
        .description('Script timeout.'),
      chromePath: z.string().default(seeded.script.chromePath ?? '').volatile()
        .description('Path to a Chrome/Chromium binary. Empty = Playwright browser, then an installed Chrome/Edge.'),
    }).description('Web_Script'),

    proxy: z.object({
      enabled: z.boolean().default(seeded.proxy.enabled).volatile()
        .description('Route AWK traffic through a local proxy instead of the direct connection.'),
      mode: z.union([z.const('direct'), z.const('flclash'), z.const('clash')]).default(seeded.proxy.mode).volatile()
        .description('Where the exit comes from: flclash reuses a running client, clash launches a core with the config below.'),
      endpoint: z.string().default(seeded.proxy.endpoint).volatile()
        .description('Proxy URL for mode=flclash. http://, socks5://, and socks5h:// are all dialled by AWK.'),
      username: z.string().default(seeded.proxy.username).volatile()
        .description('Proxy username, when the exit needs one.'),
      password: z.string().default(seeded.proxy.password).role('secret').volatile()
        .description('Proxy password, when the exit needs one.'),
      clashConfigPath: z.string().default(seeded.proxy.clashConfigPath).volatile()
        .description('Clash YAML config for mode=clash. Provide your own configuration.'),
      clashBinaryPath: z.string().default(seeded.proxy.clashBinaryPath).volatile()
        .description('Clash core binary for mode=clash. Provide your own binary.'),
      clashPort: z.number().default(seeded.proxy.clashPort).volatile()
        .description('Local mixed port for mode=clash to serve on.'),
    }).description('Proxy egress'),


    // Internal marker for the package-root config row. Deliberately NOT volatile:
    // the Settings form only projects volatile fields as editable, so this cannot
    // be switched from the UI and silently strip the tools.
    configOnly: z.boolean().default(false)
      .description('Internal: this row supplies configuration and the Client page only.'),

    model: z.object({
      baseUrl: z.string().default(seeded.model.baseUrl).volatile()
        .description('OpenAI-compatible endpoint for workflow mode.'),
      apiKey: z.string().default(seeded.model.apiKey).role('secret').volatile()
        .description('API key for that endpoint.'),
      model: z.string().default(seeded.model.model).volatile()
        .description('Model id used by workflow mode.'),
    }).description('Model (WebScript workflow)'),
  }).default(defaults)
}
