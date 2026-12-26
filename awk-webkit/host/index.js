/**
 * `@local/awk-webkit` — the Host half of the AWK WebKit plugin.
 *
 * Wires the workspace's `@awk/facade` into three DSH capabilities:
 *
 *  1. **`ctx.web` providers** — `awk` search and fetch providers, so the
 *     built-in `web_search` / `web_fetch` can route through AWK by pinning
 *     `web.searchProvider: awk` / `web.fetchProvider: awk`.
 *  2. **Standalone tools** — `web_search`, `web_fetch`,
 *     `web_script`, registered regardless of whether (1) succeeded.
 *  3. **Configuration** — a Schemastery `Config` rendered by the Web UI and
 *     persisted in the plugin row.
 *
 * ## Degradation contract
 *
 * The facade is loaded lazily by **file URL**, because this bundle is
 * installed into a profile whose `node_modules` does not contain `@awk/*`:
 *
 *     const AWK_URL = new URL('../../packages/awk-facade/dist/index.js', import.meta.url).href
 *
 * Every failure mode below is caught, logged, and turned into a working-but-
 * degraded plugin — never a crash:
 *
 *  - facade absent or unbuildable → tools return `NOT_IMPLEMENTED`;
 *  - `ctx.web` absent, or provider registration rejected → tools still register;
 *  - a tool name already taken → re-register under the `_alt` name.
 *
 * The provider shapes are the verified `dsh-web` contract:
 * `{ id, available(), search(request, signal) }` returning
 * `{ sources: [{ url, title?, snippet?, publishedAt? }], truncated }`, and
 * `{ id, available(), fetch(request, signal) }` returning
 * `{ url, statusCode, body: { kind: 'html'|'text', content }, truncated }`.
 *
 * @module @local/awk-webkit
 */

import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mapConfig, plainConfig, resolveProxyEndpoint } from './config.js'
import { startClashCore } from './clash.js'
import { detectSystemChrome } from './chrome.js'
import { buildConfig, vendored } from './config-schema.js'
import { makeLogger, redact } from './log.js'
import { isConfigOnly, provideSettings } from './settings-runtime.js'
import { effectiveConfig, readFileConfig } from './settings.js'

import { buildToolSpecs } from './tools.js'



/** Cordis plugin name used by loader diagnostics. */
export const name = 'awk-webkit'

/**
 * The only required service seam is the tool registry. `configEditor` lets the
 * Settings UI persist this row; `web` is optional and reached lazily through
 * `ctx.inject` because it may be composed after this bundle.
 */
// Only `tools` is a hard dependency. `configEditor` is read opportunistically to
// wrap its `edit` method with better error reporting, so declaring it here would
// make the plugin wait for a service the agent-preset scope may not expose — and
// a plugin that never activates registers no tools at all.
export const inject = ['tools']

/**
 * `@awk/facade` resolved as a file URL relative to this bundle directory
 * (`<workspace>/bundle/host/../../packages/awk-facade/dist/index.js`).
 *
 * A bare `'@awk/facade'` specifier would resolve against the *profile's*
 * `node_modules`, where the workspace packages are not installed. Computed once
 * at module load: `import.meta.url` is stable for the process.
 */
const AWK_URL = new URL('../../packages/awk-facade/dist/index.js', import.meta.url).href

/** Provider ids registered into `ctx.web`. */
const SEARCH_PROVIDER_ID = 'awk'
const FETCH_PROVIDER_ID = 'awk'

/** Whether the auto-detected browser path has already been announced. */
let detectedChromeLogged = false

/**
 * Fill an empty `script.chromePath` with an actually installed browser.
 *
 * Playwright's downloaded browser is often absent on a machine that already
 * has Chrome or Edge. The missing browser showed up as a long launch warning
 * on every fetch and as NOT_IMPLEMENTED from Web_Script. Resolve it once at
 * the boundary before `mapConfig` so both the facade's Web_Script pool and
 * the extractor browser pool use the same executable. An explicit path (or
 * AWK_CHROME_PATH / CHROME_PATH) is never second-guessed.
 *
 * @param {object} config - plain resolved plugin config.
 * @param {{ info?: Function }} [log] - plugin logger.
 * @returns {object} the original config, or a copy whose `script.chromePath` is set.
 */
function withDetectedChrome(config, log) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return config
  const configured = config.script?.chromePath
  if (typeof configured === 'string' && configured.trim() !== '') return config
  let detected
  try {
    detected = detectSystemChrome({ configured })
  } catch {
    detected = undefined
  }
  if (typeof detected !== 'string' || detected === '') return config
  if (!detectedChromeLogged) {
    detectedChromeLogged = true
    try {
      log?.info?.('awk-webkit: script.chromePath is empty; using installed browser at ' + detected)
    } catch {
      /* logging is optional */
    }
  }
  return { ...config, script: { ...(config.script ?? {}), chromePath: detected } }
}

/** Cached facade namespace; `null` when loading failed (never retried). */
let awkModule = undefined
let awkLoadError = undefined

/**
 * Load `@awk/facade` once, by file URL.
 *
 * @returns {Promise<object | null>} the module namespace, or `null` on failure.
 */
async function loadAwk() {
  if (awkModule !== undefined) return awkModule
  try {
    awkModule = await import(AWK_URL)
  } catch (error) {
    awkLoadError = error
    awkModule = null
  }
  return awkModule
}

/**
 * Plugin configuration, shared with the host-level config row.
 *
 * Schemastery (not zod): the Loader reads a Config only when it satisfies the
 * native Schemastery protocol (`Symbol.for('schemastery')`, `type`, `meta`),
 * which is what projects this into the Settings UI. The schema itself lives in
 * `./config-schema.js` because two Loader entries share it: these preset rows and
 * the host-level `awk-webkit-config` row that the Settings page edits.
 */
