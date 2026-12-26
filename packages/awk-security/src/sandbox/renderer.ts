/**
 * @awk/security — sandboxed Playwright renderer.
 *
 * The renderer is deliberately **lazy**: Playwright is a heavy optional peer, so
 * it is imported on first `createSession()` and never at module load. A missing
 * installation is a normal, expected state and yields `NOT_IMPLEMENTED` — the
 * package still type-checks, tests and ships without the dependency.
 *
 * A session is a browser + context pair launched from {@link buildLaunchPlan}:
 *
 *  - `launchArgs` / `env` come from the plan, so `--no-sandbox` can never appear
 *    unless the caller explicitly set `chromiumSandbox: false`;
 *  - every script from {@link buildSandboxInitScripts} is registered with
 *    `context.addInitScript`, i.e. before any page script runs;
 *  - a single context-level route handler enforces the domain allow-list and the
 *    `maxOutputBytes` budget: a response whose `Content-Length` would exceed the
 *    remaining budget is aborted, and once the budget is exhausted every further
 *    request is aborted too;
 *  - `maxPages` is enforced by watching the context's `page` event and closing
 *    the oldest page when the limit is exceeded;
 *  - `timeoutMs` starts at session creation and closes the session when it
 *    elapses, so a page that never settles cannot pin a browser forever.
 *
 * All failures cross the public boundary as `AwkResult`, never as exceptions
 * (CONTRACT.md §1.3).
 */

import { randomUUID } from 'node:crypto';
import { err, ok, toAwkError, type AwkResult } from '@awk/core';
import { domainMatches } from '@awk/core';
import { detectCapabilities } from './capabilities.js';
import { buildSandboxInitScripts } from './init-scripts.js';
import {
  buildLaunchPlan,
  normaliseSandboxConfig,
  planSandbox,
  type SandboxConfigInput,
} from './launch-plan.js';
import type {
  ISandboxRenderer,
  SandboxCapabilities,
  SandboxConfig,
  SandboxLaunchPlan,
  SandboxSession,
} from './types.js';

// ---------------------------------------------------------------------------
// Minimal structural view of Playwright (no dependency on its typings).
// ---------------------------------------------------------------------------

interface PwResponseLike {
  headers(): Record<string, string>;
}

interface PwRequestLike {
  url(): string;
  resourceType?(): string;
}

interface PwRouteLike {
  request(): PwRequestLike;
  fetch(): Promise<PwResponseLike>;
  fulfill(options: { response: PwResponseLike }): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}

interface PwPageLike {
  on(event: string, handler: (...args: unknown[]) => void): unknown;
  close(): Promise<void>;
}

interface PwContextLike {
  addInitScript(script: string): Promise<unknown>;
  newPage(): Promise<PwPageLike>;
  route(url: string, handler: (route: PwRouteLike) => Promise<void> | void): Promise<unknown>;
  on(event: string, handler: (...args: unknown[]) => void): unknown;
  close(): Promise<void>;
  setDefaultTimeout?(ms: number): void;
}

interface PwBrowserLike {
  newContext(options: Record<string, unknown>): Promise<PwContextLike>;
  close(): Promise<void>;
}

interface PwChromiumLike {
  launch(options: Record<string, unknown>): Promise<PwBrowserLike>;
}

interface PwModuleLike {
  /** Verified by {@link isPlaywrightModule} before any use. */
  chromium: PwChromiumLike;
}

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

/** Injectable seams (tests / alternate Playwright builds). */
export interface SandboxRendererDeps {
  /** Override capability detection (defaults to `process.platform`). */
  capabilities?: SandboxCapabilities;
  /** Override module loading; must resolve the Playwright module namespace. */
  loadPlaywright?: () => Promise<unknown>;
}

/** Session handle with the internal telemetry used by tests and diagnostics. */
export interface SandboxSessionInternal extends SandboxSession {
  /** Total response bytes charged against `limits.maxOutputBytes`. */
  bytesUsed(): number;
  /** Number of live pages currently attached to the context. */
  pageCount(): number;
  /** Whether the session is closed (timeout, explicit close, or failure). */
  readonly closed: boolean;
  /** Set when the session was auto-closed by `timeoutMs`. */
  readonly timedOut: boolean;
}

/**
 * Renderer with its resolved capabilities exposed for callers.
 *
 * The two methods are re-declared with the wider {@link SandboxConfigInput}
 * parameter (partial `limits` allowed) and narrower return types. This stays
 * assignable to the frozen `ISandboxRenderer` contract, which asks for
 * `Partial<SandboxConfig>`.
 */
