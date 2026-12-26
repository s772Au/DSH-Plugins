/**
 * Session pool: browser contexts, pages, idle recycling and resource blocking.
 *
 * Playwright is loaded **lazily** and treated as an optional peer dependency.
 * When it is absent, `acquire()` returns `NOT_IMPLEMENTED` instead of throwing
 * (CONTRACT.md §7 requirement 5) — that is what keeps the package installable in
 * environments that only need the workflow/planner side.
 *
 * Two isolation modes:
 * - `processIsolation: false` (default) — one `Browser`, many `BrowserContext`s.
 * - `processIsolation: true` — one `Browser` per context, so a renderer crash
 *   cannot take down every session.
 *
 * Where the browser comes from is delegated to `BrowserConnector`
 * (`../pw/connector.ts`): `local` launches and owns it, `cdp`/`playwright-ws`
 * attach to a browser AWK did not start (fingerprint console / Camoufox in
 * WSL2) and never close it. Everything below is about contexts, pages and
 * ownership flags.
 */

import { createLogger, ok, sleep } from '@awk/core';
import type { AwkResult, Logger } from '@awk/core';
import type {
  BrowserMode,
  BrowserPoolConfig,
  FingerprintTemplate,
  HumanizeConfig,
  IdentityTriad,
  ISessionPool,
  ITraceRecorder,
  ScriptSession,
  SessionPoolBrowserDiagnostics,
  SessionPoolConfig,
  SessionPoolStats,
} from '../types.js';
import { DEFAULT_BROWSER_CONFIG, resolveSessionPoolConfig } from '../defaults.js';
import { loadPlaywright } from '../pw/loader.js';
import type { PwBrowser, PwBrowserContext, PwModule, PwPage } from '../pw/types.js';
import { passThrough } from '../pw/types.js';
import {
  browserKey,
  createBrowserConnector,
  routeConfigFor,
  type BrowserConnector,
} from '../pw/connector.js';
import { createDiagnostics } from '../pw/diagnostics.js';
import { createPlaywrightSession, type ScriptSessionWithExpert } from '../api/session.js';
import { installPageRouteGuard } from '../api/navigation-guard.js';
import { fail, failFrom, type Failure, notImplementedError } from '../errors.js';

/**
 * Options bag for embedding and tests. The contract's public signature is
 * `createSessionPool(config?: Partial<SessionPoolConfig>)`; this bag is accepted
 * as well so callers can inject a Playwright module, clock or logger without
 * changing the documented call shape.
 */
export interface SessionPoolOptions {
  config?: Partial<SessionPoolConfig>;
  /** Injected Playwright module (tests / embedding). */
  playwright?: PwModule;
  /** Injected loader (tests can force the "not installed" path). */
  loader?: () => Promise<unknown>;
  humanize?: Partial<HumanizeConfig>;
  trace?: ITraceRecorder;
  logger?: Logger;
  /** Clock injection for idle-reaping tests. */
  now?: () => number;
  /**
   * Navigation policy injected by the embedder (the facade passes the SSRF
   * gate). Applied to every `page.goto` the session performs; `undefined` keeps
   * only the built-in scheme/host checks.
   */
  allowUrl?: (url: string) => Promise<boolean> | boolean;
  /** Built-in `goto` URL policy for every session in this pool (default strict). */
  navigationPolicy?: 'strict' | 'permissive';
  /** Browser channel / executable overrides (same as `config.launchOptions`). */
  launchOptions?: Record<string, unknown>;
  contextOptions?: Record<string, unknown>;
  /**
   * Fingerprint templates a triad's `fingerprintId` may name. The matching one
   * supplies the browser-level identity (UA, locale, timezone, viewport), which
   * no JS-layer injection can reach.
   */
  fingerprintTemplates?: FingerprintTemplate[];
  /** Context cap (same as `config.maxContexts`). */
  maxContexts?: number;
  /** Pages per context cap (same as `config.maxPagesPerContext`). */
  maxPagesPerContext?: number;
}

interface Slot {
  key: string;
  context: PwBrowserContext;
  browser: PwBrowser;
  /** Owned by this slot only when `processIsolation` is on (local mode). */
  ownsBrowser: boolean;
  /**
   * Whether the pool closes this context. False for the remote console's own
   * profile context: it existed before AWK attached and the operator's other
   * windows may be using it.
   */
  ownsContext: boolean;
  /** How this browser was obtained; drives remote-only API gating. */
  mode: BrowserMode;
  pages: Set<string>;
  lastUsedAt: number;
  triadId?: string;
  index: number;
  closing: boolean;
  /**
   * Acquires that selected this slot but have not registered their page yet.
   * Counted towards `maxPagesPerContext` and keeps the idle reaper from closing
   * a context while `newPage()` is still in flight.
   */
  pending: number;
}

