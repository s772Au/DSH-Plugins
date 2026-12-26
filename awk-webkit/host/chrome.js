/**
 * Locate an installed Chromium-family browser for hosts without Playwright's
 * downloaded browser build.
 *
 * The workspace carries two independent browser consumers: `@awk/extract`
 * (free-search transport and SPA rendering) and `@awk/script` (Web_Script).
 * Only the extractor used to understand `AWK_CHROME_PATH`; a machine with a
 * normal Chrome install therefore still saw "browser not installed" from
 * Web_Script. This helper is pure enough to test and returns a candidate only
 * when it exists on disk; an explicit config path / env override always wins
 * and is returned unchanged so a typo stays visible instead of being hidden.
 *
 * @module @local/awk-webkit/host/chrome
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Candidate browser paths for a platform/environment, in preference order.
 *
 * @param {Record<string, string | undefined>} [env] - environment variables.
 * @param {NodeJS.Platform | string} [platform] - target platform.
 * @returns {string[]} possible executable paths (not checked for existence).
 */
export function systemChromeCandidates(env = process.env, platform = process.platform) {
  const candidates = []
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env.PROGRAMW6432, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]
    for (const root of roots) {
      if (typeof root !== 'string' || root.trim() === '') continue
      candidates.push(
        join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(root, 'Chromium', 'Application', 'chrome.exe'),
        join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(root, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      )
    }
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    )
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/microsoft-edge',
    )
  }
  return candidates
}

/**
 * Resolve the browser executable to launch when the operator left
 * `script.chromePath` empty.
 *
 * Precedence: explicit configured path, `AWK_CHROME_PATH` / `CHROME_PATH` env,
 * then well-known installed browsers. Env values are returned without an
 * existence check, matching `@awk/extract`'s established contract; candidates
 * are checked with `exists`.
 *
 * @param {object} [options]
 * @param {string | undefined} [options.configured] - `script.chromePath` value.
 * @param {Record<string, string | undefined>} [options.env] - environment.
 * @param {string} [options.platform] - platform override for tests.
 * @param {(path: string) => boolean} [options.exists] - existence check for tests.
 * @returns {string | undefined} executable path, or undefined when none is known.
 */
export function detectSystemChrome({
  configured = '',
  env = process.env,
  platform = process.platform,
  exists = existsSync,
} = {}) {
  const explicit = typeof configured === 'string' ? configured.trim() : ''
  if (explicit !== '') return explicit
  const fromEnv = [env?.AWK_CHROME_PATH, env?.CHROME_PATH]
    .find((value) => typeof value === 'string' && value.trim() !== '')
  if (typeof fromEnv === 'string') return fromEnv.trim()
  for (const candidate of systemChromeCandidates(env, platform)) {
    try {
      if (exists(candidate)) return candidate
    } catch {
      /* an unreadable candidate is simply skipped */
    }
  }
  return undefined
}