export interface SandboxRendererInternal extends ISandboxRenderer {
  readonly caps: SandboxCapabilities;
  plan(config?: SandboxConfigInput): AwkResult<SandboxLaunchPlan>;
  createSession(config?: SandboxConfigInput): Promise<AwkResult<SandboxSessionInternal>>;
}

/** Thrown internally when the loader cannot find Playwright. */
class PlaywrightMissingError extends Error {
  override readonly name = 'PlaywrightMissingError';
}

/**
 * Default loader. The specifier is held in a variable so bundlers/TypeScript do
 * not attempt to resolve the optional dependency at build time.
 */
async function defaultLoadPlaywright(): Promise<unknown> {
  const specifier = 'playwright';
  return await import(specifier);
}

function isMissingModuleError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: unknown }).code;
  return (
    code === 'ERR_MODULE_NOT_FOUND' ||
    code === 'MODULE_NOT_FOUND' ||
    /cannot find (?:module|package)/i.test(e.message) ||
    /failed to resolve module specifier/i.test(e.message) ||
    // Vite/Vitest rewrites dynamic imports and reports a different message.
    /failed to load url .*does the file exist/i.test(e.message)
  );
}

/** Whether Playwright can be imported in this environment (never throws). */
export async function isPlaywrightAvailable(loader?: () => Promise<unknown>): Promise<boolean> {
  try {
    const mod = await (loader ?? defaultLoadPlaywright)();
    return isPlaywrightModule(mod);
  } catch {
    return false;
  }
}

function isPlaywrightModule(mod: unknown): mod is PwModuleLike {
  if (typeof mod !== 'object' || mod === null) return false;
  const chromium = (mod as PwModuleLike).chromium;
  return typeof chromium === 'object' && chromium !== null && typeof chromium.launch === 'function';
}

/**
 * Byte budget shared by every response in a session.
 *
 * Charging is all-or-nothing: a response that would cross the cap is refused
 * *before* it is fulfilled, and the exhausted state is sticky so later requests
 * fail fast instead of repeatedly fetching just under the limit.
 */
export class OutputBudget {
  private used = 0;
  private exhausted = false;

  constructor(readonly maxBytes: number) {}

  get usedBytes(): number {
    return this.used;
  }

  get isExhausted(): boolean {
    return this.exhausted;
  }

  /** Try to charge `bytes`; returns `false` (and stays exhausted) on overflow. */
  charge(bytes: number): boolean {
    if (this.exhausted) return false;
    if (!Number.isFinite(bytes) || bytes < 0) return false;
    if (this.used + bytes > this.maxBytes) {
      this.exhausted = true;
      return false;
    }
    this.used += bytes;
    return true;
  }
}

/** Request filter shared with the route handler (exported for unit tests). */
export function isRequestAllowed(url: string, allowedDomains: string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (allowedDomains.length === 0) return true;
  const host = parsed.hostname.toLowerCase();
  // `domainMatches` gives the same semantics as the SSRF allow-list: a bare
  // domain also covers its subdomains, `*.example.com` covers them explicitly.
  return allowedDomains.some((pattern) => {
    const p = pattern.trim().toLowerCase();
    return p.length > 0 && domainMatches(host, p);
  });
}

/** `Content-Length` may be absent or malformed; only a finite value is charged. */
export function contentLengthOf(headers: Record<string, string>): number {
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() === 'content-length') {
      const n = Number.parseInt(v, 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    }
  }
  return 0;
}

/**
 * Create a sandbox renderer.
 *
 * Nothing is launched and Playwright is not imported until `createSession()` is
 * called, so constructing a renderer is free.
 */
