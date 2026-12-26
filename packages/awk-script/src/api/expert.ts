/**
 * Tier 3 — `ExpertApi`.
 *
 * Full Playwright/CDP access, exposed **lazily** (CONTRACT.md §7 requirement 4).
 * The tier exists so the agent can escape the curated API when a page defeats
 * the basic/CDP layers, but it must not be reachable by default: a compromised
 * or prompt-injected page must not be able to talk the agent into arbitrary
 * browser automation.
 *
 * `expose()` flips the session-level flag exactly once and is idempotent; every
 * call to `browser()/context()/page()/cdpSession()` before that throws.
 */

import { ok } from '@awk/core';
import type { AwkResult } from '@awk/core';
import type { ExpertApi } from '../types.js';
import type { ITraceRecorder } from '../types.js';
import type { PwBrowser, PwBrowserContext, PwCdpSession, PwPage } from '../pw/types.js';
import { failFrom } from '../errors.js';

export interface ExpertApiOptions {
  id: string;
  page: () => PwPage | undefined;
  context: () => PwBrowserContext | undefined;
  browser: () => PwBrowser | undefined;
  cdpSession: () => Promise<PwCdpSession | undefined>;
  trace?: ITraceRecorder;
  /** Called the first time the expert tier is actually used. */
  onFirstUse?: () => void;
}

export interface ExpertController {
  readonly api: ExpertApi;
  /** Mark the expert tier as exposed. Idempotent. */
  expose(reason?: string): void;
  readonly exposed: boolean;
}

export function createExpertApi(options: ExpertApiOptions): ExpertController {
  const { id, trace } = options;
  let exposed = false;

  const expose = (reason?: string): void => {
    if (exposed) return;
    exposed = true;
    trace?.record({ kind: 'observation', name: 'expert.exposed', data: { session: id, reason } });
    options.onFirstUse?.();
  };

  const requireExposed = (what: string): void => {
    if (!exposed) {
      throw new ExpertNotExposed(what);
    }
  };

  const api: ExpertApi = {
    browser(): unknown {
      requireExposed('browser');
      return options.browser();
    },
    context(): unknown {
      requireExposed('context');
      return options.context();
    },
    page(): unknown {
      requireExposed('page');
      return options.page();
    },
    cdpSession(): unknown {
      requireExposed('cdpSession');
      return options.cdpSession();
    },
    async raw<T>(fn: (pw: unknown) => Promise<T>): Promise<AwkResult<T>> {
      requireExposed('raw');
      try {
        const page = options.page();
        const context = options.context();
        const browser = options.browser();
        const cdp = await options.cdpSession();
        const surface = { browser, context, page, cdpSession: cdp };
        const value = await fn(surface);
        return ok(value);
      } catch (thrown) {
        return failFrom(thrown, 'SCRIPT_ERROR', { session: id, op: 'expert.raw' });
      }
    },
  };

  return {
    api,
    expose,
    get exposed() {
      return exposed;
    },
  };
}

class ExpertNotExposed extends Error {
  constructor(what: string) {
    super(
      `expert tier (${what}) is not exposed yet; the engine exposes it only after ` +
        'self-healing fails and `exposeExpertOnFailure` is enabled',
    );
    this.name = 'ExpertNotExposed';
  }
}

/** True when an error means "expert tier not unlocked". */
export function isExpertNotExposed(error: unknown): boolean {
  return error instanceof ExpertNotExposed || String((error as Error)?.message ?? '').includes('not exposed yet');
}
