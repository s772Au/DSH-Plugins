/**
 * Passive page diagnostics: console errors and failed network requests.
 *
 * These are attached once per page and surfaced through `PageSnapshot`, so the
 * model can see *why* a page looks broken (CSP errors, 404s, blocked XHR) rather
 * than only what it renders.
 */

import type { PageSnapshot } from '../types.js';
import type { PwConsoleMessage, PwPage, PwRequest } from './types.js';

export interface DiagnosticsOptions {
  maxConsoleErrors?: number;
  maxNetworkFailures?: number;
}

export interface DiagnosticsCollector {
  readonly consoleErrors: string[];
  readonly networkFailures: NonNullable<PageSnapshot['networkFailures']>;
  /** Attach listeners to a page (idempotent per page). */
  attach(page: PwPage): void;
  /** Detach listeners (called on page close). */
  detach(): void;
  clear(): void;
}

const DEFAULT_MAX = 50;

export function createDiagnostics(opts: DiagnosticsOptions = {}): DiagnosticsCollector {
  const maxConsole = opts.maxConsoleErrors ?? DEFAULT_MAX;
  const maxNetwork = opts.maxNetworkFailures ?? DEFAULT_MAX;

  let consoleErrors: string[] = [];
  let networkFailures: NonNullable<PageSnapshot['networkFailures']> = [];
  let attachedPage: PwPage | undefined;
  const listeners: Array<{ page: PwPage; event: string; fn: (...args: never[]) => void }> = [];

  const pushConsole = (text: string): void => {
    consoleErrors.push(text);
    if (consoleErrors.length > maxConsole) consoleErrors = consoleErrors.slice(-maxConsole);
  };

  const pushNetwork = (failure: { url: string; status?: number; error?: string }): void => {
    networkFailures.push(failure);
    if (networkFailures.length > maxNetwork) {
      networkFailures = networkFailures.slice(-maxNetwork);
    }
  };

  return {
    get consoleErrors() {
      return consoleErrors;
    },
    get networkFailures() {
      return networkFailures;
    },

    attach(page) {
      if (attachedPage === page) return;
      this.detach();
      attachedPage = page;

      const onConsole = (...args: never[]): void => {
        const msg = args[0] as PwConsoleMessage | undefined;
        if (!msg || typeof msg.type !== 'function') return;
        if (msg.type() === 'error') pushConsole(String(msg.text?.() ?? ''));
      };

      const onPageError = (...args: never[]): void => {
        const error = args[0] as Error | undefined;
        if (error) pushConsole(`${error.name}: ${error.message}`);
      };

      const onRequestFailed = (...args: never[]): void => {
        const request = args[0] as PwRequest | undefined;
        if (!request || typeof request.url !== 'function') return;
        const failure = request.failure?.();
        pushNetwork({
          url: request.url(),
          error: failure?.errorText ?? 'request failed',
        });
      };

      const onResponse = (...args: never[]): void => {
        const response = args[0] as
          | { url?: () => string; status?: () => number }
          | undefined;
        if (!response || typeof response.status !== 'function') return;
        const status = response.status();
        if (status >= 400) {
          pushNetwork({ url: String(response.url?.() ?? ''), status });
        }
      };

      const bind = (event: string, fn: (...args: never[]) => void): void => {
        page.on(event, fn);
        listeners.push({ page, event, fn });
      };
      bind('console', onConsole);
      bind('pageerror', onPageError);
      bind('requestfailed', onRequestFailed);
      bind('response', onResponse);
    },

    detach() {
      for (const { page, event, fn } of listeners) {
        try {
          page.off(event, fn);
        } catch {
          // Page already gone — nothing to unbind.
        }
      }
      listeners.length = 0;
      attachedPage = undefined;
    },

    clear() {
      consoleErrors = [];
      networkFailures = [];
    },
  };
}