interface SessionRecord {
  session: ScriptSessionWithExpert;
  slot: Slot;
  createdAt: number;
  lastUsedAt: number;
}

/**
 * Optional capability on top of `ISessionPool`: lets the workflow engine apply
 * its own `humanize` overrides to the sessions it acquires. Kept off the frozen
 * `ISessionPool` interface (CONTRACT.md §7) and detected structurally.
 */
export interface HumanizeAwarePool {
  setHumanize(partial: Partial<HumanizeConfig>): void;
  readonly humanize: Partial<HumanizeConfig>;
}

export function isHumanizeAwarePool(pool: unknown): pool is HumanizeAwarePool {
  return (
    typeof pool === 'object' &&
    pool !== null &&
    typeof (pool as { setHumanize?: unknown }).setHumanize === 'function'
  );
}

const PLAYWRIGHT_MISSING_MESSAGE =
  'Playwright is not installed: browser automation is unavailable. ' +
  'Install the optional peer dependency with `npm i playwright && npx playwright install chromium`.';

/**
 * Keys that belong to `SessionPoolConfig`.
 *
 * `launchOptions` / `contextOptions` are on BOTH shapes (the options bag
 * forwards them into the config), so they are deliberately excluded here: treating
 * one of them as a marker for "this is an options bag" is what made a call such as
 * `createSessionPool({ maxContexts: 2, launchOptions: {...} })` drop `maxContexts`
 * entirely — the pool then grew past its limit and `stats()` disagreed.
 */
const CONFIG_KEYS = [
  'maxContexts',
  'maxPagesPerContext',
  'idleMs',
  'headless',
  'processIsolation',
  'blockResources',
  'maxMemoryMbPerBrowser',
  'defaultProxy',
  'fingerprintInjection',
  'natDefenseInjection',
  'fingerprintTemplates',
  'browser',
] as const;

/**
 * Distinguish `createSessionPool(cfg)` from `createSessionPool({ config: cfg })`.
 *
 * Both shapes are accepted and may be mixed: a caller writing
 * `createSessionPool({ headless: true, launchOptions: {...}, fingerprintInjection: js })`
 * passes bag markers *and* config fields in one object. Sniffing for a single
 * marker used to drop the config half entirely — which is how a fingerprint
 * injection could be silently ignored. Instead the config-shaped keys are always
 * merged into `config`, whatever else the object carries.
 */
function normalizePoolOptions(
  input: Partial<SessionPoolConfig> | SessionPoolOptions | undefined,
): SessionPoolOptions {
  if (!input) return {};
  const source = input as Record<string, unknown>;
  const nested = source['config'];
  const bag: Record<string, unknown> = {};
  const config: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(source)) {
    if (key === 'config') continue;
    if ((CONFIG_KEYS as readonly string[]).includes(key)) config[key] = value;
    else bag[key] = value;
  }
  if (nested !== undefined && nested !== null && typeof nested === 'object') {
    // An explicit `config` bag wins over flat config keys.
    Object.assign(config, nested as Record<string, unknown>);
  }
  return { ...bag, ...(Object.keys(config).length > 0 ? { config: config as Partial<SessionPoolConfig> } : {}) } as SessionPoolOptions;
}

/**
 * Opt-in stderr tracing for a hung session acquisition (`AWK_DEBUG_BROWSER=1`).
 * Kept next to the pool because the interesting hang is between "connector
 * returned" and "page ready", where a Playwright call can wait forever.
 */
function tracePool(message: string): void {
  if (process.env.AWK_DEBUG_BROWSER === '1') process.stderr.write(`[awk-pool] ${message}\n`);
}

/**
 * Create a session pool.
 *
 * Accepts either the contract's `Partial<SessionPoolConfig>` directly, or an
 * options bag (`{ config, playwright?, loader?, trace?, … }`) for embedding.
 */
