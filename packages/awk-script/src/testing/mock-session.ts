/**
 * Mock `ScriptSession` for offline tests and dry runs.
 *
 * This is a first-class deliverable, not just test scaffolding: it lets the
 * workflow engine be exercised end-to-end (goto → click → finish, self-healing,
 * aborts) with zero browser binaries, and it gives downstream packages a way to
 * unit-test their integration with `@awk/script`.
 */

import { ok } from '@awk/core';
import type { AwkResult } from '@awk/core';
import type {
  BasicApi,
  CdpApi,
  ExpertApi,
  PageSnapshot,
  ScriptSession,
  TypingOptions,
  WaitUntil,
} from '../types.js';
import { fail } from '../errors.js';
import type { ExpertExposableSession } from '../api/session.js';
import type { PwCdpSession } from '../pw/types.js';

/**
 * Mock `CDPSession` for offline tests.
 *
 * Mirrors the real Playwright surface this package uses — `send` / `detach` plus
 * the `on` / `off` event pair that worker-realm injection relies on — and
 * records every command so a test can assert on the protocol traffic without a
 * browser. Events are delivered by the test through `emit`, so a
 * `Target.attachedToTarget` can be simulated deterministically.
 */
export interface MockCdpSession extends PwCdpSession {
  /** Ordered command log (`Target.setAutoAttach`, `Page.enable`, …). */
  readonly commands: Array<{ method: string; params?: Record<string, unknown> }>;
  /** True once `detach()` has been called. */
  readonly detached: boolean;
  /** Deliver a CDP event to every listener registered for `event`. */
  emit(event: string, payload?: unknown): void;
}

export function createMockCdpSession(): MockCdpSession {
  const commands: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const listeners = new Map<string, Array<(...args: never[]) => void>>();
  let detached = false;

  return {
    async send(method: string, params?: Record<string, unknown>): Promise<unknown> {
      commands.push(params === undefined ? { method } : { method, params });
      return {};
    },
    async detach(): Promise<void> {
      detached = true;
    },
    // `PwCdpSession` types listeners as `(...args: never[])` to stay assignable
    // from Playwright's EventEmitter overloads; the mock narrows at call time.
    on(event: string, listener: (...args: never[]) => void): void {
      const existing = listeners.get(event);
      if (existing) existing.push(listener);
      else listeners.set(event, [listener]);
    },
    off(event: string, listener: (...args: never[]) => void): void {
      const existing = listeners.get(event);
      if (!existing) return;
      const next = existing.filter((l) => l !== listener);
      if (next.length > 0) listeners.set(event, next);
      else listeners.delete(event);
    },
    emit(event: string, payload?: unknown): void {
      for (const listener of [...(listeners.get(event) ?? [])]) {
        (listener as (...args: unknown[]) => void)(payload);
      }
    },
    get commands() {
      return commands;
    },
    get detached() {
      return detached;
    },
  };
}

export interface MockPageOptions {
  url?: string;
  title?: string;
  text?: string;
  interactive?: PageSnapshot['interactive'];
  consoleErrors?: string[];
  networkFailures?: PageSnapshot['networkFailures'];
}

export interface MockSessionOptions {
  id?: string;
  /** Initial page state. */
  page?: MockPageOptions;
  /**
   * Selectors that always fail, with the error code to return.
   * e.g. `{ '#old': 'SELECTOR_NOT_FOUND' }`
   */
  brokenSelectors?: Record<string, 'SELECTOR_NOT_FOUND' | 'TIMEOUT'>;
  /** Record every call, in order (`goto:https://…`, `click:#x`, …). */
  log?: string[];
  /** Start with the expert tier already unlocked. */
  expertExposed?: boolean;
}

export interface MockSession extends ScriptSession, ExpertExposableSession {
  /** Ordered call log — handy for assertions. */
  readonly calls: string[];
  /** Current synthetic page state (mutated by goto/click/fill). */
  readonly state: Required<MockPageOptions>;
  /** Simulate a page whose selectors all break. */
  breakSelector(selector: string, code?: 'SELECTOR_NOT_FOUND' | 'TIMEOUT'): void;
  /** Simulate fixing a selector. */
  fixSelector(selector: string): void;
}

