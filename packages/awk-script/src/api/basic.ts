/**
 * Tier 1 — `BasicApi`.
 *
 * High-level, semantic actions. Every interactive action is routed through the
 * humanization middleware when a real page and `humanize.enabled` are present
 * (CONTRACT.md §7 requirement 1). All Playwright failures are converted into
 * `AwkResult` — nothing throws across this boundary.
 */

import { ok, truncate } from '@awk/core';
import type { AwkErrorCode, AwkResult } from '@awk/core';
import type {
  BasicApi,
  ClickOptions,
  PageSnapshot,
  TypingOptions,
  WaitUntil,
} from '../types.js';
import type { ITraceRecorder } from '../types.js';
import type { PwElementHandle, PwPage } from '../pw/types.js';
import type { DiagnosticsCollector } from '../pw/diagnostics.js';
import type { Humanizer } from '../simulation/middleware.js';
import { createPassthroughHumanizer } from '../simulation/middleware.js';
import type { Point } from '../simulation/mouse.js';
import { fail, failFrom, isSelectorMiss } from '../errors.js';
import { assertNavigableUrl } from './navigation-guard.js';

export interface BasicApiOptions {
  id: string;
  page: PwPage;
  humanizer?: Humanizer;
  trace?: ITraceRecorder;
  diagnostics?: DiagnosticsCollector;
  /** Hard cap on text/html returned from the page (bytes). Default 512 KiB. */
  maxContentChars?: number;
  /**
   * Optional navigation policy, applied on top of the built-in scheme/host
   * checks. The facade injects the SSRF gate here so a scripted navigation is
   * judged by exactly the same policy as `web_fetch` (DNS included).
   */
  allowUrl?: (url: string) => Promise<boolean> | boolean;
  /**
   * Built-in URL policy for `goto`. `strict` (default) refuses non-http(s)
   * schemes and local/private/metadata hosts; `permissive` skips those built-in
   * checks and leaves the decision entirely to `allowUrl`.
   *
   * The facade sets `permissive` *together with* its own async `allowUrl` gate:
   * that gate is what applies the operator's SSRF policy (`allowLoopback`,
   * `allowPrivateIps`), while this built-in check refuses loopback literals
   * unconditionally — leaving it on made those settings unreachable for
   * `page.goto` even though the fetch path honoured them. Without a gate the
   * facade does not set this field at all and the strict check stays in force
   * (fail closed). Embedders that pass neither get `strict`.
   */
  navigationPolicy?: 'strict' | 'permissive';
}

const DEFAULT_MAX_CONTENT_CHARS = 512 * 1024;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;

