/**
 * Tier 2 — `CdpApi`.
 *
 * A thin, typed wrapper around a `CDPSession` plus the handful of high-value
 * operations that need raw protocol access (headers, request interception,
 * response bodies, cookies). Everything degrades to an `AwkResult` error when
 * the underlying page/context is gone or the browser is not Chromium.
 */

import { ok } from '@awk/core';
import type { AwkResult } from '@awk/core';
import type { CdpApi, CdpInterceptDecision, CdpRequestInfo } from '../types.js';
import type { ITraceRecorder } from '../types.js';
import type { PwBrowserContext, PwCdpSession, PwPage } from '../pw/types.js';
import { passThrough } from '../pw/types.js';
import { fail, failFrom } from '../errors.js';

export interface CdpApiOptions {
  id: string;
  page: PwPage;
  /** Lazily resolved CDP session (Chromium only). */
  session: () => Promise<PwCdpSession>;
  context?: () => PwBrowserContext | undefined;
  trace?: ITraceRecorder;
  /** Optional guard applied to every navigation-ish URL before it is allowed. */
  allowUrl?: (url: string) => Promise<boolean> | boolean;
  /**
   * The page lives in a remote browser's context (fingerprint console profile or
   * Camoufox). Cookie reads/writes are refused there: the context is the
   * operator's, so `getCookies` would disclose their real sessions and
   * `setCookies` would mutate them.
   */
  remote?: boolean;
}

/**
 * CDP commands that navigate or replace a document.
 *
 * `cdp.send` is the expert escape hatch, but these particular commands bypass
 * `page.goto` entirely — and with it the URL policy (scheme, loopback,
 * metadata, LAN). A model-authored script could otherwise `Page.navigate` to
 * `file:///…` and read it back through `page.text()`. Everything else stays
 * available; only document-level navigation is routed through the guarded API.
 */
const NAVIGATION_CDP_METHODS = new Set([
  'Page.navigate',
  'Page.navigateToHistoryEntry',
  'Page.setDocumentContent',
  'Page.setDocumentBackground',
  'Target.createTarget',
  'Target.createBrowserContext',
]);

