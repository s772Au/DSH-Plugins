/**
 * Configuration plumbing shared by the two Host halves.
 *
 * The bundle now mounts two Loader entries:
 *
 *  - `awk-webkit-config` — the package-root row (`./index.js` with `configOnly:
 *    true`), the row the Settings page edits.
 *    It owns the effective configuration and publishes it as the `awkSettings`
 *    service.
 *  - the agent-preset rows — `./index.js`, one per agent preset, which mount the
 *    tools and read the service. The preset rows cannot carry a Settings form
 *    (the Plugin Manager only pages *host* rows), which is exactly why the
 *    configuration lives on the separate row and is handed over through a
 *    service instead of through each row's own config.
 *
 * Precedence, lowest first: `DEFAULTS` ← the operator file ← the Settings row.
 * An empty string in the row means "inherit": the Settings form submits every
 * field, so a secret the UI never received (the Host redacts it) would otherwise
 * arrive as `''` and wipe the key the operator file stores.
 *
 * @module @local/awk-webkit/host/settings
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { DEFAULTS, deepMerge } from './config.js'

/** Whether an array is a list of rows each carrying a string `id`. */
const isIdRows = (value) =>
  Array.isArray(value) && value.length > 0 &&
  value.every((row) => typeof row === 'object' && row !== null && !Array.isArray(row) && typeof row.id === 'string')

/** Marker for "a plain data object, not an array and not a live wrapper". */
const isPlainObject = (value) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Deep-merge configuration layers where an empty string inherits.
 *
 * `deepMerge` (config.js) replaces arrays wholesale and ignores `undefined`/`null`;
 * this wrapper adds the one rule the Settings round-trip needs: a `''` in the
 * overlay does not erase a non-empty string in the base.
 *
 * @param {unknown} base - the lower-precedence layer.
 * @param {unknown} overlay - the higher-precedence layer.
 * @returns {unknown} the merged value.
 */
export function mergeConfig(base, overlay) {
  // A row array is authoritative for *membership*, but a per-row field the form
  // never received (a redacted `apiKey`) arrives as `''` and must not erase the
  // operator file's value. Merge arrays of `{ id }` rows by id, then let the
  // overlay's membership decide which rows exist.
  if (Array.isArray(overlay) && Array.isArray(base) && isIdRows(base) && isIdRows(overlay)) {
    const byId = new Map(base.map((row) => [row.id, row]))
    return overlay.map((row) => (byId.has(row.id) ? mergeConfig(byId.get(row.id), row) : row))
  }
  if (Array.isArray(overlay)) return overlay
  if (typeof overlay === 'string' && overlay === '' && typeof base === 'string' && base !== '') return base
  if (overlay === undefined || overlay === null) return base
  if (typeof overlay !== 'object') return overlay
  if (!isPlainObject(base) || !isPlainObject(overlay)) return overlay
  const out = { ...base }
  for (const [key, value] of Object.entries(overlay)) {
    if (value === undefined || value === null) continue
    out[key] = key in base ? mergeConfig(base[key], value) : value
  }
  return out
}

/**
 * Read the operator's `awk-config.{yaml,yml,json}` file, if one exists.
 *
 * `$DSH_HOME` is exported to spawned shells, not to the Host process itself, so
 * every place the file may live is searched. `AWK_CONFIG` wins when set.
 *
 * @returns {Record<string, unknown>} the parsed file, or `{}` when none is readable.
 */
export function readFileConfig() {
  const explicit = typeof process.env.AWK_CONFIG === 'string' ? process.env.AWK_CONFIG.trim() : ''
  const homes = [process.env.DSH_HOME, process.env.USERPROFILE, process.env.HOME]
    .filter((home) => typeof home === 'string' && home !== '')
  const candidates = [
    ...(explicit !== '' ? [explicit] : []),
    ...homes.map((home) => join(home, 'awk-config.yaml')),
    ...homes.map((home) => join(home, 'awk-config.yml')),
    ...homes.map((home) => join(home, 'awk-config.json')),
    ...homes.map((home) => join(home, '.dsh', 'awk-config.yaml')),
    ...homes.map((home) => join(home, '.dsh', 'awk-config.json')),
    ...homes.map((home) => join(home, '.awk', 'config.yaml')),
  ]
  let text
  let chosen
  for (const candidate of candidates) {
    try {
      text = readFileSync(candidate, 'utf8')
      chosen = candidate
      break
    } catch {
      /* try the next candidate */
    }
  }
  if (text === undefined) return {}
  if (chosen !== undefined && chosen.toLowerCase().endsWith('.json')) {
    try {
      const parsed = JSON.parse(text)
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }
  // The parser lives with the AWK packages; load it synchronously through
  // `createRequire` so a missing package costs the file config, not the plugin.
  for (const target of ['../../packages/awk-core/dist/index.cjs', '../../packages/awk-core/dist/index.js']) {
    try {
      const require = createRequire(import.meta.url)
      const core = require(target)
      const parsed = core.parseYaml(text)
      if (parsed?.ok === true && parsed.value !== null && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
        return parsed.value
      }
      return {}
    } catch {
      /* try the next build */
    }
  }
  return {}
}

/**
 * The configuration a Host half should run with.
 *
 * @param {unknown} rowConfig - the Settings row's config (already resolved by the Loader).
 * @param {Record<string, unknown>} [fileConfig] - the operator file; read on demand.
 * @returns {Record<string, unknown>} a complete configuration tree.
 */
export function effectiveConfig(rowConfig, fileConfig = readFileConfig()) {
  const row = rowConfig !== null && typeof rowConfig === 'object' && !Array.isArray(rowConfig) ? rowConfig : {}
  return mergeConfig(mergeConfig(DEFAULTS, fileConfig), row)
}