export function createBasicApi(options: BasicApiOptions): BasicApi {
  const { id, page, trace, diagnostics } = options;
  const humanizer = options.humanizer ?? createPassthroughHumanizer();
  const maxContent = options.maxContentChars ?? DEFAULT_MAX_CONTENT_CHARS;

  // Humanization only applies when a humanizer is explicitly enabled.
  const humanizeEnabled = humanizer.config.enabled;
  let lastMouse: Point = { x: 0, y: 0 };

  const record = (
    kind: 'action' | 'observation' | 'error',
    name: string,
    data?: unknown,
    durationMs?: number,
  ): void => {
    trace?.record({ kind, name, ...(data !== undefined ? { data } : {}), ...(durationMs !== undefined ? { durationMs } : {}) });
  };

  /** Run an action, timing it, recording it, converting throws to AwkResult. */
  const act = async <T>(
    name: string,
    fn: () => Promise<T>,
    data?: Record<string, unknown>,
  ): Promise<AwkResult<T>> => {
    const startedAt = Date.now();
    try {
      const value = await fn();
      record('action', name, data, Date.now() - startedAt);
      return ok(value);
    } catch (thrown) {
      const failure = failFrom(thrown, mapFallback(name), { session: id, ...data });
      record('error', name, failure.error, Date.now() - startedAt);
      return failure;
    }
  };

  const resolve = async (selector: string): Promise<PwElementHandle> => {
    const handle = await page.$(selector);
    if (!handle) throw new SelectorMiss(selector);
    return handle;
  };

  /**
   * Reject a missing/blank selector before it reaches `page.$`.
   *
   * Without this the caller saw `SELECTOR_NOT_FOUND: page.$: selector: expected
   * string, got undefined` — an internal Playwright message that neither names
   * the tool method nor says what to do instead.
   */
  const requireSelector = (method: string, selector: unknown): AwkResult<never> | null => {
    if (typeof selector === 'string' && selector.trim() !== '') return null;
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message:
          `page.${method}(selector) requires a non-empty selector string` +
          (method === 'text' ? '; use page.bodyText() for the whole page text' : ''),
        retryable: false,
        details: { method, selector: String(selector) },
      },
    };
  };

  /**
   * Evaluate a JS *expression* in the page.
   *
   * Playwright treats a string argument as an expression: passing
   * `'() => Math.max(...)'` returns the arrow function itself (undefined over the
   * wire) instead of calling it, which made `scroll({to:'bottom'})` compute a
   * target of 0 and scroll the page back to the top. Wrapping it in an
   * immediately-invoked arrow both calls it and keeps the result comparable to a
   * number in every layer that may wrap it in an AwkResult.
   */
  const evaluateExpression = async <T>(expression: string): Promise<T | undefined> => {
    const raw = (await page.evaluate(`(() => (${expression}))()`)) as T | AwkResult<T> | undefined;
    if (raw !== null && typeof raw === 'object' && 'ok' in (raw as Record<string, unknown>)) {
      const envelope = raw as AwkResult<T>;
      return envelope.ok ? envelope.value : undefined;
    }
    return raw as T | undefined;
  };

  const clickElement = async (selector: string, opts?: ClickOptions): Promise<void> => {
    const handle = await resolve(selector);
    const button = opts?.button ?? 'left';
    const clickCount = opts?.clickCount ?? 1;
    const force = opts?.force ?? false;

    if (!humanizeEnabled) {
      await handle.click({ button, clickCount, force, delay: opts?.delayMs ?? 0 });
      return;
    }

    const box = await handle.boundingBox();
    if (box && box.width > 0 && box.height > 0) {
      const target = humanizer.pointInBox(box);
      await humanizer.clickPoint(page, lastMouse, target, { button, clickCount });
      lastMouse = target;
      return;
    }
    // No layout box (detached/virtual element): fall back to the native click,
    // which still scrolls into view and waits for actionability.
    await handle.click({ button, clickCount, force });
  };

  const waitForElement = async (
    selector: string,
    state: 'attached' | 'visible' | 'hidden',
    timeoutMs: number,
  ): Promise<void> => {
    await page.waitForSelector(selector, { state, timeout: timeoutMs });
  };

  const scrollToAbsolute = async (target: number, selector?: string): Promise<void> => {
    if (selector) {
      const handle = await resolve(selector);
      await handle.scrollIntoViewIfNeeded();
      await handle.dispose();
      return;
    }
    const currentY = await readScrollY();
    await humanizer.scrollTo(page, target, currentY);
  };

  const readScrollY = async (): Promise<number> => {
    const value = await evaluateExpression<number>('window.scrollY || 0');
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };

  return {
    get page(): unknown {
      return page;
    },

    async goto(url: string, opts?: { waitUntil?: WaitUntil; timeoutMs?: number }): Promise<AwkResult<void>> {
      // Navigation is a way out of the process: `page.goto` follows redirects
      // itself, accepts `file:`/`data:`/`javascript:` and reaches loopback and
      // cloud-metadata addresses, none of which the fetch-path gate ever sees.
      // Enforce the policy before touching the browser, then let the optional
      // injected hook (the facade's SSRF gate) add its DNS-level verdict.
      if (options.navigationPolicy !== 'permissive') {
        const policy = assertNavigableUrl(url);
        if (!policy.ok) {
          return { ok: false, error: { code: policy.code, message: policy.message, retryable: false } };
        }
      }
      if (options.allowUrl) {
        try {
          const allowed = await options.allowUrl(url);
          if (!allowed) {
            return {
              ok: false,
              error: {
                code: 'SSRF_BLOCKED',
                message: `goto: "${url}" was refused by the navigation policy`,
                retryable: false,
              },
            };
          }
        } catch (thrown) {
          return failFrom(thrown, 'SSRF_BLOCKED', { url, action: 'goto' });
        }
      }
      return act(
        'goto',
        async () => {
          await page.goto(url, {
            waitUntil: opts?.waitUntil ?? 'domcontentloaded',
            timeout: opts?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
          });
          await humanizer.preAction();
        },
        { url, waitUntil: opts?.waitUntil ?? 'domcontentloaded' },
      );
    },

    async click(selector: string, opts?: ClickOptions): Promise<AwkResult<void>> {
      const bad = requireSelector('click', selector);
      if (bad) return bad;
      return act('click', () => clickElement(selector, opts), { selector });
    },

    async fill(selector: string, value: string, opts?: TypingOptions): Promise<AwkResult<void>> {
      const bad = requireSelector('fill', selector);
      if (bad) return bad;
      return act(
        'fill',
        async () => {
          const handle = await resolve(selector);
          const clearFirst = opts?.clearFirst ?? true;
          const wantsHuman = opts?.humanize ?? humanizeEnabled;

          if (!wantsHuman) {
            await handle.fill(value);
            await handle.dispose();
            return;
          }

          if (clearFirst) {
            await handle.fill('');
          } else {
            await handle.click();
          }
          const box = await handle.boundingBox();
          const target: Point = box && box.width > 0
            ? humanizer.pointInBox(box)
            : lastMouse;
          if (box && box.width > 0) {
            await humanizer.clickPoint(page, lastMouse, target);
            lastMouse = target;
          }
          // Type into the page directly so the per-character delays apply to a
          // trusted-ish input stream rather than Playwright's internal loop.
          await handle.focus();
          await humanizer.typeInto(page, value, opts);
          await handle.dispose();
        },
        { selector, length: value.length },
      );
    },

    async type(selector: string, value: string, opts?: TypingOptions): Promise<AwkResult<void>> {
      return act(
        'type',
        async () => {
          const handle = await resolve(selector);
          await handle.focus();
          await humanizer.typeInto(page, value, opts);
          await handle.dispose();
        },
        { selector, length: value.length },
      );
    },

    async press(key: string, opts?: { selector?: string }): Promise<AwkResult<void>> {
      return act(
        'press',
        async () => {
          if (opts?.selector) {
            const handle = await resolve(opts.selector);
            await handle.press(key);
            await handle.dispose();
            return;
          }
          await page.keyboard.press(key);
        },
        { key, selector: opts?.selector },
      );
    },

    async hover(selector: string): Promise<AwkResult<void>> {
      return act(
        'hover',
        async () => {
          const handle = await resolve(selector);
          if (humanizeEnabled) {
            const box = await handle.boundingBox();
            if (box && box.width > 0 && box.height > 0) {
              const target = humanizer.pointInBox(box);
              await humanizer.moveMouse(page, lastMouse, target);
              lastMouse = target;
              await handle.dispose();
              return;
            }
          }
          await handle.hover();
          await handle.dispose();
        },
        { selector },
      );
    },

    async scroll(opts?: { to?: 'top' | 'bottom' | number; selector?: string }): Promise<AwkResult<void>> {
      // Validate before touching the page: `scroll({ y: 100 })` used to report
      // `ok: true` and do nothing, because no argument name was checked at all.
      if (opts !== undefined && opts !== null) {
        if (typeof opts !== 'object') {
          return fail('INVALID_ARGUMENT', 'scroll: options must be an object', { details: { got: typeof opts } });
        }
        const unknown = Object.keys(opts).filter((key) => key !== 'to' && key !== 'selector');
        if (unknown.length > 0) {
          return fail(
            'INVALID_ARGUMENT',
            `scroll: unknown option(s) ${unknown.join(', ')}; expected "to" (top|bottom|number) or "selector"`,
            { details: { unknown } },
          );
        }
        if (opts.to !== undefined && opts.selector !== undefined) {
          return fail('INVALID_ARGUMENT', 'scroll: pass either "to" or "selector", not both');
        }
        if (typeof opts.to === 'number' && (!Number.isFinite(opts.to) || opts.to < 0)) {
          return fail('INVALID_ARGUMENT', 'scroll: "to" must be a non-negative number', { details: { to: opts.to } });
        }
        if (typeof opts.to === 'string' && opts.to !== 'top' && opts.to !== 'bottom') {
          return fail('INVALID_ARGUMENT', `scroll: "to" must be "top", "bottom" or a number, got "${opts.to}"`, {
            details: { to: opts.to },
          });
        }
        if (opts.selector !== undefined) {
          const bad = requireSelector('scroll', opts.selector);
          if (bad) return bad;
        }
      }
      return act(
        'scroll',
        async () => {
          if (opts?.selector) {
            await scrollToAbsolute(0, opts.selector);
            return;
          }
          const to = opts?.to ?? 'bottom';
          if (typeof to === 'number') {
            await scrollToAbsolute(to);
            return;
          }
          // A string passed straight to `page.evaluate` is an *expression*: the
          // arrow function would be returned instead of called, yielding
          // `undefined` -> Number(...) -> 0 -> "scroll to bottom" scrolled to top.
          const target =
            to === 'top'
              ? 0
              : await evaluateExpression<number>(
                  'Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0)',
                );
          await scrollToAbsolute(typeof target === 'number' && Number.isFinite(target) ? target : 0);
        },
        { to: opts?.to, selector: opts?.selector },
      );
    },

    async waitFor(
      selector: string,
      opts?: { state?: 'attached' | 'visible' | 'hidden'; timeoutMs?: number },
    ): Promise<AwkResult<void>> {
      return act(
        'waitFor',
        () => waitForElement(selector, opts?.state ?? 'visible', opts?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
        { selector, state: opts?.state ?? 'visible' },
      );
    },

    async title(): Promise<AwkResult<string>> {
      return act('title', async () => await page.title(), {});
    },

    async url(): Promise<AwkResult<string>> {
      return act('url', async () => page.url(), {});
    },

    async bodyText(opts?: { maxChars?: number }): Promise<AwkResult<string>> {
      const maxChars = opts?.maxChars ?? 8_000;
      return act(
        'bodyText',
        async () => {
          // evaluate() takes an expression; wrap the arrow function so it is
          // actually invoked rather than returned.
          const raw = await page
            .evaluate<string>('(() => document.body ? document.body.innerText : "")()')
            .catch(() => '');
          return truncate(collapse(typeof raw === 'string' ? raw : ''), maxChars);
        },
        { maxChars },
      );
    },

    async text(selector: string): Promise<AwkResult<string>> {
      const bad = requireSelector('text', selector);
      if (bad) return bad;
      return act(
        'text',
        async () => {
          const handle = await resolve(selector);
          const value = await handle.innerText();
          await handle.dispose();
          return truncate(String(value ?? ''), maxContent);
        },
        { selector },
      );
    },

    async html(selector?: string): Promise<AwkResult<string>> {
      return act(
        'html',
        async () => {
          if (!selector) return truncate(await page.content(), maxContent);
          const handle = await resolve(selector);
          const value = await handle.innerHTML();
          await handle.dispose();
          return truncate(String(value ?? ''), maxContent);
        },
        { selector },
      );
    },

    async attribute(selector: string, name: string): Promise<AwkResult<string | null>> {
      const bad = requireSelector('attribute', selector);
      if (bad) return bad;
      return act(
        'attribute',
        async () => {
          const handle = await resolve(selector);
          const value = await handle.getAttribute(name);
          await handle.dispose();
          return value;
        },
        { selector, name },
      );
    },

    async evaluate<T>(script: string, arg?: unknown): Promise<AwkResult<T>> {
      return act(
        'evaluate',
        async () => {
          // Shapes that must all work, because callers (and the humanizer) use
          // all of them:
          //   - a function or arrow     `() => 42`        → call it
          //   - a pure expression       `window.scrollY`  → evaluate it
          //   - a statement list        `const x = a * 2; return x;` → run as a
          //     function *body* (not an expression: `return` and `const` are only
          //     legal in a body), so `return` works and the value is the result.
          //
          // `arg` must reach the page through the function body, not through a
          // bare identifier: an inlined `__awkArg` name does not exist in the
          // browser, which is why passing `arg` as Playwright's second parameter
          // threw "ReferenceError: __awkArg is not defined".
          const hasArg = arg !== undefined;
          const trimmed = script.trim();
          const isArrowOrFn =
            /^\s*(?:async\s*)?\(?[\w\s,{}[\]:]*\)?\s*=>/.test(script) ||
            /^\s*(?:async\s+)?function\b/.test(script);
          // A statement list is anything that is not an arrow/function and either
          // ends with `;` or contains a top-level `;`/newline.
          const isStatementList =
            !isArrowOrFn && (/[\n;]/.test(trimmed.replace(/;\s*$/, '')) || trimmed.endsWith(';'));

          let wrapped: string;
          if (isArrowOrFn) {
            wrapped = hasArg ? `((${script}))(${JSON.stringify(arg)})` : `(${script})()`;
          } else if (isStatementList) {
            wrapped = hasArg
              ? `((__awkArg) => { ${trimmed} })(${JSON.stringify(arg)})`
              : `(() => { ${trimmed} })()`;
          } else {
            wrapped = hasArg
              ? `((__awkArg) => (${trimmed}))(${JSON.stringify(arg)})`
              : `(() => (${trimmed}))()`;
          }
          return (await page.evaluate(wrapped)) as T;
        },
        { script: truncate(script, 200) },
      );
    },

    async screenshot(opts?: { path?: string; fullPage?: boolean }): Promise<AwkResult<Buffer>> {
      return act('screenshot', () => page.screenshot(opts), { path: opts?.path });
    },

    async snapshot(opts?: { maxChars?: number }): Promise<AwkResult<PageSnapshot>> {
      const maxChars = opts?.maxChars ?? 8_000;
      return act(
        'snapshot',
        async () => {
          // `SNAPSHOT_SCRIPT` is a source string, not a function: passing a
          // string to evaluate() makes Playwright treat it as an expression and
          // return the function object itself (undefined over the wire) without
          // calling it. Wrap it so it actually runs.
          const raw = (await page.evaluate(`(${SNAPSHOT_SCRIPT})()`)) as RawSnapshot | null;
          const url = safeUrl(page, raw);
          const title = String(raw?.title ?? '');
          const text = truncate(collapse(String(raw?.text ?? '')), maxChars);
          const interactive = normalizeInteractive(raw?.interactive);
          const snapshot: PageSnapshot = {
            url,
            title,
            text,
            interactive,
            consoleErrors: diagnostics ? [...diagnostics.consoleErrors] : [],
            networkFailures: diagnostics ? [...diagnostics.networkFailures] : [],
          };
          record('observation', 'snapshot', {
            url,
            interactive: interactive.length,
            textLength: text.length,
          });
          return snapshot;
        },
        { maxChars },
      );
    },
  } satisfies BasicApi & { page: unknown };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

class SelectorMiss extends Error {
  constructor(readonly selector: string) {
    super(`selector not found: ${selector}`);
    this.name = 'SelectorMiss';
  }
}

/** Map action failures onto the contract's script error codes. */
function mapFallback(action: string): AwkErrorCode {
  switch (action) {
    case 'goto':
      return 'NAVIGATION_FAILED';
    case 'click':
    case 'fill':
    case 'type':
    case 'press':
    case 'hover':
    case 'text':
    case 'html':
    case 'attribute':
      return 'SELECTOR_NOT_FOUND';
    case 'waitFor':
      return 'TIMEOUT';
    default:
      return 'SCRIPT_ERROR';
  }
}

/** Detect the "no such element" case regardless of where it came from. */
export function isElementMissing(thrown: unknown): boolean {
  if (thrown instanceof SelectorMiss) return true;
  if (thrown && typeof thrown === 'object') {
    const message = String((thrown as { message?: unknown }).message ?? '');
    return /waiting for (?:locator|selector)|no element|element not found|strict mode violation/i.test(message);
  }
  return false;
}

export { SelectorMiss };

interface RawSnapshot {
  title?: string;
  url?: string;
  text?: string;
  interactive?: Array<{ role?: string; name?: string; selector?: string; value?: string }>;
}

function normalizeInteractive(
  raw: RawSnapshot['interactive'],
): PageSnapshot['interactive'] {
  if (!Array.isArray(raw)) return [];
  const out: PageSnapshot['interactive'] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    out.push({
      role: String(item.role ?? ''),
      name: truncate(String(item.name ?? ''), 200),
      selector: String(item.selector ?? ''),
      ...(item.value !== undefined ? { value: truncate(String(item.value), 200) } : {}),
    });
    if (out.length >= 200) break;
  }
  return out;
}

