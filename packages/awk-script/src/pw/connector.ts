/**
 * BrowserConnector — the one seam that turns configuration into a connected
 * Playwright `Browser`.
 *
 * Before this module the pool had exactly one way to obtain a browser:
 * `pw.chromium.launch(...)` inside `session-pool.ts`. Remote support adds two
 * more, both of which attach to a browser AWK did **not** start:
 *
 * - `cdp`           — `pw.chromium.connectOverCDP(endpoint, …)` against a
 *   fingerprint browser console. Chromium only; the console owns the profile,
 *   the logins and the browser's lifetime.
 * - `playwright-ws` — `pw[engine].connect(endpoint, …)` against a Playwright
 *   server. Camoufox (Firefox) in WSL2 is reached this way: **Firefox has no
 *   CDP**, so the CDP tier stays unavailable there.
 *
 * Ownership is the point of the module: a remote browser *process* is never
 * terminated by AWK. Closing our client connection is a different thing and is
 * mandatory: `browser.close()` on a browser obtained from `connect()` /
 * `connectOverCDP()` only disconnects this client (verified against Chrome over
 * CDP: the remote browser keeps serving after `browser.close()`). Leaving the
 * socket open keeps the Node event loop alive, which made a finished headless
 * DSH run hang forever instead of exiting. Contexts AWK created are closed on
 * release; the remote's own default context (the console profile) is adopted,
 * not closed, and not touched by fingerprint injection (its identity is real —
 * a JS overlay would only make the claim disagree with what the server sees).
 *
 * Everything here returns `AwkResult`: no function throws across the pool API
 * (CONTRACT.md §1.3).
 */

import { ok } from '@awk/core';
import type { AwkResult, Logger } from '@awk/core';
import { DEFAULT_BROWSER_CONFIG } from '../defaults.js';
import type { BrowserEngine, BrowserMode, BrowserPoolConfig, BrowserRoute } from '../types.js';
import { fail, failFrom } from '../errors.js';
import type { Failure } from '../errors.js';
import type { PwBrowser, PwBrowserContext, PwBrowserType, PwModule } from './types.js';

/** Modes accepted by `script.browser.mode`. */
export const BROWSER_MODES = ['local', 'cdp', 'playwright-ws'] as const;

/** Engines accepted by `script.browser.engine`. */
export const BROWSER_ENGINES = ['chromium', 'firefox'] as const;

/** Extra connect attempts after the first failure (bounded: no retry loop). */
const DEFAULT_CONNECT_RETRIES = 2;

/** Backoff between connect attempts, in ms. */
const DEFAULT_BACKOFF_MS = [250, 750] as const;

/** A browser obtained from the connector. */
export interface BrowserHandle {
  browser: PwBrowser;
  /**
   * The handle's owner must call `browser.close()` when it is done. True only
   * for a local browser launched for one slot (`processIsolation`); a remote
   * browser is never owned by a slot.
   */
  ownsBrowser: boolean;
  /** True when the browser came from `connect`/`connectOverCDP`. */
  remote: boolean;
  mode: BrowserMode;
  engine: BrowserEngine;
}

/** A context a slot can open pages in. */
export interface BrowserSlotContext {
  context: PwBrowserContext;
  /** The pool closes AWK-created contexts; the remote profile context is not ours. */
  ownsContext: boolean;
  /** True when this is the remote browser's own default (profile) context. */
  profileContext: boolean;
}

/** Snapshot for logs / `stats()`. Cheap: no I/O, no promises. */
export interface BrowserConnectorDiagnostics {
  mode: BrowserMode;
  engine: BrowserEngine;
  key: string;
  remote: boolean;
  connected: boolean;
  connects: number;
  launches: number;
  reconnects: number;
  lastError?: string;
}

export interface BrowserConnector {
  readonly mode: BrowserMode;
  readonly engine: BrowserEngine;
  /** Pool key component: `mode|endpoint|profile`. */
  readonly key: string;
  readonly remote: boolean;
  readonly diagnostics: BrowserConnectorDiagnostics;
  /** Cheap health check; never connects. */
  healthy(browser: PwBrowser): boolean;
  /**
   * Obtain a browser. Local mode launches (cached for the shared case, fresh
   * when `isolated`); remote mode connects and caches, reconnecting with bounded
   * retry when the cached connection is gone.
   */
  connect(opts?: { isolated?: boolean }): Promise<AwkResult<BrowserHandle>>;
  /**
   * Open (or adopt) the context for a new slot.
   *
   * `cdp` + `reuseProfileContext` adopts the remote browser's default context so
   * the console's logins/cookies apply. `playwright-ws` always gets a fresh
   * isolated context: Camoufox carries its identity at browser level.
   */
  openContext(
    handle: BrowserHandle,
    options?: Record<string, unknown>,
  ): Promise<AwkResult<BrowserSlotContext>>;
  /** Drop the cached browser (disconnect / stale). Never closes it: it is not ours. */
  invalidate(reason?: unknown): void;
  /**
   * Release every transport this connector owns. A local browser is terminated;
   * a remote browser is only disconnected, never closed on the remote side.
   */
  dispose(): Promise<void>;
}