// Seeded with the operator file: the Settings form (rendered from this schema by
// the package-root row) must open on the values actually in effect, or the first
// save would silently replace them with DEFAULTS.
export const Config = buildConfig(readFileConfig())

/**
 * Wire the facade and register the tools and providers.
 *
 * @param {object} ctx - the cordis context.
 * @param {unknown} config - the validated row config from the Loader.
 * @returns {Promise<object>} a summary for loader diagnostics.
 */
export function apply(ctx, config) {
  const log = makeLogger(ctx)
  // A cleared field arrives as `null` and a malformed row as a primitive. Both
  // must fall back to the defaults instead of dereferencing null later in
  // `buildToolSpecs`; this is the boundary where that is decided.
  if (config === null || typeof config !== 'object' || Array.isArray(config)) config = {}
  // One operator-file read serves both hashes: the config row (which publishes
  // `awkSettings`) and the fallback for a preset row mounted without that
  // service. `effectiveConfig` is the single owner of the precedence
  // DEFAULTS ← operator file ← row; the old local copy here merged the other way
  // round and only knew `.yaml`, so a Settings row could be overridden by the
  // file and `.yml`/`.json` files were invisible on the fallback path.
  const fileConfig = readFileConfig()
  // The bundle's package-root row carries the configuration and the Client half;
  // the tool rows live inside each agent preset. This half must not register
  // tools or boot a facade here: a host-scope tool registration is invisible to
  // every agent, and it would race the preset rows for the same names.
  if (isConfigOnly(config)) {
    try {
      provideSettings(ctx, config, fileConfig)
      log.info('awk-webkit: config row mounted (configuration + Client page)')
    } catch (error) {
      log.warn('awk-webkit: config row failed to publish settings: ' + redact(error))
    }
    return undefined
  }
  config = effectiveConfig(config, fileConfig)
  // Set when `proxy.mode: 'clash'` brings a core up; the effect below shuts it
  // down with the plugin so a reload does not leave a second core on the port.
  let clashDisposer = undefined
  let clashStarted = false
  let disposed = false
  const disposeClash = async () => {
    const dispose = clashDisposer
    clashDisposer = undefined
    clashStarted = false
    if (typeof dispose === 'function') {
      try {
        await dispose()
      } catch (error) {
        log.warn('awk-webkit: clash core shutdown failed: ' + redact(error))
      }
    }
  }
  // Register the cleanup now, synchronously. Waiting until `clashDisposer` was
  // assigned (only after the async boot) meant the old `if` at the end of apply
  // was never true, so an unload never stopped the core. The same thunk closes
  // the late-boot race: if the plugin is disposed while the core is still
  // starting, the boot path sees `disposed` and stops it immediately.
  try {
    ctx.effect?.(() => async () => {
      disposed = true
      await disposeClash()
    })
  } catch (error) {
    log.warn('awk-webkit: could not bind the clash disposer: ' + redact(error))
  }
  /**
   * A `clash` endpoint is only dialable when THIS process started the core on
   * it. Without that, the port may belong to an unrelated local listener — the
   * probe in `startClashCore` deliberately refuses to trust it — or to nobody.
   * Route direct (proxy disabled) and remember the original `resolved` so a
   * later retry/restart can still bring the core up.
   */
  const runtimeProxyConfig = (plain) => {
    if (plain?.proxy?.enabled === true && plain.proxy.mode === 'clash' && !clashStarted) {
      return { ...plain, proxy: { ...plain.proxy, enabled: false } }
    }
    return plain
  }

  // `config` comes from the Loader's schema resolution: volatile fields are
  // live reference objects (`{ get() }`), so unwrap once here and use plain
  // data everywhere below.
  // The package-root config row (`./settings-runtime.js`) publishes the operator's
  // Settings choices as `awkSettings`. A preset row cannot carry a Settings form
  // — only a *host* row can — so its own `config: {}` is empty by design and the
  // service is the real source. Falling back to the row config + operator file
  // keeps the plugin usable when the config row is absent from the profile.
  const shared = (() => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('awkSettings') : undefined
    } catch {
      // A host whose accessor throws must not take the tools down with it.
      return undefined
    }
  })()
  const readShared = () => {
    if (shared === undefined || shared === null || typeof shared.get !== 'function') return undefined
    try {
      const live = shared.get()
      return live !== null && typeof live === 'object' && !Array.isArray(live) ? live : undefined
    } catch {
      return undefined
    }
  }
  let resolved = plainConfig(readShared() ?? config)

  // Register the tools FIRST, synchronously, before any await: a tool that
  // exists and answers NOT_IMPLEMENTED is strictly better than no tool, and
  // the loader must not see a Promise (it would be an invalid effect and the
  // entry would fail to activate).
  const registered = []
  const state = { awk: null, ready: false }

  // Kick off the facade load in the background; tools pick it up when ready
  // and answer NOT_IMPLEMENTED until then.
  // Live reconfiguration: the config row publishes every save through the
  // `awkSettings` service. The facade is re-configured in place, so search
  // backends, keys and fetch policy take effect without a restart. Tool-level
  // clamps (maxHtmlBytes and the like) were baked into the registered tool
  // definitions at boot and still need a restart, which the Settings page says.
  let liveSerial = 0
  async function applyLiveConfig(next) {
    const serial = ++liveSerial
    if (disposed) return
    let plain
    try {
      plain = plainConfig(next)
    } catch {
      return
    }
    if (plain === null || typeof plain !== 'object' || Array.isArray(plain)) return
    resolved = plain
    const awk = state.awk
    if (!awk) return // the boot path will read the latest `resolved`
    if (plain.proxy?.enabled === true && plain.proxy.mode === 'clash' && !clashStarted) {
      log.warn('awk-webkit: proxy.mode=clash needs a plugin restart to start its core; using direct egress for this save')
    }
    try {
      if (serial !== liveSerial) return // a newer save superseded this one
      const effective = withDetectedChrome(runtimeProxyConfig(plain), log)
      const configured = await awk.configure(mapConfig(effective)
      )
      if (configured?.ok === false) {
        log.warn('awk-webkit: live configure() rejected the mapped config: ' + redact(configured.error))
      } else {
        log.info('awk-webkit: configuration applied from Settings')
      }
    } catch (error) {
      log.warn('awk-webkit: live reconfigure failed: ' + redact(error))
    }
  }

  const booting = (async () => {
    let awk = null
    try {
      awk = await loadAwk()
    } catch (error) {
      log.error('awk-webkit: failed to load @awk/facade: ' + redact(error))
    }
    if (!awk) {
      log.error(
        'awk-webkit: @awk/facade unavailable at ' + AWK_URL + ' — ' +
          redact(awkLoadError) +
          '; tools will answer NOT_IMPLEMENTED'
      )
      return null
    }
    // `proxy.mode: 'clash'` starts our own core first, so every transport below
    // can dial it. `flclash` needs nothing started: the operator already runs it.
    if (resolved.proxy?.enabled === true && resolved.proxy.mode === 'clash') {
      try {
        const handle = await startClashCore({
          binaryPath: resolved.proxy.clashBinaryPath,
          configPath: resolved.proxy.clashConfigPath,
          port: Number(resolved.proxy.clashPort) || 7891,
          log,
        })
        if (handle) {
          if (disposed) {
            try {
              await handle.dispose()
            } catch {
              /* already shutting down */
            }
          } else {
            clashDisposer = handle.dispose
            clashStarted = true
            log.info('awk-webkit: clash core started on 127.0.0.1:' + handle.port)
          }
        } else {
          log.warn('awk-webkit: clash core unavailable; falling back to direct egress')
        }
      } catch (error) {
        log.warn('awk-webkit: clash core failed to start: ' + redact(error))
      }
    } else if (resolved.proxy?.enabled === true && resolved.proxy.mode === 'flclash') {
      const endpoint = resolveProxyEndpoint(resolved)
      log.info('awk-webkit: routing through the operator proxy at ' + (endpoint?.server ?? '?'))
    }
    // The key-less engines need a browser. Install the extract package's
    // renderer as their transport before configuring, so a `free-*` backend row
    // can actually run. A missing renderer leaves them unavailable, not broken.
    const effectiveResolved = withDetectedChrome(runtimeProxyConfig(resolved), log)
    try {
      await installFreeTransport(effectiveResolved, log)
    } catch (error) {
      log.warn('awk-webkit: free-search transport unavailable: ' + redact(error))
    }
    try {
      const configured = await awk.configure(mapConfig(effectiveResolved)
      )
      if (configured?.ok === false) {
        log.warn('awk-webkit: configure() rejected the mapped config: ' + redact(configured.error))
      }
    } catch (error) {
      log.warn('awk-webkit: configure() threw: ' + redact(error))
    }
    return awk
  })()
  const bootedWith = JSON.stringify(resolved)
  booting.then((awk) => {
    if (disposed) {
      log.info('awk-webkit: facade boot finished after unload; nothing was registered')
      return
    }
    state.awk = awk
    state.ready = true
    if (awk) {
      registerWebProviders(ctx, { awk, config: resolved, log })
      // A save that arrived while the facade was still loading is replayed here:
      // the boot path configured the config it started with.
      let latest
      try {
        latest = readShared()
      } catch {
        latest = undefined
      }
      if (latest !== undefined && JSON.stringify(plainConfig(latest)) !== bootedWith) {
        void applyLiveConfig(latest)
      }
    }
    log.info('awk-webkit: facade ' + (awk ? 'ready' : 'unavailable'))
  }).catch((error) => log.warn('awk-webkit: facade boot failed: ' + redact(error)))

  // The config row re-registers a *stable* service object on every save, so one
  // subscription survives its reloads (see `./settings-runtime.js`).
  if (shared !== undefined && shared !== null && typeof shared.subscribe === 'function') {
    try {
      const off = shared.subscribe((next) => {
        void applyLiveConfig(next)
      })
      if (typeof off === 'function') ctx.effect?.(() => off)
    } catch (error) {
      log.warn('awk-webkit: could not subscribe to config changes: ' + redact(error))
    }
  }

  // Resolve `defineTool` *before* the registration loop. The loop is synchronous,
  // so an async lookup would still be pending when it runs and every tool would
  // be registered with the raw author DSL — which passes `register()` but yields
  // `parameters.type === undefined` and, for `web_script`, an author-only
  // `output.type: 'json'` the kernel rejects. `createRequire` is synchronous, so
  // the wrapper is available in time.
  const resolvedDefineTool = loadDefineToolSync(ctx)
  if (typeof resolvedDefineTool !== 'function') {
    log.warn('awk-webkit: @deepseek-ai/dsh-tools unavailable; using raw tool definitions')
  }
  const wrap = (definition) =>
    typeof resolvedDefineTool === 'function' ? resolvedDefineTool(definition) : definition

  // Tools bind to `state.awk` lazily: they answer NOT_IMPLEMENTED until the
  // facade boots, then use it. Registration itself must not await.
  // `config` is a getter, not a snapshot: Settings saves update `resolved`, and
  // runtime guards (script.enabled, the workflow model, timeout defaults and the
  // maxHtmlBytes ceiling) read the current value instead of the boot-time one.
  const agentTools = []
  for (const spec of buildToolSpecs({ getAwk: () => state.awk, config: () => resolved, log: log.warn })) {
    try {
      const outcome = registerWithFallback(ctx, wrap, spec)
      registered.push(outcome.name)
      // `ctx.effect(fn)` CALLS `fn` and collects its return value as the cleanup.
      // Passing the disposer itself made cordis run it immediately — the tool was
      // registered and unregistered in the same breath, so nothing ever reached
      // the model. The thunk has to return the disposer instead of being one.
      if (outcome.disposer) ctx.effect?.(() => outcome.disposer)
      // Agent-scope shadow: DSH 0.3 inherits host tools into every Agent, but a
      // preset's built-in `web_search` / `web_fetch` sits nearer and would hide
      // the host registration. Register the same compiled definitions under a
      // nearer Agent scope as well; that replaces the built-ins by scope
      // precedence without overriding any shipped preset declaration.
      if (typeof resolvedDefineTool === 'function') {
        agentTools.push({
          name: outcome.name,
          definition: wrap({ ...spec.definition, name: outcome.name }),
        })
      }
    } catch (error) {
      log.warn('awk-webkit: could not register tool "' + spec.name + '": ' + redact(error))
    }
  }
  installAgentToolShadows(ctx, agentTools, log)

  log.info(
    'awk-webkit loaded: tools=[' + registered.join(', ') + ']' +
      ' search-backends=' + countEnabled(resolved)
  )

  // Return nothing. cordis's effect validator accepts only a disposer function,
  // null/undefined, a thenable or an iterator; a plain object falls through to the
  // final branch and throws `TypeError("Invalid effect")`, which fails the fiber
  // and rolls back every tool registered above. The diagnostics are already in the
  // `log.info` on the previous statement.
  return undefined
}