function safeUrl(page: PwPage, raw: RawSnapshot | null): string {
  try {
    return String(raw?.url ?? page.url() ?? '');
  } catch {
    return '';
  }
}

function collapse(value: string): string {
  return value.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * In-page snapshot collector. Kept as a string so no page-context closure is
 * serialized and the exact same code runs in every browser.
 */
export const SNAPSHOT_SCRIPT = `() => {
  const CSS_ESCAPE = (value) => {
    if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, (ch) => '\\\\' + ch);
  };

  const uniqueSelector = (el) => {
    for (const attr of ['data-testid', 'data-test-id', 'data-test', 'data-cy']) {
      const value = el.getAttribute(attr);
      if (value) return '[' + attr + '="' + value + '"]';
    }
    if (el.id && !/^[0-9]/.test(el.id)) return '#' + CSS_ESCAPE(el.id);

    const parts = [];
    let node = el;
    let depth = 0;
    while (node && node.nodeType === 1 && depth < 6) {
      const tag = node.tagName.toLowerCase();
      if (node.id && !/^[0-9]/.test(node.id)) {
        parts.unshift('#' + CSS_ESCAPE(node.id));
        break;
      }
      let index = 1;
      let sibling = node.previousElementSibling;
      while (sibling) {
        if (sibling.tagName === node.tagName) index++;
        sibling = sibling.previousElementSibling;
      }
      parts.unshift(tag + ':nth-of-type(' + index + ')');
      node = node.parentElement;
      depth++;
    }
    return parts.join(' > ');
  };

  const roleOf = (el) => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.trim().toLowerCase();
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : 'generic';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      return 'textbox';
    }
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'img') return 'img';
    return 'generic';
  };

  const nameOf = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return aria.trim();
    const labelled = el.getAttribute('aria-labelledby');
    if (labelled && el.ownerDocument) {
      const text = labelled.split(/\\s+/)
        .map((id) => el.ownerDocument.getElementById(id))
        .filter(Boolean)
        .map((n) => (n.textContent || '').trim())
        .join(' ')
        .trim();
      if (text) return text;
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const placeholder = el.getAttribute('placeholder');
      if (placeholder) return placeholder.trim();
      const value = el.getAttribute('value');
      if (value && tag !== 'select') return value.trim();
    }
    const text = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ');
    if (text) return text.slice(0, 200);
    const title = el.getAttribute('title') || el.getAttribute('alt');
    return title ? title.trim() : '';
  };

  const INTERACTIVE = 'a[href],button,input,select,textarea,[role],[tabindex],[contenteditable="true"],[contenteditable=""],[onclick]';
  const interactive = [];
  const seen = new Set();
  // getComputedStyle needs the element's own window. Reading it per element is
  // both slow and unsafe: a detached node's defaultView is null, which threw
  // and made the whole snapshot come back empty.
  const view = document.defaultView;
  for (const el of document.querySelectorAll(INTERACTIVE)) {
    if (seen.has(el)) continue;
    seen.add(el);
    if (view !== null) {
      const style = view.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    const tag = el.tagName.toLowerCase();
    const isValueField = tag === 'input' || tag === 'textarea' || tag === 'select';
    interactive.push({
      role: roleOf(el),
      name: nameOf(el),
      selector: uniqueSelector(el),
      value: isValueField ? String(el.value || '').slice(0, 200) : undefined,
    });
    if (interactive.length >= 200) break;
  }

  return {
    url: location.href,
    title: document.title || '',
    text: (document.body ? document.body.innerText : '') || '',
    interactive,
  };
}`;

/** Convenience predicate for consumers inspecting a failed action. */
export function isSelectorFailure(error: { code?: string } | undefined): boolean {
  return isSelectorMiss(error as never);
}