export interface BrowserConnectorOptions {
  pw: PwModule;
  /** Raw `script.browser`; missing fields fall back to the documented defaults. */
  config?: Partial<BrowserPoolConfig>;
  logger?: Logger;
  /** Local-mode launch options (headless / proxy / args / executablePath). */
  launchOptions?: Record<string, unknown>;
  /**
   * Called once per lost *remote* browser: on a `disconnected` event, and when a
   * stale cached connection is discovered. The pool drops the slots bound to it
   * so the next acquire reconnects instead of handing out dead pages.
   */
  onDisconnected?: (info: {
    mode: BrowserMode;
    key: string;
    browser: PwBrowser;
    reason?: unknown;
  }) => void;
  /** Extra attempts after the first failure (default 2 → three attempts). */
  maxRetries?: number;
  /** Backoff per attempt, default `[250, 750]`. Tests inject zeroes. */
  backoffMs?: readonly number[];
  /** Injectable sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Normalise and validate `script.browser`.
 *
 * Returns structured failures rather than throwing: an unknown mode, a missing
 * or malformed endpoint, a remote mode without an endpoint, `cdp` + `firefox`
 * (Firefox has no CDP), a local mode carrying an endpoint (that would look
 * applied while being ignored) and a negative timeout are all
 * `INVALID_ARGUMENT`.
 */
export function resolveBrowserConfig(
  partial?: Partial<BrowserPoolConfig> | null,
): AwkResult<BrowserPoolConfig> {
  return resolveSingle(partial, 'script.browser');
}

/**
 * Validate one configuration body (no routing).
 *
 * `prefix` names the config path in messages, so a bad `routes[2].endpoint`
 * reports `script.browser.routes[2].endpoint` instead of blaming the base block.
 */
function resolveSingle(
  partial: Partial<BrowserPoolConfig> | null | undefined,
  prefix: string,
): AwkResult<BrowserPoolConfig> {
  const raw = partial !== null && partial !== undefined && typeof partial === 'object' ? partial : {};
  const mode = (raw.mode ?? DEFAULT_BROWSER_CONFIG.mode) as unknown;
  if (!(BROWSER_MODES as readonly unknown[]).includes(mode)) {
    return fail(
      'INVALID_ARGUMENT',
      `${prefix}.mode must be one of ${BROWSER_MODES.join(' | ')} (got ${JSON.stringify(mode)})`,
      { details: { browser: true, field: 'mode', value: mode } },
    );
  }
  const engine = (raw.engine ?? DEFAULT_BROWSER_CONFIG.engine) as unknown;
  if (!(BROWSER_ENGINES as readonly unknown[]).includes(engine)) {
    return fail(
      'INVALID_ARGUMENT',
      `${prefix}.engine must be one of ${BROWSER_ENGINES.join(' | ')} (got ${JSON.stringify(engine)})`,
      { details: { browser: true, field: 'engine', value: engine } },
    );
  }
  const endpoint = typeof raw.endpoint === 'string' ? raw.endpoint.trim() : '';
  if (raw.endpoint !== undefined && raw.endpoint !== null && typeof raw.endpoint !== 'string') {
    return fail('INVALID_ARGUMENT', `${prefix}.endpoint must be a string`, {
      details: { browser: true, field: 'endpoint' },
    });
  }
  const timeoutCandidate = raw.timeoutMs ?? DEFAULT_BROWSER_CONFIG.timeoutMs;
  const timeoutMs =
    typeof timeoutCandidate === 'number' && Number.isFinite(timeoutCandidate)
      ? timeoutCandidate
      : Number.NaN;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fail('INVALID_ARGUMENT', `${prefix}.timeoutMs must be a positive number`, {
      details: { browser: true, field: 'timeoutMs', value: timeoutCandidate },
    });
  }
  if (raw.headers !== undefined && raw.headers !== null && !isPlainObject(raw.headers)) {
    return fail('INVALID_ARGUMENT', `${prefix}.headers must be an object of strings`, {
      details: { browser: true, field: 'headers' },
    });
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw.headers ?? {})) {
    if (typeof value !== 'string') {
      return fail(
        'INVALID_ARGUMENT',
        `${prefix}.headers.${name} must be a string (got ${typeof value})`,
        { details: { browser: true, field: 'headers', header: name } },
      );
    }
    headers[name] = value;
  }
  const profile = typeof raw.profile === 'string' ? raw.profile.trim() : '';
  if (raw.profile !== undefined && raw.profile !== null && typeof raw.profile !== 'string') {
    return fail('INVALID_ARGUMENT', `${prefix}.profile must be a string`, {
      details: { browser: true, field: 'profile' },
    });
  }

  const resolved: BrowserPoolConfig = {
    mode: mode as BrowserMode,
    endpoint,
    engine: engine as BrowserEngine,
    profile,
    headers,
    timeoutMs,
    reuseProfileContext: raw.reuseProfileContext !== false,
    allowRemote: raw.allowRemote === true,
    routes: [],
  };

  const endpointProblem = validateEndpointRules(resolved, prefix);
  if (endpointProblem !== null) return endpointProblem;

  const routesResult = resolveRoutes(raw.routes, resolved);
  if (!routesResult.ok) return routesResult;

  return ok({ ...resolved, routes: routesResult.value });
}

