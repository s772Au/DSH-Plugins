/**
 * The configuration half, mounted by the bundle's **package-root host row**.
 *
 * ## Why the row must be the package root
 *
 * The Client half is composed by `@deepseek-ai/dsh-client-modules`, which scans
 * the Host Loader's entries and, for each row whose specifier is an *exact
 * package root* (`dsh.client` in that package's `package.json`), serves the
 * bundle's `./client` export into the page. Two consequences:
 *
 *  - a subpath row (`@local/awk-webkit/config`) resolves to no package root and
 *    is skipped, so the bundle's client half never reaches the browser — that is
 *    why the Settings surfaces silently did not exist;
 *  - rows inside an agent preset are not Loader entries at all (they are the
 *    preset plugin's config), so they cannot carry the client half either.
 *
 * The root row therefore runs THIS half: configuration only. The tool rows stay
 * inside each preset (`./index.js`, `configOnly` absent), where a tool plugin's
 * registration reaches the agent that mounted it.
 *
 * The published service object is a module-level singleton: the Loader
 * re-applies this row on every save, and a replaced service object would orphan
 * the subscriptions the preset rows made.
 *
 * @module @local/awk-webkit/host/settings-runtime
 */

import { plainConfig } from './config.js'
import { effectiveConfig } from './settings.js'

/** Marker the root row's config carries, so `index.js` can branch before tools. */
export const CONFIG_ONLY_FLAG = 'configOnly'

const state = {
  /** @type {Record<string, unknown> | null} */
  current: null,
  /** @type {Set<(config: Record<string, unknown>) => void>} */
  listeners: new Set(),
}

/** The published service: stable across re-applies. */
export const service = {
  /** @returns {Record<string, unknown> | null} the configuration in effect. */
  get() {
    return state.current
  },
  /**
   * Observe configuration changes.
   *
   * @param {(config: Record<string, unknown>) => void} listener - called on every save.
   * @returns {() => void} unsubscribe.
   */
  subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    state.listeners.add(listener)
    return () => {
      state.listeners.delete(listener)
    }
  },
}

/**
 * Publish the effective configuration as `awkSettings`.
 *
 * The Loader hands over volatile fields as live reference objects; they are
 * unwrapped once here so every consumer sees plain data.
 *
 * @param {object} ctx - the plugin context.
 * @param {unknown} config - the root row's config (marker field included).
 * @param {Record<string, unknown>} [fileConfig] - operator file, already read by
 *   the caller when it has one; read on demand otherwise.
 * @returns {Record<string, unknown>} the published configuration.
 */
export function provideSettings(ctx, config, fileConfig) {
  const effective = effectiveConfig(plainConfig(config), fileConfig)
  state.current = effective
  // Publish first, then notify: a listener that reads `get()` sees the new value.
  try {
    ctx.provide?.('awkSettings', service)
  } catch {
    /* a host without `provide` still shows the form; tools fall back to the file */
  }
  for (const listener of [...state.listeners]) {
    try {
      listener(effective)
    } catch {
      /* one broken subscriber must not stop the others */
    }
  }
  return effective
}

/**
 * Whether this row exists for configuration only.
 *
 * @param {unknown} config - the row's resolved config.
 * @returns {boolean} true for the root config row.
 */
export function isConfigOnly(config) {
  return config !== null && typeof config === 'object' && config[CONFIG_ONLY_FLAG] === true
}
