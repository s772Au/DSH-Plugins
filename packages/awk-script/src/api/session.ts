/**
 * Concrete `ScriptSession` implementation over a live Playwright page.
 *
 * The pool builds these; the workflow engine only ever sees the
 * `ScriptSession` interface, which is why a mock session is enough to test the
 * engine end-to-end (CONTRACT.md §7 requirement 6).
 */

import type { HumanizeConfig, ITraceRecorder, ScriptSession } from '../types.js';
import type { PwBrowser, PwBrowserContext, PwCdpSession, PwPage } from '../pw/types.js';
import type { DiagnosticsCollector } from '../pw/diagnostics.js';
import { createBasicApi } from './basic.js';
import { createCdpApi } from './cdp.js';
import { createExpertApi } from './expert.js';
import { createHumanizer, type Humanizer } from '../simulation/middleware.js';

export interface PlaywrightSessionDeps {
  id: string;
  page: PwPage;
  context: PwBrowserContext;
  browser: PwBrowser;
  /** Pre-existing CDP session (optional; lazily created otherwise). */
  cdp?: PwCdpSession;
  diagnostics?: DiagnosticsCollector;
  trace?: ITraceRecorder;
  humanize?: Partial<HumanizeConfig>;
  /** Injectable sleep for deterministic/fast tests. */
  sleepFn?: (ms: number) => Promise<void>;
  /** Called exactly once when `close()` runs (pool bookkeeping). */
  onClose?: () => Promise<void>;
  /** Optional navigation allow-list (injected by security/anticrawl layers). */
  allowUrl?: (url: string) => Promise<boolean> | boolean;
  /** Built-in URL policy for `goto` (see `BasicApiOptions.navigationPolicy`). */
  navigationPolicy?: 'strict' | 'permissive';
  /**
   * The browser came from a remote endpoint (console profile / Camoufox). Cookie
   * access is disabled in that case: the context belongs to the operator, and
   * `cdp.getCookies` would hand their logged-in cookies to the model.
   */
  remote?: boolean;
}

/** Extra capability beyond the contract interface, used by the workflow engine. */
export interface ExpertExposableSession {
  exposeExpert(reason?: string): void;
}

export type ScriptSessionWithExpert = ScriptSession & ExpertExposableSession;

export function createPlaywrightSession(
  deps: PlaywrightSessionDeps,
): ScriptSessionWithExpert {
  const { id, page, context, browser, diagnostics, trace } = deps;
  const humanizer: Humanizer = createHumanizer({
    config: deps.humanize,
    ...(deps.sleepFn ? { sleepFn: deps.sleepFn } : {}),
  });

  let cdpPromise: Promise<PwCdpSession> | undefined;
  const getCdp = async (): Promise<PwCdpSession> => {
    if (deps.cdp) return deps.cdp;
    if (!cdpPromise) {
      cdpPromise = context.newCDPSession(page).catch((thrown) => {
        // Do not cache a failed handshake: a transient failure (page still
        // attaching, target recreated) should not poison every later cdp call.
        cdpPromise = undefined;
        throw thrown;
      });
    }
    return cdpPromise;
  };

  const expertController = createExpertApi({
    id,
    page: () => page,
    context: () => context,
    browser: () => browser,
    cdpSession: () => getCdp().catch(() => undefined),
    trace,
    onFirstUse: () => {
      trace?.record({ kind: 'observation', name: 'expert.unlocked', data: { session: id } });
    },
  });

  const basic = createBasicApi({
    id,
    page,
    humanizer,
    trace,
    diagnostics,
    // Same policy the CDP interception layer uses: one `allowUrl` seam for
    // every navigation the session can perform.
    ...(deps.allowUrl ? { allowUrl: deps.allowUrl } : {}),
    ...(deps.navigationPolicy ? { navigationPolicy: deps.navigationPolicy } : {}),
  });

  const cdp = createCdpApi({
    id,
    page,
    session: getCdp,
    context: () => context,
    trace,
    allowUrl: deps.allowUrl,
    ...(deps.remote === true ? { remote: true } : {}),
  });

  let closing: Promise<void> | undefined;

  const session: ScriptSessionWithExpert = {
    id,
    basic,
    cdp,
    expert: expertController.api,
    get expertExposed() {
      return expertController.exposed;
    },
    exposeExpert(reason?: string) {
      expertController.expose(reason ?? 'workflow requested expert tier');
    },
    close(): Promise<void> {
      // Share the in-flight close: a second caller must wait for the page to be
      // closed too, not observe an already-resolved promise mid-teardown.
      if (!closing) {
        closing = (async () => {
          diagnostics?.detach();
          try {
            if (deps.cdp) await deps.cdp.detach();
            else if (cdpPromise) {
              const cdpSession = await cdpPromise.catch(() => undefined);
              await cdpSession?.detach();
            }
          } catch {
            // CDP may already be gone with the page.
          }
          try {
            if (!page.isClosed()) await page.close({ runBeforeUnload: false });
          } catch {
            // Page already closed.
          }
          await deps.onClose?.();
        })();
      }
      return closing;
    },
  };

  return session;
}

/** Type guard for sessions that can unlock the expert tier. */
export function isExpertExposable(
  session: ScriptSession,
): session is ScriptSessionWithExpert {
  return typeof (session as Partial<ExpertExposableSession>).exposeExpert === 'function';
}