/** Max `script.browser.routes` entries; a config, not a database. */
const MAX_BROWSER_ROUTES = 64;

/** Fields a route may override; anything else is a typo worth reporting. */
const ROUTE_FIELDS = new Set(['fingerprintId', 'mode', 'endpoint', 'engine', 'profile', 'allowRemote']);

/**
 * Wire-level rules for one endpoint triple (`mode` + `endpoint` + `engine`).
 *
 * Shared by the base config and every route: a route exists to point at another
 * endpoint, so it must obey exactly the same rules — otherwise
 * `script.browser.routes[0]` would be a hole in the `allowRemote` gate.
 */
function validateEndpointRules(config: BrowserPoolConfig, prefix: string): Failure | null {
  if (config.mode === 'local') {
    // A local launch cannot use an endpoint. Accepting one silently would make
    // `mode: cdp` + a working endpoint look configured while the pool launched a
    // local browser — the exact class of bug this seam exists to prevent.
    if (config.endpoint !== '') {
      return fail(
        'INVALID_ARGUMENT',
        `${prefix}.endpoint is only valid for remote modes (mode is "local"); ` +
          'set mode to "cdp" or "playwright-ws", or clear the endpoint',
        { details: { browser: true, field: 'endpoint', mode: config.mode } },
      );
    }
    return null;
  }
  const endpointCheck = validateRemoteEndpoint(config.endpoint, config.mode, config.allowRemote, prefix);
  if (endpointCheck !== null) return endpointCheck;
  if (config.mode === 'cdp' && config.engine === 'firefox') {
    return fail(
      'INVALID_ARGUMENT',
      `${prefix}.mode "cdp" requires engine "chromium": Firefox has no CDP. ` +
        'For Camoufox (Firefox) use mode "playwright-ws" and engine "firefox"',
      { details: { browser: true, mode: config.mode, engine: config.engine } },
    );
  }
  return null;
}

/**
 * Validate and normalize `script.browser.routes`.
 *
 * Each route's *merged target* is validated with the base rules, so a route can
 * switch a local base to a remote console, and the `allowRemote` gate applies to
 * the route's own endpoint. Duplicate ids are rejected: "first match wins" plus
 * duplicates would silently ignore config the operator can see.
 */
function resolveRoutes(raw: unknown, base: BrowserPoolConfig): AwkResult<BrowserRoute[]> {
  if (raw === undefined || raw === null) return ok([]);
  if (!Array.isArray(raw)) {
    return fail('INVALID_ARGUMENT', 'script.browser.routes must be an array', {
      details: { browser: true, field: 'routes' },
    });
  }
  if (raw.length > MAX_BROWSER_ROUTES) {
    return fail(
      'INVALID_ARGUMENT',
      `script.browser.routes accepts at most ${MAX_BROWSER_ROUTES} entries (got ${raw.length})`,
      { details: { browser: true, field: 'routes', count: raw.length } },
    );
  }
  const seen = new Set<string>();
  const routes: BrowserRoute[] = [];
  for (const [index, item] of raw.entries()) {
    const prefix = `script.browser.routes[${index}]`;
    if (!isPlainObject(item)) {
      return fail('INVALID_ARGUMENT', `${prefix} must be an object`, {
        details: { browser: true, field: 'routes', index },
      });
    }
    for (const key of Object.keys(item)) {
      if (!ROUTE_FIELDS.has(key)) {
        return fail(
          'INVALID_ARGUMENT',
          `${prefix}.${key} is not a route field (allowed: ${[...ROUTE_FIELDS].join(', ')})`,
          { details: { browser: true, field: 'routes', index, key } },
        );
      }
    }
    const fingerprintId = typeof item['fingerprintId'] === 'string' ? item['fingerprintId'].trim() : '';
    if (fingerprintId === '') {
      return fail('INVALID_ARGUMENT', `${prefix}.fingerprintId must be a non-empty string`, {
        details: { browser: true, field: 'routes', index },
      });
    }
    if (seen.has(fingerprintId)) {
      return fail(
        'INVALID_ARGUMENT',
        `${prefix}.fingerprintId duplicates an earlier route (${JSON.stringify(fingerprintId)}); ` +
          'the first match wins, so the duplicate would never apply',
        { details: { browser: true, field: 'routes', index, fingerprintId } },
      );
    }
    seen.add(fingerprintId);
    const allowRemote = item['allowRemote'];
    if (allowRemote !== undefined && typeof allowRemote !== 'boolean') {
      return fail('INVALID_ARGUMENT', `${prefix}.allowRemote must be a boolean`, {
        details: { browser: true, field: 'routes', index },
      });
    }
    const merged: BrowserPoolConfig = {
      ...base,
      routes: [],
      ...(typeof item['mode'] === 'string' ? { mode: item['mode'] as BrowserMode } : {}),
      ...(typeof item['endpoint'] === 'string' ? { endpoint: item['endpoint'].trim() } : {}),
      ...(typeof item['engine'] === 'string' ? { engine: item['engine'] as BrowserEngine } : {}),
      ...(typeof item['profile'] === 'string' ? { profile: item['profile'].trim() } : {}),
      ...(typeof allowRemote === 'boolean' ? { allowRemote } : {}),
    };
    // Validate via the shared path: enum membership, endpoint wire rules and the
    // allowRemote gate all run against the *merged* target.
    const checked = resolveSingle(merged, prefix);
    if (!checked.ok) return checked;
    routes.push({
      fingerprintId,
      ...(typeof item['mode'] === 'string' ? { mode: merged.mode } : {}),
      ...(typeof item['endpoint'] === 'string' ? { endpoint: merged.endpoint } : {}),
      ...(typeof item['engine'] === 'string' ? { engine: merged.engine } : {}),
      ...(typeof item['profile'] === 'string' ? { profile: merged.profile } : {}),
      ...(typeof allowRemote === 'boolean' ? { allowRemote } : {}),
    });
  }
  return ok(routes);
}