export function createCdpApi(options: CdpApiOptions): CdpApi {
  const { id, page, session, trace } = options;

  const record = (name: string, data?: unknown, durationMs?: number): void => {
    trace?.record({
      kind: 'action',
      name: `cdp.${name}`,
      ...(data !== undefined ? { data } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
  };

  const act = async <T>(
    name: string,
    fn: () => Promise<T>,
    data?: Record<string, unknown>,
  ): Promise<AwkResult<T>> => {
    const startedAt = Date.now();
    try {
      const value = await fn();
      record(name, data, Date.now() - startedAt);
      return ok(value);
    } catch (thrown) {
      const failure = failFrom(thrown, 'SCRIPT_ERROR', { session: id, op: `cdp.${name}` });
      trace?.record({ kind: 'error', name: `cdp.${name}`, data: failure.error });
      return failure;
    }
  };

  const requireSession = async (): Promise<PwCdpSession> => {
    try {
      return await session();
    } catch (thrown) {
      throw new CdpUnavailable(thrown);
    }
  };

  const requireContext = (): PwBrowserContext => {
    const ctx = options.context?.();
    if (!ctx) throw new Error('browser context is not available');
    return ctx;
  };

  return {
    async send<T = unknown>(
      domain: string,
      method: string,
      params?: Record<string, unknown>,
    ): Promise<AwkResult<T>> {
      return act(
        'send',
        async () => {
          const cdp = await requireSession();
          const fullMethod = method.includes('.') ? method : `${domain}.${method}`;
          if (NAVIGATION_CDP_METHODS.has(fullMethod)) {
            // Navigation must go through `page.goto`, which applies the URL
            // policy; this command would silently bypass it.
            throw Object.assign(
              new Error(`cdp.send("${fullMethod}") is not available: use page.goto so the URL policy applies`),
              { code: 'NOT_IMPLEMENTED' },
            );
          }
          return (await cdp.send(fullMethod, params)) as T;
        },
        { domain, method },
      );
    },

    async setExtraHeaders(headers: Record<string, string>): Promise<AwkResult<void>> {
      return act(
        'setExtraHeaders',
        async () => {
          const ctx = options.context?.();
          if (ctx) {
            await ctx.setExtraHTTPHeaders(headers);
            return;
          }
          await page.setExtraHTTPHeaders(headers);
        },
        { keys: Object.keys(headers) },
      );
    },

    async blockUrls(patterns: string[]): Promise<AwkResult<void>> {
      return act(
        'blockUrls',
        async () => {
          const matchers = patterns
            .map(compilePattern)
            .filter((m): m is RegExp => m !== undefined);
          if (matchers.length === 0) return;
          await page.route(
            (url) => matchers.some((m) => m.test(url.href)),
            (route) => {
              void route.abort('blockedbyclient').catch(() => undefined);
            },
          );
        },
        { patterns },
      );
    },

    async interceptRequests(
      handler: (req: CdpRequestInfo) => Promise<CdpInterceptDecision>,
    ): Promise<AwkResult<void>> {
      return act('interceptRequests', async () => {
        await page.route('**/*', async (route) => {
          const request = route.request();
          const info: CdpRequestInfo = {
            url: request.url(),
            method: request.method(),
            headers: request.headers(),
          };
          try {
            if (options.allowUrl && !(await options.allowUrl(info.url))) {
              await route.abort('blockedbyclient');
              return;
            }
            const decision = await handler(info);
            if (decision.action === 'abort') {
              await route.abort('blockedbyclient');
            } else if (decision.action === 'fulfill') {
              await route.fulfill({
                status: decision.status ?? 200,
                body: decision.body ?? '',
                headers: { 'content-type': 'text/plain; charset=utf-8' },
              });
            } else {
              // Defer to later handlers: the navigation guard and the pool's
              // resource blocker still have to judge a request this handler
              // chose not to modify.
              await passThrough(route);
            }
          } catch {
            // Never leave a route hanging: an unanswered route blocks the page.
            try {
              await route.abort('failed');
            } catch {
              /* page closed */
            }
          }
        });
      });
    },

    async getResponseBody(requestId: string): Promise<AwkResult<string>> {
      return act('getResponseBody', async () => {
        const cdp = await requireSession();
        const result = (await cdp.send('Network.getResponseBody', {
          requestId,
        })) as { body?: string; base64Encoded?: boolean };
        const body = result?.body ?? '';
        return result?.base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
      }, { requestId });
    },

    async setCookies(cookies: Array<Record<string, unknown>>): Promise<AwkResult<void>> {
      if (options.remote === true) return cookieAccessDenied();
      return act(
        'setCookies',
        async () => {
          const ctx = requireContext();
          await ctx.addCookies(cookies);
        },
        { count: cookies.length },
      );
    },

    async getCookies(urls?: string[]): Promise<AwkResult<Array<Record<string, unknown>>>> {
      if (options.remote === true) return cookieAccessDenied();
      return act(
        'getCookies',
        async () => {
          const ctx = requireContext();
          return (await ctx.cookies(urls)) as Array<Record<string, unknown>>;
        },
        { urls },
      );
    },
  };
}

class CdpUnavailable extends Error {
  constructor(cause: unknown) {
    super(
      'CDP session unavailable (Chromium-only feature, or the page has been closed)',
    );
    this.name = 'CdpUnavailable';
    (this as { cause?: unknown }).cause = cause;
  }
}

function compilePattern(pattern: string): RegExp | undefined {
  if (!pattern) return undefined;
  try {
    if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
      const lastSlash = pattern.lastIndexOf('/');
      return new RegExp(pattern.slice(1, lastSlash), pattern.slice(lastSlash + 1));
    }
    // Treat `*` as a glob wildcard.
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(escaped, 'i');
  } catch {
    return undefined;
  }
}

/** Guard used by callers that need a hard error instead of a Result. */
export function cdpNotAvailable(): AwkResult<never> {
  return fail('NOT_IMPLEMENTED', 'CDP is only available on Chromium-based browsers');
}

/**
 * Cookie access on a remote browser is refused: the context is the operator's
 * console profile. Reading would disclose their real sessions to the model;
 * writing would corrupt them. Everything else on `cdp` still works.
 */
export function cookieAccessDenied(): AwkResult<never> {
  return fail(
    'NOT_IMPLEMENTED',
    'cdp cookie access is disabled for a remote browser: the context belongs to the ' +
      "operator's console profile, not to AWK. Read cookies from AWK's own page with " +
      'page.evaluate("document.cookie"), or use the console tooling directly.',
    { details: { browser: true, remote: true } },
  );
}