/**
 * Ask `@awk/security` for a sandboxed launch plan.
 *
 * The plan supplies the hardening arguments (`--no-sandbox` is never included
 * unless the user explicitly disabled the Chromium sandbox) and its own init
 * scripts (WebRTC/mDNS/beacon guards). A failure only costs hardening, never the
 * render.
 *
 * @param log - plugin logger for the degraded path.
 * @returns {Promise<{ launchArgs: string[], initScripts: string[] } | undefined>}
 */
async function buildSandboxPlan(log) {
  const secUrl = new URL('../../packages/awk-security/dist/index.js', import.meta.url).href
  let sec
  try {
    sec = await import(secUrl)
  } catch (error) {
    log.warn('awk-webkit: @awk/security unavailable, rendering unsandboxed: ' + redact(error))
    return undefined
  }
  try {
    // `denyNetworkByDefault` is right for a locked-down agent sandbox, but the
    // renderer must reach arbitrary public URLs; SSRF is enforced per-request by
    // the security gate. Keep the process/JS hardening, drop the blanket network
    // block.
    const planned = sec.planSandbox({ denyNetworkByDefault: false })
    if (!planned || planned.ok === false) return undefined
    const plan = planned.value
    const initScripts = sec.buildSandboxInitScripts ? sec.buildSandboxInitScripts({}) : []
    return {
      launchArgs: Array.isArray(plan.launchArgs) ? plan.launchArgs : [],
      initScripts: Array.isArray(initScripts) ? initScripts : [],
    }
  } catch (error) {
    log.warn('awk-webkit: sandbox plan skipped: ' + redact(error))
    return undefined
  }
}