/**
 * Resolve the configuration for one identity.
 *
 * A triad with no matching route gets the base configuration unchanged; a
 * matched route is merged over the base and re-resolved, so the pool can cache
 * one connector per `mode|endpoint|profile` instead of one per pool.
 */
export function routeConfigFor(
  config: BrowserPoolConfig,
  fingerprintId: string | undefined,
): AwkResult<BrowserPoolConfig> {
  const route =
    fingerprintId === undefined || fingerprintId === ''
      ? undefined
      : config.routes.find((candidate) => candidate.fingerprintId === fingerprintId);
  if (route === undefined) return ok(config);
  return resolveSingle(
    {
      mode: config.mode,
      endpoint: config.endpoint,
      engine: config.engine,
      profile: config.profile,
      headers: config.headers,
      timeoutMs: config.timeoutMs,
      reuseProfileContext: config.reuseProfileContext,
      allowRemote: config.allowRemote,
      routes: [],
      ...route,
    } as Partial<BrowserPoolConfig>,
    `script.browser.routes[${JSON.stringify(fingerprintId)}]`,
  );
}

/** Playwright's server/client protocol version gate (surfaces as HTTP 428). */
function isProtocolMismatch(message: string): boolean {
  return /Playwright version mismatch|protocol version|HTTP 428|428 Precondition/i.test(message);
}