export function createMockSession(options: MockSessionOptions = {}): MockSession {
  const calls: string[] = options.log ?? [];
  const state: Required<MockPageOptions> = {
    url: options.page?.url ?? 'about:blank',
    title: options.page?.title ?? '',
    text: options.page?.text ?? '',
    interactive: options.page?.interactive ?? [],
    consoleErrors: options.page?.consoleErrors ?? [],
    networkFailures: options.page?.networkFailures ?? [],
  };
  const broken = new Map<string, 'SELECTOR_NOT_FOUND' | 'TIMEOUT'>(
    Object.entries(options.brokenSelectors ?? {}),
  );
  let expertExposed = options.expertExposed ?? false;
  let closed = false;

  const checkSelector = (selector: string): AwkResult<never> | undefined => {
    const code = broken.get(selector);
    if (!code) return undefined;
    return fail(code, `selector not found: ${selector}`, {
      details: { selector },
    }) as AwkResult<never>;
  };

  const snapshot = (): PageSnapshot => ({
    url: state.url,
    title: state.title,
    text: state.text,
    interactive: [...state.interactive],
    consoleErrors: [...state.consoleErrors],
    networkFailures: [...state.networkFailures],
  });

  const basic: BasicApi = {
    page: { mock: true },

    async goto(url: string, opts?: { waitUntil?: WaitUntil; timeoutMs?: number }) {
      calls.push(`goto:${url}`);
      if (closed) return fail('CANCELLED', 'session closed');
      state.url = url;
      state.title = `Mock page ${url}`;
      if (state.text === '') state.text = `content of ${url}`;
      if (opts?.waitUntil) calls.push(`goto.waitUntil:${opts.waitUntil}`);
      return ok(undefined);
    },

    async title() {
      calls.push('title');
      return ok(state.title);
    },

    async url() {
      calls.push('url');
      return ok(state.url);
    },

    async bodyText(opts?: { maxChars?: number }) {
      calls.push('bodyText');
      return ok(state.text.slice(0, opts?.maxChars ?? 8_000));
    },

    async click(selector: string) {
      calls.push(`click:${selector}`);
      const miss = checkSelector(selector);
      if (miss) return miss;
      return ok(undefined);
    },

    async fill(selector: string, value: string, opts?: TypingOptions) {
      calls.push(`fill:${selector}:${value}`);
      const miss = checkSelector(selector);
      if (miss) return miss;
      if (opts?.clearFirst) calls.push(`fill.clear:${selector}`);
      return ok(undefined);
    },

    async type(selector: string, value: string, opts?: TypingOptions) {
      calls.push(`type:${selector}:${value}`);
      const miss = checkSelector(selector);
      if (miss) return miss;
      if (opts?.humanize) calls.push('type.humanized');
      return ok(undefined);
    },

    async press(key: string, opts?: { selector?: string }) {
      calls.push(opts?.selector ? `press:${opts.selector}:${key}` : `press:${key}`);
      return ok(undefined);
    },

    async hover(selector: string) {
      calls.push(`hover:${selector}`);
      const miss = checkSelector(selector);
      if (miss) return miss;
      return ok(undefined);
    },

    async scroll(opts?: { to?: 'top' | 'bottom' | number; selector?: string }) {
      calls.push(`scroll:${String(opts?.to ?? 'bottom')}`);
      return ok(undefined);
    },

    async waitFor(
      selector: string,
      opts?: { state?: 'attached' | 'visible' | 'hidden'; timeoutMs?: number },
    ) {
      calls.push(`waitFor:${selector}`);
      const miss = checkSelector(selector);
      if (miss) return miss;
      if (opts?.state) calls.push(`waitFor.state:${opts.state}`);
      return ok(undefined);
    },

    async text(selector: string) {
      calls.push(`text:${selector}`);
      const miss = checkSelector(selector);
      if (miss) return miss;
      return ok(`text of ${selector}`);
    },

    async html(selector?: string) {
      calls.push(`html:${selector ?? '(page)'}`);
      return ok(`<html><body>${state.text}</body></html>`);
    },

    async attribute(selector: string, name: string) {
      calls.push(`attribute:${selector}:${name}`);
      const miss = checkSelector(selector);
      if (miss) return miss;
      return ok(null);
    },

    async evaluate<T>(script: string, arg?: unknown) {
      calls.push(`evaluate:${script}`);
      return ok({ script, arg } as unknown as T);
    },

    async screenshot(opts?: { path?: string; fullPage?: boolean }) {
      calls.push(`screenshot:${opts?.path ?? '(memory)'}`);
      return ok(Buffer.from('mock-png'));
    },

    async snapshot() {
      calls.push('snapshot');
      return ok(snapshot());
    },
  };

  const cdp: CdpApi = {
    async send<T = unknown>(domain: string, method: string, params?: Record<string, unknown>) {
      calls.push(`cdp:${domain}.${method}`);
      return ok({ domain, method, params } as unknown as T);
    },
    async setExtraHeaders(headers) {
      calls.push(`cdp.headers:${Object.keys(headers).join(',')}`);
      return ok(undefined);
    },
    async blockUrls(patterns) {
      calls.push(`cdp.block:${patterns.join(',')}`);
      return ok(undefined);
    },
    async interceptRequests() {
      calls.push('cdp.intercept');
      return ok(undefined);
    },
    async getResponseBody(requestId) {
      calls.push(`cdp.body:${requestId}`);
      return ok('{}');
    },
    async setCookies(cookies) {
      calls.push(`cdp.setCookies:${cookies.length}`);
      return ok(undefined);
    },
    async getCookies() {
      calls.push('cdp.getCookies');
      return ok([]);
    },
  };

  const expert: ExpertApi = {
    browser: () => ({ mockBrowser: true }),
    context: () => ({ mockContext: true }),
    page: () => ({ mockPage: true }),
    cdpSession: () => ({ mockCdp: true }),
    async raw<T>(fn: (pw: unknown) => Promise<T>) {
      calls.push('expert.raw');
      if (!expertExposed) return fail('SCRIPT_ERROR', 'expert tier not exposed');
      try {
        return ok(await fn({ page: basic.page, browser: { mock: true } }));
      } catch (thrown) {
        return fail('SCRIPT_ERROR', thrown instanceof Error ? thrown.message : String(thrown));
      }
    },
  };

  const session: MockSession = {
    id: options.id ?? 'mock-session',
    basic,
    cdp,
    expert,
    get expertExposed() {
      return expertExposed;
    },
    exposeExpert(reason?: string) {
      if (expertExposed) return;
      expertExposed = true;
      calls.push(`expert.expose:${reason ?? 'unspecified'}`);
    },
    async close() {
      calls.push('close');
      closed = true;
    },
    get calls() {
      return calls;
    },
    get state() {
      return state;
    },
    breakSelector(selector: string, code: 'SELECTOR_NOT_FOUND' | 'TIMEOUT' = 'SELECTOR_NOT_FOUND') {
      broken.set(selector, code);
    },
    fixSelector(selector: string) {
      broken.delete(selector);
    },
  };

  return session;
}

/** Minimal `ISessionPool` that always hands out the same mock session. */
export function createMockPool(
  session: ScriptSession,
): {
  acquire(): Promise<AwkResult<ScriptSession>>;
  release(sessionId: string): Promise<void>;
  stats(): { contexts: number; pages: number; idle: number };
  close(): Promise<void>;
  readonly acquired: number;
  readonly released: string[];
} {
  let acquired = 0;
  const released: string[] = [];
  return {
    get acquired() {
      return acquired;
    },
    released,
    async acquire() {
      acquired++;
      return ok(session);
    },
    async release(sessionId: string) {
      released.push(sessionId);
    },
    stats() {
      return { contexts: 1, pages: 1, idle: 0 };
    },
    async close() {
      /* no-op */
    },
  };
}