/**
 * Give `@awk/search`'s key-less backends a browser transport.
 *
 * The two packages stay decoupled: search never imports Playwright, and this
 * function is the only place that knows both. The renderer is created once per
 * plugin load and reused by every free engine.
 *
 * @param config - resolved plugin config (for the Chrome path).
 * @param log - plugin logger.
 * @returns {Promise<void>}
 */
async function installFreeTransport(config, log) {
  const searchUrl = new URL('../../packages/awk-search/dist/index.js', import.meta.url).href
  const extractUrl = new URL('../../packages/awk-extract/dist/index.js', import.meta.url).href
  const coreUrl = new URL('../../packages/awk-core/dist/index.js', import.meta.url).href
  let searchMod
  let extractMod
  let coreMod
  try {
    searchMod = await import(searchUrl)
    extractMod = await import(extractUrl)
    coreMod = await import(coreUrl)
  } catch (error) {
    log.warn('awk-webkit: free backends disabled (packages unavailable): ' + redact(error))
    return
  }
  // One endpoint for every transport: the browser binds it at launch and the
  // JSON engines dial it per request.
  const resolvedProxy = resolveProxyEndpoint(config)
  if (typeof searchMod.setFreeSearchTransport !== 'function') {
    log.warn('awk-webkit: @awk/search has no setFreeSearchTransport(); free backends disabled')
    return
  }
  const chromePath = config.script?.chromePath
  const sandboxPlan = await buildSandboxPlan(log)
  const renderer = extractMod.createPlaywrightFetcher({
    ...(chromePath ? { launchOptions: { executablePath: chromePath } } : {}),
    ...(sandboxPlan ? { sandboxPlan } : {}),
    ...(resolvedProxy ? { proxy: resolvedProxy } : {}),
  })
  searchMod.setFreeSearchTransport(async (url, signal, init) => {
    const result = await renderer.fetch(url, { ...(signal ? { signal } : {}), ...(init ?? {}) })
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
    return result.value.html
  })
  // The JSON platform engines speak plain HTTP, so they need the proxy separately
  // from the browser transport. When no proxy is configured this installs a plain
  // fetch — the behaviour the engines had before.
  if (typeof searchMod.setSearchJsonTransport === 'function') {
    searchMod.setSearchJsonTransport(
      typeof resolvedProxy === 'object' && resolvedProxy !== null
        ? (() => {
            // Build the proxy fetch once per plugin load; the old code rebuilt
            // its endpoint state for every platform request.
            const proxyFetch = coreMod.createProxyFetch(resolvedProxy)
            return async (url, signal, headers) => {
              const response = await proxyFetch(url, {
                ...(signal ? { signal } : {}),
                ...(headers ? { headers } : {}),
              })
              if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
              return await response.text()
            }
          })()
        : undefined,
    )
  }
  // Baidu result links are `/link?url=` wrappers. A HEAD that follows redirects
  // yields the publisher URL without downloading the page, so the model never
  // receives a link only a browser can follow.
  if (typeof searchMod.setFreeSearchUrlResolver === 'function') {
    const proxyFetch = typeof resolvedProxy === 'object' && resolvedProxy !== null
      ? coreMod.createProxyFetch(resolvedProxy)
      : undefined
    searchMod.setFreeSearchUrlResolver(async (url, signal) => {
      const response = await (proxyFetch ?? fetch)(url, {
        method: 'HEAD',
        redirect: 'follow',
        ...(signal ? { signal } : {}),
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36',
        },
      })
      const final = typeof response.url === 'string' ? response.url : ''
      return final !== '' ? final : url
    })
  }
  // Startpage and the news RSS feeds answer plain HTTP: Startpage puts a
  // proof-of-work challenge in front of a real browser, and RSS is static XML.
  // With no proxy configured the engines use the host's own fetch.
  if (typeof searchMod.setSearchHttpTransport === 'function') {
    const proxyFetch = typeof resolvedProxy === 'object' && resolvedProxy !== null
      ? coreMod.createProxyFetch(resolvedProxy)
      : undefined
    searchMod.setSearchHttpTransport(
      proxyFetch
        ? async (url, init = {}) => {
            const response = await proxyFetch(url, {
              method: init.method ?? 'GET',
              ...(init.headers ? { headers: init.headers } : {}),
              ...(init.body !== undefined ? { body: init.body } : {}),
              ...(init.signal ? { signal: init.signal } : {}),
            })
            if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
            return await response.text()
          }
        : undefined,
    )
  }
  log.info('awk-webkit: free search backends ready (browser transport installed)')
}