export function createSessionPool(
  config?: Partial<SessionPoolConfig>,
): ISessionPool;
export function createSessionPool(opts?: SessionPoolOptions): ISessionPool;
export function createSessionPool(
  input?: Partial<SessionPoolConfig> | SessionPoolOptions,
): ISessionPool {
  const opts = normalizePoolOptions(input);
  // Pool tuning may arrive either nested under `config` or flat on the options
  // object (both are natural to write). Reading only the nested one silently
  // ignored `maxContexts` / `maxPagesPerContext` at top level, so the pool grew
  // past its configured limit and `stats()` disagreed with reality. Flatten
  // first, then resolve.
  const flat: Partial<SessionPoolConfig> = {
    ...(opts.maxContexts !== undefined ? { maxContexts: opts.maxContexts } : {}),
    ...(opts.maxPagesPerContext !== undefined ? { maxPagesPerContext: opts.maxPagesPerContext } : {}),
    ...(opts.contextOptions !== undefined ? { contextOptions: opts.contextOptions } : {}),
    ...(opts.launchOptions !== undefined ? { launchOptions: opts.launchOptions } : {}),
  };
  const config = resolveSessionPoolConfig({ ...flat, ...(opts.config ?? {}) });
  const browserConfig: BrowserPoolConfig = {
    ...DEFAULT_BROWSER_CONFIG,
    ...(config.browser ?? {}),
  };
  // Both spellings are accepted: flat on the options bag (as the overload split
  // routes config-shaped keys into `config`) or nested under `config`.
  const templates = config.fingerprintTemplates ?? opts.fingerprintTemplates ?? [];
  const logger = opts.logger ?? createLogger({ name: 'awk-script.pool' });
  const now = opts.now ?? Date.now;
  const blockResources = new Set(config.blockResources ?? []);

  /** Session-level humanize overrides (pool default, replaceable by the engine). */
  let humanizeOverrides: Partial<HumanizeConfig> | undefined = opts.humanize;

  const slots = new Map<string, Slot>();
  const sessions = new Map<string, SessionRecord>();
  /**
   * Slot creations in flight, keyed by logical slot key. Concurrent acquires for
   * the same key await the same creation instead of each opening a context (the
   * second used to overwrite the first in `slots`, leaking it). Creations for
   * different keys run concurrently but count against `maxContexts` from the
   * moment they start.
   */
  const pendingCreations = new Map<string, Promise<AwkResult<Slot>>>();
  /** Acquires that have not settled yet; `close()` waits for them before teardown. */
  const inFlightAcquires = new Set<Promise<AwkResult<ScriptSession>>>();
  let closingPromise: Promise<void> | undefined;
  /**
   * One connector per resolved `mode|endpoint|profile`. Before routing existed
   * there was a single connector per pool; a `script.browser.routes` entry that
   * points a triad at another console profile needs its own connector, so the
   * cache is keyed by the same key that separates slots.
   */
  const connectors = new Map<string, BrowserConnector>();
  const connectorFailures = new Map<string, Failure>();
  const routeCache = new Map<string, AwkResult<BrowserPoolConfig>>();
  let modulePromise: Promise<AwkResult<PwModule>> | undefined;
  let closed = false;
  let idCounter = 0;
  let reapTimer: ReturnType<typeof setInterval> | undefined;

  const nextId = (prefix: string): string => {
    idCounter += 1;
    return `${prefix}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  };

  const resolveModule = async (): Promise<AwkResult<PwModule>> => {
    if (opts.playwright) return ok(opts.playwright);
    if (!modulePromise) {
      modulePromise = loadPlaywright(opts.loader).then((result) => {
        if (result.ok) return ok(result.pw);
        return fail('NOT_IMPLEMENTED', PLAYWRIGHT_MISSING_MESSAGE, {
          details: { reason: result.reason },
          cause: result.cause,
        });
      });
    }
    return modulePromise;
  };

  /** Launch options for `local` mode (unchanged from the pre-connector code). */
  const buildLaunchOptions = (): Record<string, unknown> => {
    const launchOptions: Record<string, unknown> = {
      headless: config.headless,
      // `globalConfig.script.launchOptions` arrives nested under `config`
      // through the facade (`{ config: merged }`). Only reading the top-level
      // bag dropped `executablePath`/`channel` from `script.chromePath`.
      ...(config.launchOptions ?? {}),
      ...opts.launchOptions,
    };
    if (config.defaultProxy) {
      launchOptions['proxy'] = {
        server: config.defaultProxy.server,
        ...(config.defaultProxy.username ? { username: config.defaultProxy.username } : {}),
        ...(config.defaultProxy.password ? { password: config.defaultProxy.password } : {}),
      };
    }
    if (config.maxMemoryMbPerBrowser && Array.isArray(launchOptions['args']) === false) {
      launchOptions['args'] = [`--js-flags=--max-old-space-size=${config.maxMemoryMbPerBrowser}`];
    }
    return launchOptions;
  };

  /**
   * A remote browser disappeared. Every slot bound to it is dead: drop it so the
   * next acquire reconnects instead of handing out a page on a closed connection.
   * Sessions on those slots are removed from the bookkeeping; closing them is
   * best effort (the page is already gone with the browser).
   */
  const onRemoteDisconnected = (info: { browser: PwBrowser; mode: string }): void => {
    if (closed) return;
    let dropped = 0;
    for (const slot of [...slots.values()]) {
      if (slot.browser !== info.browser) continue;
      retireSlot(slot, 'remote browser disconnected');
      dropped += 1;
    }
    logger.debug('remote browser disconnected: slots dropped', {
      mode: info.mode,
      slots: dropped,
    });
  };

  /**
   * One connector per pool. It owns the cached browser and the validation of
   * `script.browser`; a bad configuration is memoised so every acquire reports
   * the same structured failure rather than retrying it.
   */
  const getConnectorFor = (pw: PwModule, config: BrowserPoolConfig): AwkResult<BrowserConnector> => {
    const key = browserKey(config);
    const cached = connectors.get(key);
    if (cached) return ok(cached);
    const failure = connectorFailures.get(key);
    if (failure) return failure;
    const created = createBrowserConnector({
      pw,
      config,
      logger,
      launchOptions: buildLaunchOptions(),
      onDisconnected: onRemoteDisconnected,
    });
    if (!created.ok) {
      connectorFailures.set(key, created);
      return created;
    }
    connectors.set(key, created.value);
    return created;
  };

  /**
   * Configuration for one identity: `script.browser` merged with the matching
   * `script.browser.routes` entry, resolved once per fingerprint id.
   *
   * Validation already happened when `script.browser` was resolved, but a route
   * is re-validated here anyway: `routeConfigFor` is the only place that knows
   * the merge result, and failing per acquire keeps a bad route from silently
   * falling back to the base endpoint.
   */
  const configForTriad = (
    triad: IdentityTriad | undefined,
  ): AwkResult<BrowserPoolConfig> => {
    const fingerprintId = triad?.fingerprintId;
    if (fingerprintId === undefined || fingerprintId === '') return ok(browserConfig);
    const cached = routeCache.get(fingerprintId);
    if (cached) return cached;
    const routed = routeConfigFor(browserConfig, fingerprintId);
    routeCache.set(fingerprintId, routed);
    return routed;
  };

  /**
   * Fingerprint template bound to a triad, or undefined when the caller passed no
   * triad or the template is unknown.
   *
   * A JS-layer fingerprint is only half a disguise: the browser must also send a
   * matching User-Agent, Accept-Language, timezone and viewport, or the HTTP
   * request announces a headless build while the page claims a phone.
   */
  const templateFor = (triad: IdentityTriad | undefined): FingerprintTemplate | undefined => {
    if (!triad) return undefined;
    return templates.find((t) => t.id === triad.fingerprintId);
  };

  const buildContextOptions = (template?: FingerprintTemplate): Record<string, unknown> => ({
    ...opts.contextOptions,
    ...(config.defaultProxy
      ? {
          proxy: {
            server: config.defaultProxy.server,
            ...(config.defaultProxy.username ? { username: config.defaultProxy.username } : {}),
            ...(config.defaultProxy.password ? { password: config.defaultProxy.password } : {}),
          },
        }
      : {}),
    // Transport-layer identity: these are what the browser actually sends, so a
    // JS-only fingerprint cannot reach them. They come from the triad's template
    // so the request and the page agree.
    ...(template
      ? {
          userAgent: template.userAgent,
          locale: template.locale,
          timezoneId: template.timezone,
          viewport: {
            width: template.viewport.width,
            height: template.viewport.height,
            deviceScaleFactor: template.deviceScaleFactor,
            isMobile: template.mobile,
            hasTouch: template.mobile,
          },
        }
      : {}),
  });


  /**
   * Context options for a remote browser.
   *
   * The remote carries the identity: Camoufox ships a real fingerprint, and a
   * fingerprint console owns its profile. Overlaying a template User-Agent /
   * locale / timezone / viewport would make the page's claim disagree with what
   * the transport actually sends, and the proxy belongs to the remote network
   * (a local proxy address is unreachable from WSL2). The caller's own
   * `contextOptions` are preserved — those are an explicit choice, not an
   * automatic overlay.
   */
  const buildRemoteContextOptions = (): Record<string, unknown> => ({ ...opts.contextOptions });

  /** `mode|endpoint|profile` prefix: two remote profiles must not share a slot. */
  const slotKey = (
    triad: IdentityTriad | undefined,
    index: number | undefined,
    routeKey: string,
  ): string => {
    let own: string;
    if (triad?.contextKey) own = `triad:${triad.contextKey}`;
    else if (triad?.id) own = `triad:${triad.id}`;
    else if (index !== undefined) own = `index:${index}`;
    else own = 'default';
    return `${routeKey}|${own}`;
  };

  const createSlot = async (
    pw: PwModule,
    key: string,
    triad: IdentityTriad | undefined,
    index: number,
  ): Promise<AwkResult<Slot>> => {
    // The triad decides which console profile serves it; without a matching
    // route this is exactly the base `script.browser`.
    const routed = configForTriad(triad);
    if (!routed.ok) return routed;
    const gotConnector = getConnectorFor(pw, routed.value);
    if (!gotConnector.ok) return gotConnector;
    const connection = gotConnector.value;

    // Local `processIsolation` keeps one browser per slot. A remote browser is
    // necessarily shared: AWK cannot launch a second one across the wire.
    const ensured = await connection.connect({
      isolated: !connection.remote && config.processIsolation,
    });
    if (!ensured.ok) return ensured;
    const handle = ensured.value;
    const remote = handle.remote;

    // Remote identity is the remote browser's: no template overlay, no
    // fingerprint/NAT init scripts (those would fight a real Camoufox
    // fingerprint or the console's profile).
    const template = remote ? undefined : templateFor(triad);
    const opened = await connection.openContext(
      handle,
      remote ? buildRemoteContextOptions() : buildContextOptions(template),
    );
    if (!opened.ok) {
      if (handle.ownsBrowser) {
        try {
          await handle.browser.close();
        } catch {
          /* already gone */
        }
      }
      return opened;
    }
    const { context, ownsContext } = opened.value;
    try {
      // Never route the console's own profile context: its other pages belong to
      // the operator, and aborting their images/fonts is not AWK's call.
      if (blockResources.size > 0 && ownsContext) {
        await blockResourcesOn(context, blockResources);
      }
    } catch (thrown) {
      if (ownsContext) {
        try {
          await context.close();
        } catch {
          /* best effort */
        }
      }
      if (handle.ownsBrowser) {
        try {
          await handle.browser.close();
        } catch {
          /* already gone */
        }
      }
      return failFrom(thrown, 'SCRIPT_ERROR', { key, op: 'createSlot' });
    }
    const slot: Slot = {
      key,
      context,
      browser: handle.browser,
      ownsBrowser: handle.ownsBrowser,
      ownsContext,
      mode: handle.mode,
      pages: new Set(),
      lastUsedAt: now(),
      ...(triad?.id ? { triadId: triad.id } : {}),
      index,
      closing: false,
      pending: 0,
    };
    // `key` is the logical reuse key. When the slot with that key is at its page
    // cap, a new slot is opened with a derived map key: storing it under `key`
    // again would overwrite the full slot and orphan its context and pages.
    let storageKey = key;
    for (let n = 2; slots.has(storageKey); n += 1) storageKey = `${key}#${n}`;
    slots.set(storageKey, slot);
    pendingCreations.delete(key);
    return ok(slot);
  };

  // -------------------------------------------------------------------------
  // Slot lifecycle
  // -------------------------------------------------------------------------

  /**
   * Is the slot still backed by a connected browser? A context closed while its
   * browser stays alive is caught by the `newPage()` retry in `doAcquire`.
   */
  const slotAlive = (slot: Slot): boolean => {
    try {
      return slot.browser.isConnected() !== false;
    } catch {
      return false;
    }
  };

  const closeSlotResources = async (slot: Slot): Promise<void> => {
    if (slot.ownsContext) {
      try {
        await slot.context.close();
      } catch (thrown) {
        logger.debug('context close failed', { key: slot.key, error: String(thrown) });
      }
    }
    if (slot.ownsBrowser) {
      try {
        await slot.browser.close();
      } catch (thrown) {
        logger.debug('browser close failed', { key: slot.key, error: String(thrown) });
      }
    }
  };

  /** Remove a stale slot from bookkeeping and close what it owns (not awaited). */
  const retireSlot = (slot: Slot, reason: string): void => {
    if (slot.closing) return;
    slot.closing = true;
    for (const [key, candidate] of [...slots.entries()]) {
      if (candidate === slot) slots.delete(key);
    }
    for (const sessionId of [...slot.pages]) {
      const record = sessions.get(sessionId);
      sessions.delete(sessionId);
      slot.pages.delete(sessionId);
      // Best effort: the page is usually already gone with its browser.
      if (record) void record.session.close().catch(() => undefined);
    }
    void closeSlotResources(slot);
    logger.debug('stale slot dropped', { key: slot.key, reason });
  };

  const closeSlot = async (key: string): Promise<void> => {
    const slot = slots.get(key);
    if (!slot) return;
    slot.closing = true;
    slots.delete(key);
    await closeSlotResources(slot);
  };

  const slotHasRoom = (slot: Slot | undefined): slot is Slot =>
    slot !== undefined &&
    !slot.closing &&
    slot.pages.size + slot.pending < config.maxPagesPerContext;

  const findReusableSlot = (key: string): Slot | undefined => {
    // The map entry under the logical key is the common case (O(1)); overflow
    // slots created for a full key live under derived `key#n` entries.
    const primary = slots.get(key);
    if (primary !== undefined && primary.key === key && slotHasRoom(primary)) return primary;
    for (const slot of slots.values()) {
      if (slot === primary || slot.key !== key) continue;
      if (slotHasRoom(slot)) return slot;
    }
    return undefined;
  };

  /** Retire every slot whose browser or context is gone. */
  const pruneDeadSlots = (): void => {
    for (const slot of [...slots.values()]) {
      if (!slot.closing && !slotAlive(slot)) retireSlot(slot, 'browser is no longer connected');
    }
  };

  const reapIdle = async (): Promise<void> => {
    const cutoff = now() - config.idleMs;
    for (const [key, slot] of [...slots.entries()]) {
      // A selected-but-not-yet-registered acquire reserves the slot: closing it
      // now would make the in-flight `newPage()` fail.
      if (slot.pages.size > 0 || slot.pending > 0 || slot.lastUsedAt > cutoff || slot.closing) continue;
      await closeSlot(key);
    }
  };

  type SlotDecision =
    | { kind: 'slot'; slot: Slot }
    | { kind: 'wait'; promise: Promise<AwkResult<Slot>> }
    | { kind: 'full' };

  /**
   * Synchronous slot selection. No `await` may appear here: check-and-reserve has
   * to be atomic so two concurrent acquires cannot both observe an empty pool and
   * open two contexts for the same key (the second used to overwrite the first).
   */
  const decideSlot = (
    pw: PwModule,
    key: string,
    triad: IdentityTriad | undefined,
    index: number | undefined,
  ): SlotDecision => {
    const reserve = (slot: Slot): SlotDecision => {
      slot.pending += 1;
      slot.lastUsedAt = now();
      return { kind: 'slot', slot };
    };

    // Reuse a healthy slot for this key; a slot whose browser/context died
    // without a disconnected event is retired instead of handed out.
    for (;;) {
      const existing = findReusableSlot(key);
      if (existing === undefined) break;
      if (slotAlive(existing)) return reserve(existing);
      retireSlot(existing, 'browser is no longer connected');
    }

    const pending = pendingCreations.get(key);
    if (pending) return { kind: 'wait', promise: pending };

    if (!triad && index === undefined) {
      // An untriaded acquire may fill spare capacity of any healthy slot.
      for (const slot of [...slots.values()]) {
        if (slot.closing) continue;
        if (!slotAlive(slot)) {
          retireSlot(slot, 'browser is no longer connected');
          continue;
        }
        if (slotHasRoom(slot)) return reserve(slot);
      }
    }

    if (slots.size + pendingCreations.size >= config.maxContexts) {
      // Capacity may only look full because dead slots are still counted.
      pruneDeadSlots();
      if (slots.size + pendingCreations.size >= config.maxContexts) return { kind: 'full' };
    }

    tracePool(`createSlot start key=${key}`);
    const holder: { promise?: Promise<AwkResult<Slot>> } = {};
    const creation = (async (): Promise<AwkResult<Slot>> => {
      try {
        const created = await createSlot(pw, key, triad, index ?? slots.size);
        tracePool(`createSlot done ok=${created.ok}`);
        return created;
      } finally {
        if (pendingCreations.get(key) === holder.promise) pendingCreations.delete(key);
      }
    })();
    holder.promise = creation;
    pendingCreations.set(key, creation);
    return { kind: 'wait', promise: creation };
  };

  const selectSlot = async (
    pw: PwModule,
    key: string,
    triad: IdentityTriad | undefined,
    index: number | undefined,
  ): Promise<AwkResult<Slot>> => {
    let reaped = false;
    for (;;) {
      const decision = decideSlot(pw, key, triad, index);
      if (decision.kind === 'slot') return ok(decision.slot);
      if (decision.kind === 'wait') {
        const created = await decision.promise;
        if (!created.ok) return created;
        // Re-run the selection: the slot may have filled up while we waited, in
        // which case this caller needs a fresh (overflow) context, not an extra
        // page past `maxPagesPerContext`.
        continue;
      }
      if (reaped) {
        return fail('RATE_LIMITED', 'session pool is saturated', {
          retryable: true,
          retryAfterMs: 1_000,
          details: { maxContexts: config.maxContexts, active: slots.size },
        });
      }
      // Capacity is full: reap idle slots once and retry the selection.
      reaped = true;
      await reapIdle();
    }
  };

  const doAcquire = async (
    acquireOpts?: { triad?: IdentityTriad; index?: number },
  ): Promise<AwkResult<ScriptSession>> => {
    const loaded = await resolveModule();
    if (!loaded.ok) return loaded;

    const pw = loaded.value;
    const triad = acquireOpts?.triad;
    // Routing is decided before the slot key: two triads pointed at different
    // console profiles must not share a slot even though the base config is
    // the same.
    const routed = configForTriad(triad);
    if (!routed.ok) return routed;
    const key = slotKey(triad, acquireOpts?.index, browserKey(routed.value));
    const startedAt = now();

    for (let attempt = 0; ; attempt += 1) {
      const selected = await selectSlot(pw, key, triad, acquireOpts?.index);
      if (!selected.ok) return selected;
      const slot = selected.value;
      let page: PwPage | undefined;
      try {
        tracePool('newPage start');
        try {
          page = await slot.context.newPage();
        } catch (thrown) {
          // The browser may have died between selection and newPage (or the
          // context closed externally): retire the stale slot and retry once on
          // a fresh one before reporting the failure.
          if (attempt === 0 && !closed) {
            retireSlot(slot, 'newPage failed');
            continue;
          }
          throw thrown;
        }
        tracePool('newPage done');
        if (closed) {
          try { await page.close({ runBeforeUnload: false }); } catch { /* already gone */ }
          return fail('CANCELLED', 'session pool is closed');
        }
        if (slot.closing) {
          try { await page.close({ runBeforeUnload: false }); } catch { /* already gone */ }
          if (attempt === 0) continue;
          return fail('BROWSER_DISCONNECTED', 'the browser was closed while the page was being created', {
            retryable: true,
          });
        }
        // Redirect chains, clicks and subresources never pass through
        // `basic.goto()`, so the policy has to live at the request layer too.
        tracePool('route guard start');
        await installPageRouteGuard(page, {
          ...(opts.allowUrl ? { allowUrl: opts.allowUrl } : {}),
          ...(opts.navigationPolicy ? { policy: opts.navigationPolicy } : {}),
        });
        tracePool('route guard done');
        const diagnostics = createDiagnostics();
        diagnostics.attach(page);
        const sessionId = nextId('script');

        const session = createPlaywrightSession({
          id: sessionId,
          page,
          context: slot.context,
          browser: slot.browser,
          diagnostics,
          ...(opts.trace ? { trace: opts.trace } : {}),
          ...(humanizeOverrides ? { humanize: humanizeOverrides } : {}),
          ...(opts.allowUrl ? { allowUrl: opts.allowUrl } : {}),
          ...(opts.navigationPolicy ? { navigationPolicy: opts.navigationPolicy } : {}),
          ...(slot.mode !== 'local' ? { remote: true } : {}),
          onClose: async () => {
            slot.pages.delete(sessionId);
            slot.lastUsedAt = now();
            sessions.delete(sessionId);
          },
        });

        slot.pages.add(sessionId);
        slot.lastUsedAt = now();
        sessions.set(sessionId, {
          session,
          slot,
          createdAt: now(),
          lastUsedAt: now(),
        });
        ensureReaper();

        logger.debug('session acquired', {
          sessionId,
          slot: slot.key,
          pages: slot.pages.size,
          ms: now() - startedAt,
        });
        return ok(session as ScriptSession);
      } catch (thrown) {
        // Never leak a page that was opened but whose session was never handed out.
        if (page) {
          try {
            if (!page.isClosed()) await page.close({ runBeforeUnload: false });
          } catch {
            /* already gone */
          }
        }
        if (closed) return fail('CANCELLED', 'session pool is closed');
        return failFrom(thrown, 'SCRIPT_ERROR', { key, op: 'acquire' });
      } finally {
        slot.pending = Math.max(0, slot.pending - 1);
      }
    }
  };

  const ensureReaper = (): void => {
    if (reapTimer || config.idleMs <= 0) return;
    // Reap at most every 30s, never more often than the idle window.
    const interval = Math.max(5_000, Math.min(30_000, Math.floor(config.idleMs / 2)));
    reapTimer = setInterval(() => {
      void reapIdle();
    }, interval);
    // Do not keep the Node process alive just for reaping.
    (reapTimer as { unref?: () => void }).unref?.();
  };

  const pool: ISessionPool = {
    async acquire(acquireOpts?: { triad?: IdentityTriad; index?: number }): Promise<AwkResult<ScriptSession>> {
      if (closed) return fail('CANCELLED', 'session pool is closed');
      const tracked = doAcquire(acquireOpts);
      inFlightAcquires.add(tracked);
      try {
        return await tracked;
      } finally {
        inFlightAcquires.delete(tracked);
      }
    },

    async release(sessionId: string): Promise<void> {
      const record = sessions.get(sessionId);
      if (!record) return;
      sessions.delete(sessionId);
      record.slot.pages.delete(sessionId);
      record.slot.lastUsedAt = now();
      try {
        await record.session.close();
      } catch (thrown) {
        logger.debug('session release failed', { sessionId, error: String(thrown) });
      }
    },

    stats(): SessionPoolStats {
      let pages = 0;
      let idle = 0;
      for (const slot of slots.values()) {
        pages += slot.pages.size;
        if (slot.pages.size === 0) idle++;
      }
      const stats: SessionPoolStats = { contexts: slots.size, pages, idle };
      // Non-enumerable as documented on `SessionPoolStats`: the contract shape is
      // `{ contexts, pages, idle }`, and a remote run still gets the mode for logs
      // and `toMatchObject` diagnostics without changing that default shape.
      if (browserConfig.mode !== 'local') {
        Object.defineProperty(stats, 'browserMode', {
          value: browserConfig.mode,
          enumerable: false,
        });
      }
      return stats;
    },

    /**
     * Per-connector snapshot, so an operator can answer "which endpoint did this
     * run actually use, is it still connected, and how many launches/reconnects
     * did it take?" without turning on `AWK_DEBUG_BROWSER` first. One entry per
     * `mode|endpoint|profile` key, i.e. one per console a routed pool talks to.
     */
    browserDiagnostics(): SessionPoolBrowserDiagnostics[] {
      return [...connectors.values()].map((connector) => connector.diagnostics);
    },

    close(): Promise<void> {
      if (!closingPromise) closingPromise = doClose();
      return closingPromise;
    },
  };

  async function doClose(): Promise<void> {
    closed = true;
    if (reapTimer) {
      clearInterval(reapTimer);
      reapTimer = undefined;
    }
    // Acquires already in flight settle first: they either register a session
    // (torn down just below) or observe `closed` and release the page they
    // opened. Tearing slots/connectors down underneath them leaked pages.
    while (inFlightAcquires.size > 0) {
      await Promise.allSettled([...inFlightAcquires]);
    }
    for (const record of [...sessions.values()]) {
      try {
        await record.session.close();
      } catch {
        /* best effort */
      }
      record.slot.pages.delete(record.session.id);
    }
    sessions.clear();
    for (const key of [...slots.keys()]) {
      await closeSlot(key);
    }
    // The connectors own the browser-level lifecycle: a local browser is
    // closed, a remote one is only disconnected. With routes there may be
    // several (one per console profile), so every one is released.
    for (const [key, active] of [...connectors.entries()]) {
      try {
        await active.dispose();
      } catch (thrown) {
        logger.debug('browser connector dispose failed', { key, error: String(thrown) });
      }
    }
    connectors.clear();
    connectorFailures.clear();
    routeCache.clear();
    // Give in-flight Playwright teardown a tick to settle.
    await sleep(0);
    logger.debug('session pool closed');
  }

  // Non-contract, structurally-detected capability used by the workflow engine.
  const withHumanize = pool as ISessionPool & HumanizeAwarePool;
  withHumanize.setHumanize = (partial: Partial<HumanizeConfig>): void => {
    humanizeOverrides = { ...(humanizeOverrides ?? {}), ...partial };
  };
  Object.defineProperty(withHumanize, 'humanize', {
    enumerable: false,
    get: () => humanizeOverrides ?? {},
  });

  return withHumanize;
}

/** Abort image/font/media requests at the context level. */
async function blockResourcesOn(
  context: PwBrowserContext,
  blocked: Set<string>,
): Promise<void> {
  await context.route('**/*', async (route) => {
    try {
      const type = route.request().resourceType();
      if (blocked.has(type)) {
        await route.abort('blockedbyclient');
        return;
      }
      // `fallback()` keeps the remaining chain (none after this in practice, but
      // future context routes) and finally the network reachable.
      await passThrough(route);
    } catch {
      /* page or route closed mid-flight */
    }
  });
}

/** Convenience helper for callers that only need a one-shot context. */
export async function acquirePage(
  pool: ISessionPool,
  opts?: { triad?: IdentityTriad; index?: number },
): Promise<AwkResult<{ session: ScriptSession; page: PwPage }>> {
  const acquired = await pool.acquire(opts);
  if (!acquired.ok) return acquired;
  return ok({ session: acquired.value, page: acquired.value.basic.page as PwPage });
}

export { notImplementedError };
