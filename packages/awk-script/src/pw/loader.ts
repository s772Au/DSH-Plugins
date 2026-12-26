/**
 * Lazy, failure-tolerant loader for the optional `playwright` peer dependency.
 *
 * Nothing in this package may import Playwright eagerly: the browser binaries
 * are a ~400 MB optional install and unit tests must pass without them
 * (CONTRACT.md §7 requirement 5/6). Every consumer goes through `loadPlaywright`.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PwModule } from './types.js';
import { isPwModule } from './types.js';

export interface PlaywrightLoadFailure {
  ok: false;
  reason: 'not-installed' | 'invalid-module';
  message: string;
  cause?: unknown;
}

export type PlaywrightLoadResult = { ok: true; pw: PwModule } | PlaywrightLoadFailure;

let cached: PlaywrightLoadResult | undefined;

/**
 * Resolve the `playwright` module once per process.
 * Accepts an explicit loader for tests / dependency injection.
 */
export async function loadPlaywright(
  importer: () => Promise<unknown> = defaultImporter,
): Promise<PlaywrightLoadResult> {
  const result = await tryLoad(importer);
  if (importer === defaultImporter) cached = result;
  return result;
}

/** Synchronous peek at the last load result (undefined if never attempted). */
export function lastPlaywrightLoad(): PlaywrightLoadResult | undefined {
  return cached;
}

/** Test seam: forget the memoized result. */
export function resetPlaywrightCache(): void {
  cached = undefined;
}

async function tryLoad(importer: () => Promise<unknown>): Promise<PlaywrightLoadResult> {
  try {
    const mod = await importer();
    const unwrapped = unwrapModule(mod);
    if (!isPwModule(unwrapped)) {
      return {
        ok: false,
        reason: 'invalid-module',
        message: 'playwright module loaded but does not expose chromium.launch',
      };
    }
    return { ok: true, pw: unwrapped };
  } catch (cause) {
    const detail = cause instanceof Error && cause.message !== '' ? ` (${cause.message})` : '';
    return {
      ok: false,
      reason: 'not-installed',
      message:
        'playwright is not installed (optional peer dependency). ' +
        'Install it with `npm i playwright && npx playwright install chromium` ' +
        `to enable real browser sessions.${detail}`,
      cause,
    };
  }
}

/** Handle both ESM namespace and CJS default-export interop. */
function unwrapModule(mod: unknown): unknown {
  if (isPwModule(mod)) return mod;
  const maybeDefault = (mod as { default?: unknown } | null)?.default;
  if (isPwModule(maybeDefault)) return maybeDefault;
  return mod;
}

async function defaultImporter(): Promise<unknown> {
  // `AWK_PLAYWRIGHT_PATH` lets a deployment pin the client to the protocol
  // version the remote side speaks. That is not cosmetic: Playwright refuses a
  // websocket whose server reports a different major protocol — Camoufox 158
  // serves Playwright v1.62, while the default resolution may install v1.64
  // (the mismatch surfaces as HTTP 428 before a browser object exists).
  const override = process.env.AWK_PLAYWRIGHT_PATH?.trim();
  if (override !== undefined && override !== '') {
    const url = overrideModuleUrl(override);
    if (url === undefined) {
      throw new Error(`AWK_PLAYWRIGHT_PATH=${override} does not exist`);
    }
    // An explicit override must not silently fall back to another installed
    // copy: the whole point is to pin the protocol version the remote speaks.
    return await import(/* @vite-ignore */ url);
  }
  // The specifiers are built at runtime so bundlers/TS never try to resolve them.
  // `playwright-core` can drive an already-installed Chrome without the bundled
  // browser download, so accept either package.
  let firstError: unknown;
  for (const specifier of ['playwright', 'playwright-core']) {
    try {
      return await import(/* @vite-ignore */ specifier);
    } catch (error) {
      firstError ??= error;
    }
  }
  throw firstError ?? new Error('neither playwright nor playwright-core is installed');
}

/**
 * Turn `AWK_PLAYWRIGHT_PATH` into a module URL.
 *
 * Accepts either the module directory (the folder containing
 * `package.json` + `index.js`) or the entry file itself; `undefined` when the
 * path does not exist, which the caller reports as a configuration error.
 */
export function overrideModuleUrl(path: string): string | undefined {
  const absolute = resolve(path);
  if (!existsSync(absolute)) return undefined;
  if (!statSync(absolute).isDirectory()) return pathToFileURL(absolute).href;

  // A directory can mean three different things in practice, and all three bit
  // users during the Camoufox version pinning work:
  //
  //  1. a scratch install (`npm i playwright-core@1.62` in an empty dir) — the
  //     useful entry is `node_modules/playwright-core`;
  //  2. the package root itself (`.../node_modules/playwright-core`);
  //  3. a directory of sources with an `index.js` (the original behaviour).
  //
  // `require.resolve('.')` from a package.json resolves `main`/`exports` the way
  // Node would, so no portion of the resolution rules is re-implemented here.
  for (const name of ['playwright-core', 'playwright']) {
    for (const candidate of [join(absolute, 'node_modules', name), join(absolute, name)]) {
      const entry = resolvePackageEntry(candidate);
      if (entry !== undefined) return pathToFileURL(entry).href;
    }
  }
  const own = resolvePackageEntry(absolute);
  if (own !== undefined) return pathToFileURL(own).href;
  for (const file of ['index.js', 'index.mjs', 'index.cjs']) {
    const candidate = join(absolute, file);
    if (existsSync(candidate)) return pathToFileURL(candidate).href;
  }
  return undefined;
}

/** Entry file of a package directory, or `undefined` when it is not a package. */
function resolvePackageEntry(packageDir: string): string | undefined {
  const manifest = join(packageDir, 'package.json');
  if (!existsSync(manifest)) return undefined;
  try {
    return createRequire(manifest).resolve('.');
  } catch {
    /* fall through to a manual `main` lookup */
  }
  try {
    const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { main?: unknown; module?: unknown };
    for (const field of [parsed.main, parsed.module, 'index.js']) {
      if (typeof field !== 'string' || field === '') continue;
      const candidate = join(packageDir, field);
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    /* unreadable manifest: not a usable package */
  }
  return undefined;
}