/**
 * Resolve `defineTool` from `@deepseek-ai/dsh-tools`, synchronously.
 *
 * ## Why synchronous
 *
 * Tool registration happens in a synchronous loop during `apply()`. The previous
 * version kicked off an async lookup and let the loop run first, so every tool
 * was registered with `defineToolRef.fn === null` — i.e. with the **raw author
 * DSL** rather than a compiled definition. That is invisible at registration
 * time (a plain object passes) but produces `parameters.type === undefined`
 * instead of a JSON Schema object, and `web_script`'s `output.type: 'json'`
 * is an author-only node the kernel rejects outright.
 *
 * `createRequire` is synchronous, so the lookup can finish before the loop runs.
 * The only async path kept is a last-resort dynamic import, which the caller
 * awaits before registering when the sync paths miss.
 *
 * ## Why this only touches `ctx.tools` (in this function)
 *
 * cordis guards every service reference: reading a property not listed in the
 * plugin's `inject` array throws `cannot get property "X" without inject`, which
 * aborts the whole boot. This plugin injects `['tools', 'configEditor']`, so
 * `ctx.loader`/`ctx.base`/`ctx.registry`/`ctx.root` are all off limits.
 *
 * @param {object} [ctx] - the cordis context. Only `ctx.tools` is read.
 * @returns {Function | null} the wrapper, or null when unavailable.
 */
function loadDefineToolSync(ctx) {
  const accept = (mod) => (typeof mod?.defineTool === 'function' ? mod.defineTool : null)

  // 1. The host may expose it on the tools service already injected.
  try {
    const found = accept(ctx?.tools)
    if (typeof found === 'function') return found
  } catch {
    /* guarded property; ignore */
  }

  // 2. The running DSH installation. `DSH_INSTALL_DIR` is anchored at the
  //    installed CLI package; resolving from its manifest reaches the sibling
  //    @deepseek-ai packages (including through Electron's app.asar VFS).
  //    Requiring ESM works on the Node runtime bundled with DSH 0.3.
  const installed = accept(loadDshPackageSync('@deepseek-ai/dsh-tools'))
  if (typeof installed === 'function') return installed

  // 3. Legacy/workspace fallback. Do NOT pick up the test-only 0.2.1 shim when
  //    running in the Desktop Electron host: the old list included
  //    `../test/node_modules` unconditionally, so a source-linked bundle in the
  //    real Host compiled tools against a stale test copy of dsh-tools. The
  //    shim is allowed only inside Node's test runner.
  const here = fileURLToPath(new URL('.', import.meta.url))
  const candidates = [
    here + 'node_modules/@deepseek-ai/dsh-tools',
    here + '../node_modules/@deepseek-ai/dsh-tools',
    here + '../../node_modules/@deepseek-ai/dsh-tools',
  ]
  const inNodeTestRunner =
    process.versions.electron === undefined &&
    (process.env.NODE_TEST_CONTEXT !== undefined || process.argv.some((arg) => arg === '--test'))
  if (inNodeTestRunner) candidates.push(here + '../test/node_modules/@deepseek-ai/dsh-tools')
  for (const candidate of candidates) {
    try {
      const requireFrom = createRequire(candidate + '/package.json')
      const found = accept(requireFrom(candidate))
      if (typeof found === 'function') return found
    } catch {
      /* try the next candidate */
    }
  }

  return null
}

/**
 * Candidate installation roots that can resolve the running DSH packages.
 *
 * `DSH_INSTALL_DIR` is set by the launcher (and by Electron Desktop). The
 * resourcesPath entry is a second anchor for a packaged Host where that env
 * var might not have been inherited. Plain Node cannot read inside app.asar,
 * so both attempts simply miss in the unit-test runner and fall through to its
 * local shim.
 *
 * @returns {string[]} absolute-ish candidate directories, most authoritative first.
 */