/** One-line version pair for the error, without Playwright's banner. */
function summarizeProtocolMismatch(message: string): string {
  const server = /server version:\s*(v[\w.]+)/i.exec(message)?.[1];
  const client = /client version:\s*(v[\w.]+)/i.exec(message)?.[1];
  if (server !== undefined || client !== undefined) {
    return `Playwright protocol mismatch (server ${server ?? 'unknown'}, client ${client ?? 'unknown'})`;
  }
  return 'Playwright protocol mismatch';
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

/** Pool key component. Two profiles/endpoints must never share slots. */
export function browserKey(config: Pick<BrowserPoolConfig, 'mode' | 'endpoint' | 'profile'>): string {
  return `${config.mode}|${config.endpoint}|${config.profile}`;
}

/** Opt-in stderr tracing for a hung/odd remote connection (`AWK_DEBUG_BROWSER=1`). */
function trace(message: string): void {
  if (process.env.AWK_DEBUG_BROWSER === '1') process.stderr.write(`[awk-browser] ${message}\n`);
}

/**
 * Create a connector for one resolved configuration.
 *
 * Fails on an invalid configuration (same rules as {@link resolveBrowserConfig})
 * so the pool can surface the error from `acquire()` instead of throwing.
 */
export function createBrowserConnector(
  options: BrowserConnectorOptions,
): AwkResult<BrowserConnector> {
  const resolved = resolveBrowserConfig(options.config);
  if (!resolved.ok) return resolved;
  const config = resolved.value;
  const pw = options.pw;
  const logger = options.logger;
  const key = browserKey(config);
  const remote = config.mode !== 'local';
  const retries = Math.max(0, options.maxRetries ?? DEFAULT_CONNECT_RETRIES);
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  const sleep = options.sleep ?? defaultSleep;
  const launchOptions = options.launchOptions ?? {};

  let cached: { handle: BrowserHandle; listener?: (...args: unknown[]) => void } | undefined;
  /**
   * In-flight shared handshake. Concurrent `connect()` callers await this instead
   * of launching a second browser that nothing would ever close.
   */
  let connecting: Promise<AwkResult<BrowserHandle>> | undefined;
  /**
   * Every handshake currently in flight (shared, isolated and remote). `dispose()`
   * waits for these: a handshake that resolves after disposal observes `disposed`
   * and closes the browser it obtained instead of handing out an orphan.
   */
  const inFlight = new Set<Promise<AwkResult<BrowserHandle>>>();
  let disposePromise: Promise<void> | undefined;
  /** The remote's own default context, captured at connect time (cdp only). */
  let profileContext: PwBrowserContext | undefined;
  let disposed = false;
  let closing = false;
  let connects = 0;
  let launches = 0;
  let reconnects = 0;
  let lastError: string | undefined;

  const healthy = (browser: PwBrowser): boolean => {
    try {
      return browser.isConnected() === true;
    } catch {
      return false;
    }
  };

  /** Close/disconnect a browser without letting a close failure escape. */
  const closeTransport = async (browser: PwBrowser): Promise<void> => {
    try {
      await browser.close();
    } catch (thrown) {
      logger?.debug('browser close failed', { error: String(thrown) });
    }
  };

  /**
   * Normalise a local launch failure. A missing Playwright browser binary is the
   * same class of "browser automation is unavailable here" as a missing module,
   * and callers (the facade included) rely on NOT_IMPLEMENTED for that; every
   * other launch error stays SCRIPT_ERROR.
   */
  const launchFailure = (thrown: unknown): Failure => {
    if (isMissingBrowserBinary(describe(thrown))) {
      return fail(
        'NOT_IMPLEMENTED',
        'Playwright browser binaries are not installed: browser automation is unavailable. ' +
          'Install them with `npx playwright install chromium` (or point the launch options ' +
          'at an existing browser executable), then retry.',
        {
          details: { browser: true, op: 'launch', reason: 'browser-not-installed' },
          cause: thrown,
        },
      );
    }
    return failFrom(thrown, 'SCRIPT_ERROR', { browser: true, op: 'launch' });
  };

  /** Track a handshake so `dispose()` can wait for it. */
  const track = async (
    promise: Promise<AwkResult<BrowserHandle>>,
  ): Promise<AwkResult<BrowserHandle>> => {
    inFlight.add(promise);
    try {
      return await promise;
    } finally {
      inFlight.delete(promise);
    }
  };

  const engineType = (): PwBrowserType | undefined =>
    config.engine === 'firefox' ? pw.firefox : pw.chromium;

  /**
   * Drop the cached remote browser without closing it, and tell the pool so it
   * can invalidate the slots built on it.
   */
  const invalidate = (reason?: unknown, notify = true): void => {
    const previous = cached;
    cached = undefined;
    profileContext = undefined;
    if (!previous) return;
    if (previous.listener) {
      try {
        previous.handle.browser.off?.('disconnected', previous.listener);
      } catch {
        /* already torn down */
      }
    }
    if (notify && !disposed) {
      lastError = describe(reason);
      try {
        options.onDisconnected?.({
          mode: config.mode,
          key,
          browser: previous.handle.browser,
          ...(reason !== undefined ? { reason } : {}),
        });
      } catch (thrown) {
        logger?.debug('onDisconnected handler failed', { error: String(thrown) });
      }
    }
  };

  const connectRemote = async (): Promise<AwkResult<BrowserHandle>> => {
    const attempts = retries + 1;
    let attempt = 0;
    let cause: unknown;
    while (attempt < attempts) {
      if (disposed) return fail('CANCELLED', 'browser connector is disposed');
      if (attempt > 0) {
        const wait = backoff[Math.min(attempt - 1, Math.max(0, backoff.length - 1))] ?? 0;
        if (wait > 0) await sleep(wait);
        if (disposed) return fail('CANCELLED', 'browser connector is disposed');
        reconnects += 1;
        logger?.debug('reconnecting remote browser', {
          mode: config.mode,
          attempt,
          endpoint: redactEndpoint(config.endpoint),
        });
      }
      try {
        const browser = await connectOnce();
        if (!healthy(browser)) {
          // The validation failed after a transport was created: release it,
          // otherwise a retry would leak one socket per attempt.
          await closeTransport(browser);
          throw new Error('the remote browser reported disconnected immediately after connect');
        }
        // A handshake that produced a browser but no version means the endpoint
        // answered with something that is not a usable browser.
        try {
          browser.version();
        } catch (thrown) {
          await closeTransport(browser);
          throw new Error(`remote browser handshake failed: ${describe(thrown)}`);
        }
        if (disposed) {
          await closeTransport(browser);
          return fail('CANCELLED', 'browser connector is disposed');
        }
        const handle: BrowserHandle = {
          browser,
          ownsBrowser: false,
          remote: true,
          mode: config.mode,
          engine: config.engine,
        };
        const listener = (): void => {
          if (closing || disposed) return;
          logger?.warn('remote browser disconnected', {
            mode: config.mode,
            endpoint: redactEndpoint(config.endpoint),
          });
          invalidate('disconnected');
        };
        try {
          browser.on?.('disconnected', listener);
        } catch {
          /* no event API on this double: staleness is caught by isConnected() */
        }
        cached = { handle, listener };
        profileContext =
          config.mode === 'cdp' && config.reuseProfileContext
            ? firstContext(browser)
            : undefined;
        connects += 1;
        logger?.debug('remote browser connected', {
          mode: config.mode,
          engine: config.engine,
          endpoint: redactEndpoint(config.endpoint),
          profileContext: profileContext !== undefined,
        });
        return ok(handle);
      } catch (thrown) {
        cause = thrown;
        lastError = describe(thrown);
        trace(`connect attempt ${attempt + 1}/${attempts} failed: ${lastError}`);
        attempt += 1;
        // A protocol-version mismatch never heals by retrying: Playwright's
        // server answers 428 before any browser exists. Fail fast with the
        // actionable hint instead of burning the full backoff budget.
        if (isProtocolMismatch(lastError)) {
          return fail(
            'INVALID_ARGUMENT',
            `the remote endpoint ${redactEndpoint(config.endpoint)} rejected this client: ` +
              `${summarizeProtocolMismatch(lastError)}. Fix: install the playwright-core the ` +
              'remote side was built with and point AWK_PLAYWRIGHT_PATH at its package directory ' +
              '(Camoufox 158 serves Playwright 1.62), then retry — see docs/BROWSER-REMOTE.md. ' +
              `Raw error: ${truncate(lastError, 400)}`,
            {
              retryable: false,
              details: {
                browser: true,
                mode: config.mode,
                engine: config.engine,
                endpoint: redactEndpoint(config.endpoint),
                protocolMismatch: true,
              },
              ...(cause !== undefined ? { cause } : {}),
            },
          );
        }
      }
    }
    return fail(
      'BROWSER_DISCONNECTED',
      `cannot reach the remote ${config.mode === 'cdp' ? 'CDP' : 'Playwright'} endpoint ` +
        `${redactEndpoint(config.endpoint)} after ${attempts} attempt(s): ${lastError ?? 'unknown error'}`,
      {
        retryable: true,
        details: {
          browser: true,
          mode: config.mode,
          engine: config.engine,
          endpoint: redactEndpoint(config.endpoint),
          attempts,
        },
        ...(cause !== undefined ? { cause } : {}),
      },
    );
  };

  const connectOnce = async (): Promise<PwBrowser> => {
    const connectOptions: Record<string, unknown> = { timeout: config.timeoutMs };
    if (Object.keys(config.headers).length > 0) connectOptions['headers'] = { ...config.headers };
    trace(`connectOnce start mode=${config.mode} endpoint=${redactEndpoint(config.endpoint)}`);
    if (config.mode === 'cdp') {
      const attach = (pw.chromium as { connectOverCDP?: BrowserConnect }).connectOverCDP;
      if (typeof attach !== 'function') {
        throw new Error(
          'this playwright build has no chromium.connectOverCDP (need playwright >= 1.11)',
        );
      }
      const browser = await attach.call(pw.chromium, config.endpoint, connectOptions);
      trace(`connectOnce connected (cdp) version=${safeVersion(browser)}`);
      return browser;
    }
    const type = engineType();
    if (type === undefined || typeof type.connect !== 'function') {
      throw new Error(`this playwright build has no "${config.engine}" engine to connect to`);
    }
    const browser = await type.connect(config.endpoint, connectOptions);
    trace(`connectOnce connected (${config.engine}) version=${safeVersion(browser)}`);
    return browser;
  };

  const safeVersion = (browser: PwBrowser): string => {
    try {
      return browser.version();
    } catch {
      return 'unknown';
    }
  };

  const connector: BrowserConnector = {
    mode: config.mode,
    engine: config.engine,
    key,
    remote,
    get diagnostics(): BrowserConnectorDiagnostics {
      return {
        mode: config.mode,
        engine: config.engine,
        key,
        remote,
        connected: cached !== undefined && healthy(cached.handle.browser),
        connects,
        launches,
        reconnects,
        ...(lastError !== undefined ? { lastError } : {}),
      };
    },

    healthy,

    /**
     * Connect to (or launch) the browser, sharing one in-flight attempt.
     *
     * Two callers that both observed an empty cache used to run the handshake
     * twice: both launched a browser, only the second assignment became `cached`,
     * and the first was orphaned — its process kept running and the host could
     * never exit (found with two agents calling `web_script` at the same time).
     * The shared path is therefore single-flight. A `processIsolation` launch is
     * per-slot by definition, so it deliberately bypasses the wrapper.
     */
    async connect(opts?: { isolated?: boolean }): Promise<AwkResult<BrowserHandle>> {
      if (disposed) return fail('CANCELLED', 'browser connector is disposed');
      if (opts?.isolated) return await track(attempt(true));
      if (connecting !== undefined) return await connecting;
      const pending = track(attempt(false));
      connecting = pending;
      try {
        return await pending;
      } finally {
        if (connecting === pending) connecting = undefined;
      }

      async function attempt(isolated: boolean): Promise<AwkResult<BrowserHandle>> {
        if (!remote) {
          const type = engineType();
          if (type === undefined || typeof type.launch !== 'function') {
            return fail(
              'NOT_IMPLEMENTED',
              `playwright does not expose the "${config.engine}" engine; cannot launch locally`,
              { details: { browser: true, engine: config.engine } },
            );
          }
          // `processIsolation` keeps the historic one-browser-per-slot behaviour:
          // such a browser belongs to its slot and is closed by it.
          if (isolated) {
            try {
              const browser = await type.launch(launchOptions);
              launches += 1;
              if (disposed) {
                await closeTransport(browser);
                return fail('CANCELLED', 'browser connector is disposed');
              }
              return ok({
                browser,
                ownsBrowser: true,
                remote: false,
                mode: config.mode,
                engine: config.engine,
              });
            } catch (thrown) {
              return launchFailure(thrown);
            }
          }
          if (cached && healthy(cached.handle.browser)) return ok(cached.handle);
          if (cached) invalidate('local browser is no longer connected', false);
          try {
            const browser = await type.launch(launchOptions);
            launches += 1;
            if (disposed) {
              await closeTransport(browser);
              return fail('CANCELLED', 'browser connector is disposed');
            }
            const handle: BrowserHandle = {
              browser,
              ownsBrowser: false,
              remote: false,
              mode: config.mode,
              engine: config.engine,
            };
            cached = { handle };
            return ok(handle);
          } catch (thrown) {
            return launchFailure(thrown);
          }
        }

        if (cached && healthy(cached.handle.browser)) return ok(cached.handle);
        // A cached browser that is no longer connected is stale: drop it (and the
        // slots built on it) before reconnecting, otherwise the pool would keep a
        // dead context for a whole session.
        if (cached) invalidate('cached remote browser is no longer connected');
        return connectRemote();
      }
    },

    async openContext(
      handle: BrowserHandle,
      options?: Record<string, unknown>,
    ): Promise<AwkResult<BrowserSlotContext>> {
      // Adopt the console's profile context so its logins/cookies apply.
      if (handle.remote && config.mode === 'cdp' && config.reuseProfileContext) {
        const adopted = profileContext ?? firstContext(handle.browser);
        if (adopted !== undefined && contextStillAlive(handle.browser, adopted)) {
          return ok({ context: adopted, ownsContext: false, profileContext: true });
        }
      }
      try {
        trace('openContext: newContext start');
        const context = await handle.browser.newContext(options ?? {});
        trace('openContext: newContext done');
        return ok({ context, ownsContext: true, profileContext: false });
      } catch (thrown) {
        if (handle.remote && !healthy(handle.browser)) {
          invalidate('remote browser went away while opening a context');
          return fail(
            'BROWSER_DISCONNECTED',
            `the remote browser disconnected while opening a context: ${describe(thrown)}`,
            {
              retryable: true,
              details: { browser: true, mode: config.mode, endpoint: redactEndpoint(config.endpoint) },
              cause: thrown,
            },
          );
        }
        return failFrom(thrown, 'SCRIPT_ERROR', { browser: true, op: 'newContext' });
      }
    },

    invalidate(reason?: unknown): void {
      invalidate(reason);
    },

    dispose(): Promise<void> {
      if (!disposePromise) disposePromise = doDispose();
      return disposePromise;
    },
  };

  async function doDispose(): Promise<void> {
    disposed = true;
    closing = true;
    const previous = cached;
    cached = undefined;
    profileContext = undefined;
    if (previous) {
      if (previous.listener) {
        try {
          previous.handle.browser.off?.('disconnected', previous.listener);
        } catch {
          /* already gone */
        }
      }
      // Always release the client transport. For a local launch this terminates
      // the browser; for a remote browser `close()` only disconnects (the remote
      // process keeps running), which is what lets the host exit cleanly.
      await closeTransport(previous.handle.browser);
    }
    // Handshakes already in flight observe `disposed` once they resolve and close
    // whatever they obtained; wait for them so no browser outlives dispose().
    if (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
  }

  return ok(connector);
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Connect signature used by `browserType.connect` / `connectOverCDP`. */
type BrowserConnect = (
  endpoint: string,
  options?: Record<string, unknown>,
) => Promise<PwBrowser>;

function validateRemoteEndpoint(
  endpoint: string,
  mode: BrowserMode,
  allowRemote: boolean,
  prefix = 'script.browser',
): Failure | null {
  if (endpoint === '') {
    return fail(
      'INVALID_ARGUMENT',
      `${prefix}.endpoint is required when mode is "${mode}" ` +
        '(for example ws://127.0.0.1:9222 or http://127.0.0.1:9222)',
      { details: { browser: true, field: 'endpoint', mode } },
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return fail(
      'INVALID_ARGUMENT',
      `${prefix}.endpoint is not a valid URL: ${JSON.stringify(redactEndpoint(endpoint))}`,
      { details: { browser: true, field: 'endpoint', mode } },
    );
  }
  if (parsed.host === '') {
    return fail('INVALID_ARGUMENT', `${prefix}.endpoint must include a host`, {
      details: { browser: true, field: 'endpoint', mode },
    });
  }
  // Playwright server (`connect`) speaks websockets only. CDP is accepted as the
  // URL Chrome prints (`ws://…/devtools/browser/<id>`) and as its HTTP form
  // (`http://host:9222`), which Playwright resolves to the browser websocket.
  const allowed = mode === 'cdp' ? ['ws:', 'wss:', 'http:', 'https:'] : ['ws:', 'wss:'];
  if (!allowed.includes(parsed.protocol)) {
    return fail(
      'INVALID_ARGUMENT',
      `${prefix}.endpoint must use ${allowed.join(' / ')} for mode "${mode}" ` +
        `(got ${parsed.protocol})`,
      { details: { browser: true, field: 'endpoint', mode, protocol: parsed.protocol } },
    );
  }
  // Attaching to a browser on the public internet is an exfiltration path: the
  // endpoint speaks a debugging protocol, so it can read every page AWK opens
  // and any credential the console's profile holds. Loopback and private/ULA
  // literals are always allowed; a literal public address needs the deliberate
  // `allowRemote: true`. Hostnames are not checked here because config
  // validation must not perform DNS (the fetch seam has the gate that resolves
  // and re-checks at request time).
  if (!allowRemote && isPublicAddress(parsed.hostname)) {
    return fail(
      'INVALID_ARGUMENT',
      `${prefix}.endpoint "${redactEndpoint(endpoint)}" points at a public address. ` +
        'Remote browsers speak a debugging protocol, so AWK only attaches to loopback or ' +
        `private endpoints unless ${prefix}.allowRemote is set to true`,
      { details: { browser: true, field: 'endpoint', mode, host: parsed.hostname } },
    );
  }
  return null;
}

/**
 * True when the endpoint host is a literal address on the public internet.
 *
 * Deliberately conservative: non-literals (hostnames) return `false`, because
 * resolving DNS during config validation would make an offline machine fail a
 * correct setting. Only the ranges that must never be reachable through a
 * config typo (and the operator clearly meant a LAN/WSL/tailscale host) are
 * treated as private.
 */
export function isPublicAddress(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4 !== null) {
    const first = Number(v4[1]);
    const second = Number(v4[2]);
    if (first === 10 || first === 127 || first === 0) return false;
    if (first === 172 && second >= 16 && second <= 31) return false;
    if (first === 192 && second === 168) return false;
    if (first === 169 && second === 254) return false;
    if (first === 100 && second >= 64 && second <= 127) return false; // CGNAT
    return true;
  }
  if (!host.includes(':')) return false; // a hostname: not judged here
  if (host === '::1' || host === '::') return false;
  if (host.startsWith('fc') || host.startsWith('fd')) return false; // ULA fc00::/7
  if (/^fe[89ab]/.test(host)) return false; // link-local fe80::/10
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  if (mapped !== null && mapped[1] !== undefined) return isPublicAddress(mapped[1]);
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Does this Playwright launch error mean "the browser binary is not installed"?
 *
 * `playwright-core` is routinely present (it is a transitive dependency of other
 * tooling) while `npx playwright install` was never run. Playwright reports that
 * as `browserType.launch: Executable doesn't exist at …` (or, for channels,
 * `Chromium distribution 'x' is not found`). That is an unavailable optional
 * capability, not a script failure, so the connector reports NOT_IMPLEMENTED.
 */
function isMissingBrowserBinary(message: string): boolean {
  return (
    /Executable doesn't exist|Executable does not exist/i.test(message) ||
    /Chromium distribution ['"][^'"]+['"] is not found/i.test(message) ||
    /browserType\.launch:[^\n]*(?:executable|browser binary)[^\n]*(?:not found|does not exist|missing)/i.test(
      message,
    )
  );
}

/** `browser.contexts()` can throw on a dead connection; treat that as "none". */
function firstContext(browser: PwBrowser): PwBrowserContext | undefined {
  try {
    const contexts = browser.contexts?.();
    return Array.isArray(contexts) ? contexts[0] : undefined;
  } catch {
    return undefined;
  }
}

/** Is the adopted context still one of the browser's live contexts? */
function contextStillAlive(browser: PwBrowser, context: PwBrowserContext): boolean {
  try {
    const contexts = browser.contexts?.();
    if (!Array.isArray(contexts)) return true;
    return contexts.includes(context);
  } catch {
    return false;
  }
}

/** Strip credentials/query from an endpoint before it reaches a log or error. */
export function redactEndpoint(endpoint: string): string {
  try {
    const parsed = new URL(endpoint);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return endpoint.replace(/\/\/[^@/]*@/, '//');
  }
}

function describe(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });
}