export function createSandboxRenderer(deps: SandboxRendererDeps = {}): SandboxRendererInternal {
  const caps = deps.capabilities ?? detectCapabilities();
  const loadPlaywright = deps.loadPlaywright ?? defaultLoadPlaywright;

  const sessions = new Set<SandboxSessionInternal>();
  let closed = false;

  function plan(config?: SandboxConfigInput): AwkResult<SandboxLaunchPlan> {
    return planSandbox(config, caps);
  }

  async function createSession(config?: SandboxConfigInput): Promise<AwkResult<SandboxSessionInternal>> {
    if (closed) {
      return err('CANCELLED', 'Sandbox renderer is closed', { details: { renderer: 'closed' } });
    }

    const normalised = normaliseSandboxConfig(config);
    if (!normalised.ok) return normalised;

    const cfg = normalised.value;
    const launchPlan = buildLaunchPlan(cfg, caps);
    const initScripts = buildSandboxInitScripts(cfg);

    let mod: unknown;
    try {
      mod = await loadPlaywright();
    } catch (e) {
      if (isMissingModuleError(e)) {
        return err('NOT_IMPLEMENTED', 'Playwright is not installed; sandbox rendering is unavailable', {
          details: { hint: 'install `playwright` in the host application', cause: 'PLAYWRIGHT_MISSING' },
          cause: e,
        });
      }
      const awkErr = toAwkError(e, 'RENDER_FAILED');
      return err(awkErr.code, awkErr.message, { details: awkErr.details, cause: awkErr.cause });
    }

    if (!isPlaywrightModule(mod)) {
      return err('NOT_IMPLEMENTED', 'Playwright module loaded but chromium.launch is unavailable', {
        details: { cause: 'PLAYWRIGHT_INCOMPATIBLE' },
      });
    }

    // Bind after the guard so the launch below cannot see `chromium` as optional.
    const chromium: PwChromiumLike = mod.chromium;

    let browser: PwBrowserLike | undefined;
    let context: PwContextLike | undefined;
    let closedFlag = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new OutputBudget(cfg.limits.maxOutputBytes);
    const pages: PwPageLike[] = [];

    const id = randomUUID();

    async function closeSession(): Promise<void> {
      if (closedFlag) return;
      closedFlag = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      try {
        if (context) await context.close();
      } catch {
        /* best effort */
      }
      try {
        if (browser) await browser.close();
      } catch {
        /* best effort */
      }
      sessions.delete(session);
    }

    const session: SandboxSessionInternal = {
      id,
      config: cfg,
      initScripts,
      bytesUsed: () => budget.usedBytes,
      pageCount: () => pages.length,
      get closed() {
        return closedFlag;
      },
      get timedOut() {
        return timedOut;
      },
      close: closeSession,
    };

    try {
      browser = await chromium.launch({
        headless: true,
        args: [...launchPlan.launchArgs],
        env: { ...process.env, ...launchPlan.env } as Record<string, string>,
        // Chromium's own sandbox is controlled by argv (`--no-sandbox`), never
        // by a convenience option that could silently disable it.
      });

      context = await browser.newContext({
        // No storage / no downloads / no permissions by default.
        acceptDownloads: false,
        serviceWorkers: 'block',
        permissions: [],
        javaScriptEnabled: true,
        bypassCSP: false,
        ignoreHTTPSErrors: false,
      });

      for (const script of initScripts) {
        await context.addInitScript(script);
      }

      // --- network: allow-list + byte budget --------------------------------
      await context.route('**/*', async (route: PwRouteLike) => {
        const requestUrl = route.request().url();

        if (!isRequestAllowed(requestUrl, cfg.allowedDomains)) {
          await route.abort('blockedbyclient');
          return;
        }

        if (budget.isExhausted) {
          await route.abort('blockedbyclient');
          return;
        }

        let response: PwResponseLike;
        try {
          response = await route.fetch();
        } catch {
          // Let Playwright report the transport failure to the page.
          await route.abort('failed');
          return;
        }

        const declared = contentLengthOf(response.headers());
        if (!budget.charge(declared)) {
          await route.abort('blockedbyclient');
          return;
        }

        await route.fulfill({ response });
      });

      // --- maxPages: close the oldest page when the cap is exceeded ---------
      context.on('page', (...args: unknown[]) => {
        const page = args[0] as PwPageLike | undefined;
        if (!page || typeof page.close !== 'function') return;
        pages.push(page);
        while (pages.length > cfg.maxPages) {
          const oldest = pages.shift();
          if (oldest) void oldest.close().catch(() => undefined);
        }
      });

      context.setDefaultTimeout?.(cfg.timeoutMs);

      // --- timeout: auto-close the whole session ---------------------------
      timer = setTimeout(() => {
        timedOut = true;
        void closeSession();
      }, cfg.timeoutMs);
      // Do not keep the Node event loop alive just for the sandbox timer.
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        try {
          (timer as { unref: () => void }).unref();
        } catch {
          /* ignore */
        }
      }

      sessions.add(session);
      return ok(session);
    } catch (e) {
      // Roll back a partially created session before reporting the failure.
      await closeSession().catch(() => undefined);
      const awkErr = toAwkError(e, 'RENDER_FAILED');
      return err(awkErr.code, awkErr.message, { details: awkErr.details, cause: awkErr.cause });
    }
  }

  return {
    caps,
    capabilities: () => ({ ...caps }),
    plan,
    createSession,
    async close(): Promise<void> {
      closed = true;
      const all = [...sessions];
      sessions.clear();
      await Promise.all(all.map((s) => s.close().catch(() => undefined)));
    },
  };
}