function dshInstallAnchors() {
  const anchors = []
  const envDir = process.env.DSH_INSTALL_DIR
  if (typeof envDir === 'string' && envDir.trim() !== '') anchors.push(envDir)
  if (typeof process.resourcesPath === 'string' && process.resourcesPath !== '') {
    anchors.push(join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  return anchors
}

/**
 * Synchronously load a module shipped with the running DSH installation.
 *
 * Uses the real runtime anchor instead of bare `import('@deepseek-ai/...')`
 * from the linked profile package, whose Node resolution path does not contain
 * Harness packages. Node 22+ / Electron 0.3 can `require()` the ESM build; if a
 * future build refuses that, the caller's fallback keeps the plugin alive.
 *
 * @param {string} specifier - bare package specifier, e.g. `@deepseek-ai/dsh-tools`.
 * @returns {any | undefined} the loaded module namespace, or undefined.
 */
function loadDshPackageSync(specifier) {
  for (const dir of dshInstallAnchors()) {
    try {
      const requireFromDsh = createRequire(pathToFileURL(join(dir, 'package.json')))
      return requireFromDsh(requireFromDsh.resolve(specifier))
    } catch {
      /* try the next anchor */
    }
  }
  return undefined
}

let createScopeSync
/**
 * Resolve `createScope` from the running DSH's `@deepseek-ai/dsh-scope`.
 * Cached as `null` after a miss so a missing package does not retry per Agent.
 *
 * @returns {Function | null} the helper, or null when unavailable.
 */
function loadCreateScopeSync() {
  if (createScopeSync !== undefined) return createScopeSync
  try {
    const scope = loadDshPackageSync('@deepseek-ai/dsh-scope')
    createScopeSync = typeof scope?.createScope === 'function' ? scope.createScope : null
  } catch {
    createScopeSync = null
  }
  return createScopeSync
}

/**
 * Bind Agent-scope tool shadows for every live and future Agent.
 *
 * The host-scope registrations still exist (useful for non-Agent callers and
 * older hosts). For an Agent, DSH resolves tools from the nearest scope: a
 * preset registers the builtin `web_search` / `web_fetch` there, so the host
 * copy is hidden. Registering the same compiled AWK definition through a child
 * scope owned by `agent.ctx` puts it at the Agent's own layer; it then wins over
 * the preset registration while leaving the preset declarations untouched.
 *
 * This mirrors `@deepseek-ai/dsh-cua`'s per-Agent tool registration: one scope
 * per Agent, disposed with the Agent or with this plugin. Failure is isolated
 * per Agent and never prevents the other Agent scopes (or the host tools) from
 * loading.
 *
 * @param {object} ctx - host plugin context.
 * @param {Array<{name: string, definition: object}>} tools - compiled definitions.
 * @param {{ warn: Function }} log - plugin logger.
 * @param {{ createScope?: Function }} [deps] - test seam for the scope helper.
 * @returns {{ count: number }} number of Agent scopes bound synchronously.
 */
export function installAgentToolShadows(ctx, tools, log, deps = {}) {
  if (!Array.isArray(tools) || tools.length === 0) return { count: 0 }
  const createScope = typeof deps.createScope === 'function' ? deps.createScope : loadCreateScopeSync()
  if (typeof createScope !== 'function') {
    log?.warn?.('awk-webkit: @deepseek-ai/dsh-scope is unavailable; builtin web tool names cannot be shadowed per Agent')
    return { count: 0 }
  }

  /** @type {Map<object, { dispose?: Function }>} */
  const bindings = new Map()
  let closing = false

  const bind = (agent) => {
    if (closing || agent === null || typeof agent !== 'object' || bindings.has(agent)) return
    if (agent.ctx === undefined || agent.ctx === null) return
    let scope
    try {
      scope = createScope(agent.ctx, agent)
      for (const tool of tools) {
        try {
          scope.ctx.tools.register(tool.definition)
        } catch (error) {
          log?.warn?.('awk-webkit: could not shadow tool "' + tool.name + '" for an Agent: ' + redact(error))
        }
      }
      bindings.set(agent, scope)
      try {
        scope.ctx.effect?.(() => () => {
          if (bindings.get(agent) === scope) bindings.delete(agent)
        })
      } catch {
        /* disposal still runs through agent/disposed and plugin unload */
      }
    } catch (error) {
      try {
        if (scope?.dispose) void scope.dispose()
      } catch {
        /* best effort */
      }
      log?.warn?.('awk-webkit: Agent tool scope unavailable: ' + redact(error))
    }
  }

  const unbind = (agent) => {
    const scope = bindings.get(agent)
    if (scope === undefined) return
    bindings.delete(agent)
    try {
      if (scope.dispose) void scope.dispose()
    } catch {
      /* best effort */
    }
  }

  try {
    if (typeof ctx?.on === 'function') {
      ctx.on('agent/created', ({ agent }) => { bind(agent) })
      ctx.on('agent/disposed', ({ agent }) => { unbind(agent) })
    }
  } catch (error) {
    log?.warn?.('awk-webkit: could not subscribe to Agent lifecycle: ' + redact(error))
  }
  try {
    ctx?.effect?.(() => async () => {
      closing = true
      for (const agent of [...bindings.keys()]) unbind(agent)
    })
  } catch (error) {
    log?.warn?.('awk-webkit: could not bind Agent shadow cleanup: ' + redact(error))
  }

  // Agents that already exist (including the Agent hosting this plugin) need
  // the near-scope definitions immediately; do not wait for the next create.
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
    const live = typeof agents?.list === 'function' ? agents.list() : []
    if (Array.isArray(live)) for (const agent of live) bind(agent)
  } catch (error) {
    log?.warn?.('awk-webkit: could not enumerate live Agents for tool shadowing: ' + redact(error))
  }
  return { count: bindings.size }
}

/**
 * Register one tool definition, falling back to `fallbackName` on a name clash.
 *
 * @param {object} ctx - the cordis context.
 * @param {Function} defineTool - the kernel DSL wrapper.
 * @param {{ name: string, fallbackName: string, definition: object }} spec - tool spec.
 * @returns {{ name: string, renamed: boolean, disposer?: Function }} registration outcome.
 */
export { loadDefineToolSync }

/**
 * Register one tool definition, taking over an existing name when possible.
 *
 * ## Why replacing beats renaming
 *
 * The builtin `web_search` / `web_fetch` are registered by `@deepseek-ai/dsh-tool-web`
 * inside each agent preset. AWK wants those exact names: two tools doing the same
 * job under different names makes the model pick arbitrarily, and a `_alt` suffix
 * is worse still because the name then advertises that it is the second choice.
 *
 * A plain `register()` throws on a duplicate, so the old behaviour was to retry
 * under `fallbackName`. That is the wrong fallback when the goal is replacement:
 * it silently keeps the builtin tool live and pushes AWK into a corner. So the
 * order here is:
 *
 *   1. register under the real name;
 *   2. on a clash, ask the runtime to drop the incumbent (`unregister`/`remove`)
 *      and register again — this is the takeover;
 *   3. only if the incumbent cannot be removed, fall back to `fallbackName`.
 *
 * Step 2 is best-effort: the registry may not expose removal, in which case the
 * rename keeps the tool usable rather than losing it.
 *
 * @param {object} ctx - the cordis context (only `ctx.tools` is read).
 * @param {Function} defineTool - the kernel DSL wrapper.
 * @param {{ name: string, fallbackName: string, definition: object }} spec - tool spec.
 * @returns {{ name: string, renamed: boolean, disposer?: Function }} registration outcome.
 */
export function registerWithFallback(ctx, defineTool, spec) {
  const attempt = (name) => {
    const disposer = ctx.tools.register(defineTool({ ...spec.definition, name }))
    return typeof disposer === 'function' ? disposer : undefined
  }

  try {
    const disposer = attempt(spec.name)
    return { name: spec.name, renamed: false, ...(disposer ? { disposer } : {}) }
  } catch (error) {
    if (!/is already registered/i.test(String(error?.message ?? error))) throw error

    // Takeover: remove whatever holds the name, then register again.
    for (const method of ['unregister', 'remove', 'delete']) {
      const drop = ctx.tools?.[method]
      if (typeof drop !== 'function') continue
      try {
        drop.call(ctx.tools, spec.name)
        const disposer = attempt(spec.name)
        return { name: spec.name, renamed: false, replaced: true, ...(disposer ? { disposer } : {}) }
      } catch {
        /* the incumbent could not be dropped; try the next method */
      }
    }

    // Could not take the name over: keep the tool usable under its fallback.
    const disposer = attempt(spec.fallbackName)
    return { name: spec.fallbackName, renamed: true, ...(disposer ? { disposer } : {}) }
  }
}

/**
 * Register the `awk` search and fetch providers into `ctx.web`.
 *
 * Prefers `ctx.inject(['web'], …)`: that child plugin is (re)applied whenever
 * the `web` service appears, so a boot order where `web` is composed after this
 * bundle still ends with the providers registered. Hosts without the inject
 * seam fall back to one-shot registration.
 *
 * @param {object} ctx - the cordis context.
 * @param {object} options
 * @param {object | null} options.awk - the facade namespace.
 * @param {object} options.config - resolved plugin config.
 * @param {{ warn: Function, info: Function }} options.log - plugin logger.
 * @returns {{ ids: string[], disposer?: Function }} what was registered.
 */
export function registerWebProviders(ctx, { awk, config, log }) {
  const ids = []
  let disposer
  const register = (scope) => {
    const web = safeWeb(scope, ctx)
    if (!web?.registerSearchProvider) {
      log?.warn?.('awk-webkit: this host exposes no ctx.web service; only the standalone tools are live')
      return
    }
    if (config.search.enabled !== false && awk?.WebSearch) {
      try {
        const d = web.registerSearchProvider(createSearchProvider({ awk, config }))
        if (typeof d === 'function') disposer = disposer ? combine(disposer, d) : d
        ids.push(SEARCH_PROVIDER_ID)
      } catch (error) {
        log?.warn?.('awk-webkit: search provider registration failed: ' + redact(error))
      }
    }
    if (config.fetch.enabled !== false && awk?.WebFetch) {
      try {
        const d = web.registerFetchProvider(createFetchProvider({ awk, config }))
        if (typeof d === 'function') disposer = disposer ? combine(disposer, d) : d
        ids.push(FETCH_PROVIDER_ID)
      } catch (error) {
        log?.warn?.('awk-webkit: fetch provider registration failed: ' + redact(error))
      }
    }
  }

  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['web'], (scope) => register(scope))
      return { ids, disposer }
    } catch (error) {
      log?.warn?.('awk-webkit: ctx.inject(["web"]) failed; registering directly: ' + redact(error))
    }
  }
  register(ctx)
  return { ids, disposer }
}

/**
 * Adapt `awk.WebSearch` to the `ctx.web` search-provider seam.
 *
 * The seam truncates `sources` to `request.maxResults` itself and reports the
 * fact via `truncated`, so we pass AWK's list through and report our own cap.
 *
 * @param {object} deps
 * @param {object} deps.awk - facade namespace.
 * @param {object} deps.config - resolved plugin config.
 * @returns {{ id: string, available: () => boolean, search: Function }} provider.
 */
export function createSearchProvider({ awk, config }) {
  const configuredMax = config?.search?.defaultMaxResults
  const defaultMaxResults = Number.isInteger(configuredMax) && configuredMax > 0 ? configuredMax : 10
  return {
    id: SEARCH_PROVIDER_ID,
    available: () => Boolean(awk?.WebSearch),
    async search(request, signal) {
      // A zero/negative bound from a direct seam caller used to flow into
      // `slice(0, -1)` (everything but the last result, `truncated: false`).
      const maxResults = Number.isInteger(request?.maxResults) && request.maxResults > 0
        ? request.maxResults
        : defaultMaxResults
      const result = await awk.WebSearch(String(request?.query ?? ''), { maxResults, signal })
      if (result?.ok !== true) {
        // Provider failures surface as a thrown Error: the seam converts them to
        // a structured web error, and an empty result list would silently look
        // like "no results" instead of "the backend failed".
        throw new Error(`AWK search failed [${result?.error?.code ?? 'UNKNOWN'}]: ${result?.error?.message ?? ''}`)
      }
      const rows = Array.isArray(result?.value?.results) ? result.value.results : []
      const all = rows.map((r) => ({
        url: r.url,
        ...(r.title ? { title: r.title } : {}),
        ...(r.snippet ? { snippet: r.snippet } : {}),
        ...((r.publishedDate ?? r.publishedAt) ? { publishedAt: r.publishedDate ?? r.publishedAt } : {}),
      }))
      return {
        sources: all.slice(0, maxResults),
        truncated: all.length > maxResults,
      }
    },
  }
}

/**
 * Adapt `awk.WebFetch` to the `ctx.web` fetch-provider seam.
 *
 * The seam's `body` is a closed union of `html` and `text`: AWK's extractor
 * returns markdown, which is the nearest arm to `text` for a consumer that
 * renders or feeds the content onward. `statusCode` comes from the raw fetch,
 * which is the only source of it — `WebFetch`'s extract path discards the
 * status once extraction succeeds.
 *
 * @param {object} deps
 * @param {object} deps.awk - facade namespace.
 * @param {object} deps.config - resolved plugin config.
 * @returns {{ id: string, available: () => boolean, fetch: Function }} provider.
 */
export function createFetchProvider({ awk, config }) {
  const configuredTimeout = config?.fetch?.timeoutMs
  const timeoutMs = Number.isFinite(configuredTimeout) ? configuredTimeout : 30_000
  return {
    id: FETCH_PROVIDER_ID,
    available: () => Boolean(awk?.WebFetch),
    async fetch(request, signal) {
      const url = String(request?.url ?? '')
      const result = await awk.WebFetch(url, { timeoutMs, signal })
      if (result?.ok !== true) {
        // dsh-web's contract treats a successful network fetch of a non-2xx
        // response as a result carrying `statusCode`, not as an error. AWK's
        // extractor surfaces those as `{ error: { details: { status } } }`, so
        // translate that shape back into the seam's result. Failures without an
        // HTTP status (SSRF_BLOCKED, TIMEOUT, …) remain thrown errors.
        const status = result?.error?.details?.status
        if (typeof status === 'number' && status >= 100 && status < 600) {
          return {
            url: String(result?.error?.details?.url ?? url),
            statusCode: status,
            body: { kind: 'text', content: '' },
            truncated: false,
          }
        }
        throw new Error(`AWK fetch failed [${result?.error?.code ?? 'UNKNOWN'}]: ${result?.error?.message ?? ''}`)
      }
      const v = result.value
      if (v === null || typeof v !== 'object') {
        throw new Error('AWK fetch failed [INTERNAL_ERROR]: AWK fetch returned ok without a response body')
      }
      const content = v.markdown ?? v.content ?? v.text ?? ''
      const body = { kind: 'text', content: typeof content === 'string' ? content : '' }
      // Extraction currently only succeeds on 2xx and does not carry the status
      // itself; read it if a facade ever exposes it and otherwise use 200, which
      // is the only successful status the extractor returns in practice.
      const status = [v.statusCode, v.status, v.diagnostics?.status]
        .find((n) => typeof n === 'number' && Number.isFinite(n))
      return {
        url: v.url ?? url,
        statusCode: status ?? 200,
        body,
        truncated: v.diagnostics?.truncated === true,
      }
    },
  }
}

/**
 * Resolve the `web` service from an inject scope, falling back to the root ctx.
 *
 * @param {object} scope - the inject scope (may be the root ctx).
 * @param {object} ctx - the root cordis context.
 * @returns {object | undefined} the web service, when exposed.
 */
function safeWeb(scope, ctx) {
  try {
    const direct = Reflect.get(Object(scope ?? {}), 'web')
    if (direct) return direct
    if (typeof scope?.get === 'function') {
      const got = scope.get('web')
      if (got) return got
    }
  } catch {
    /* fall through to the root context */
  }
  try {
    if (typeof ctx?.get === 'function') return ctx.get('web')
  } catch {
    /* no web service */
  }
  return undefined
}

/** Combine two disposers into one. */
function combine(a, b) {
  return () => {
    a()
    b()
  }
}

/** Count enabled search backends, for the load summary. */
function countEnabled(config) {
  const list = Array.isArray(config.search?.backends) ? config.search.backends : []
  return list.filter((b) => b && b.enabled !== false).length
}

export { resolveConfig, mapConfig, plainConfig } from './config.js'
export { redact, makeLogger } from './log.js'
export { buildToolSpecs } from './tools.js'

// The loader unwraps `default` before reading Config; a named export alone
// leaves the entry without a schema-derived configuration form.
export default { name, inject, Config, apply }
