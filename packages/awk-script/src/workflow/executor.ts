/**
 * Action executor.
 *
 * Translates a validated `WorkflowAction` into `ScriptSession` calls and
 * produces a compact observation string for the next model turn. Self-healing
 * lives here (it needs the failure + the live snapshot), but the *decision* to
 * heal comes from `WorkflowOptions.selfHealing`.
 */

import type { AwkError, AwkResult } from '@awk/core';
import { truncate } from '@awk/core';
import type {
  ISelectorHealer,
  PageSnapshot,
  ScriptSession,
  WorkflowAction,
} from '../types.js';
import { isSelectorMiss, selectorNotFound } from '../errors.js';

export interface ExecuteOptions {
  session: ScriptSession;
  healer?: ISelectorHealer;
  selfHealing: boolean;
  snapshotMaxChars: number;
  signal?: AbortSignal;
  /** Called when a selector had to be healed (for tracing/telemetry). */
  onHealed?: (info: { original: string; used: string; candidates: string[] }) => void;
  /** Called when self-healing exhausted every candidate. */
  onHealingExhausted?: (info: { selector: string; candidates: string[]; error: AwkError }) => void;
}

export interface ExecuteOutcome {
  ok: boolean;
  observation: string;
  error?: AwkError;
  /** Data the engine may fold into a `finish` result. */
  value?: unknown;
}

export async function executeAction(
  action: WorkflowAction,
  opts: ExecuteOptions,
): Promise<ExecuteOutcome> {
  const { session, signal } = opts;
  if (signal?.aborted) {
    return {
      ok: false,
      observation: 'aborted',
      error: { code: 'WORKFLOW_ABORTED', message: 'workflow aborted before action', retryable: false },
    };
  }

  switch (action.type) {
    case 'goto':
      return run(session.basic.goto(action.url, { waitUntil: 'domcontentloaded' }), `navigated to ${action.url}`);

    case 'click': {
      const outcome = await withHealing(
        action.selector,
        (selector) => session.basic.click(selector),
        opts,
      );
      return outcome.ok
        ? { ok: true, observation: healedObservation('clicked', action.selector, outcome.used) }
        : outcome;
    }

    case 'fill': {
      const outcome = await withHealing(
        action.selector,
        (selector) => session.basic.fill(selector, action.value),
        opts,
      );
      return outcome.ok
        ? {
            ok: true,
            observation: `${healedObservation('filled', action.selector, outcome.used)} with ${action.value.length} chars`,
          }
        : outcome;
    }

    case 'press':
      return run(session.basic.press(action.key), `pressed ${action.key}`);

    case 'scroll':
      return run(session.basic.scroll(action.to === undefined ? {} : { to: action.to }), `scrolled ${action.to ?? 'down'}`);

    case 'wait': {
      if (action.ms !== undefined) {
        if (action.ms > 0) await delay(action.ms, signal);
        return { ok: true, observation: `waited ${action.ms}ms` };
      }
      if (!action.selector) {
        return { ok: false, observation: 'wait needs either `ms` or `selector`', error: selectorNotFound('(missing)') };
      }
      const outcome = await withHealing(
        action.selector,
        (selector) => session.basic.waitFor(selector, { state: 'visible' }),
        opts,
      );
      return outcome.ok
        ? { ok: true, observation: healedObservation('element visible', action.selector, outcome.used) }
        : outcome;
    }

    case 'extract': {
      const selector = action.selector;
      if (!selector) {
        const snapshot = await session.basic.snapshot({ maxChars: opts.snapshotMaxChars });
        if (!snapshot.ok) return { ok: false, observation: 'snapshot failed', error: snapshot.error };
        return {
          ok: true,
          observation: `extracted page text (${snapshot.value.text.length} chars)`,
          value: snapshot.value.text,
        };
      }
      const outcome = await withHealing(
        selector,
        async (candidate) => {
          const text = await session.basic.text(candidate);
          return text.ok ? text : text;
        },
        opts,
      );
      if (!outcome.ok) return outcome;
      const extracted = truncate(String(outcome.value ?? ''), opts.snapshotMaxChars);
      return {
        ok: true,
        observation: `extracted ${extracted.length} chars from ${healedObservation('', selector, outcome.used).trim()}`,
        value: extracted,
      };
    }

    case 'evaluate': {
      const result = await session.basic.evaluate<unknown>(action.script);
      if (!result.ok) return { ok: false, observation: 'evaluate failed', error: result.error };
      return {
        ok: true,
        observation: `evaluate -> ${truncate(stringify(result.value), 500)}`,
        value: result.value,
      };
    }

    case 'cdp': {
      const result = await session.cdp.send(action.domain, action.method, action.params);
      if (!result.ok) return { ok: false, observation: 'cdp call failed', error: result.error };
      return {
        ok: true,
        observation: `cdp ${action.domain}.${action.method} -> ${truncate(stringify(result.value), 300)}`,
        value: result.value,
      };
    }

    case 'finish':
      return { ok: true, observation: `finished: ${action.reason}`, value: action.result };

    case 'fail':
      return {
        ok: false,
        observation: `model declared failure: ${action.reason}`,
        error: { code: 'SCRIPT_ERROR', message: action.reason, retryable: false },
      };

    default: {
      const never = action as { type?: string };
      return {
        ok: false,
        observation: `unsupported action type: ${never.type ?? 'unknown'}`,
        error: { code: 'INVALID_ARGUMENT', message: `unsupported action type: ${never.type}`, retryable: false },
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function run(
  promise: Promise<AwkResult<void>>,
  observation: string,
): Promise<ExecuteOutcome> {
  const result = await promise;
  if (!result.ok) return { ok: false, observation: `${observation} failed: ${result.error.message}`, error: result.error };
  return { ok: true, observation };
}

interface HealedOutcome extends ExecuteOutcome {
  used?: string;
}

/**
 * Execute a selector action, healing on `SELECTOR_NOT_FOUND`.
 *
 * Order: original selector → healer candidates (best first). If every candidate
 * fails, report the *original* error (it is the most meaningful one) together
 * with the candidate list, so the engine can decide to expose the expert tier.
 */
async function withHealing(
  selector: string,
  attempt: (selector: string) => Promise<AwkResult<unknown>>,
  opts: ExecuteOptions,
): Promise<HealedOutcome> {
  const first = await attempt(selector);
  if (first.ok) return { ok: true, observation: 'ok', value: first.value, used: selector };

  const firstError = first.error;
  if (!opts.selfHealing || !opts.healer || !isSelectorMiss(firstError)) {
    return { ok: false, observation: firstError.message, error: firstError };
  }

  const snapshot = await opts.session.basic.snapshot({ maxChars: opts.snapshotMaxChars });
  if (!snapshot.ok) {
    return { ok: false, observation: firstError.message, error: firstError };
  }

  const healed = await opts.healer.heal(selector, snapshot.value);
  const candidates = healed.ok ? healed.value.filter((c) => c !== selector) : [];
  if (candidates.length === 0) {
    opts.onHealingExhausted?.({ selector, candidates: [], error: firstError });
    return { ok: false, observation: firstError.message, error: firstError };
  }

  let lastError = firstError;
  for (const candidate of candidates) {
    const retried = await attempt(candidate);
    if (retried.ok) {
      opts.onHealed?.({ original: selector, used: candidate, candidates });
      return {
        ok: true,
        observation: `healed ${selector} -> ${candidate}`,
        value: retried.value,
        used: candidate,
      };
    }
    lastError = retried.error;
    // Only keep trying candidates for selector misses; a different failure
    // (navigation, timeout on a real element) will not be fixed by another
    // selector.
    if (!isSelectorMiss(retried.error)) break;
  }

  opts.onHealingExhausted?.({ selector, candidates, error: lastError });
  return {
    ok: false,
    observation: `healing failed for ${selector} (tried ${candidates.length} candidates): ${lastError.message}`,
    error: firstError,
  };
}

/**
 * Describe the selector actually used. When healing kicked in, say so — the
 * model needs to see that its selector was wrong but the step still worked.
 */
function healedObservation(verb: string, requested: string, used: string | undefined): string {
  const target = used ?? requested;
  const suffix = used && used !== requested ? ` (healed from ${requested})` : '';
  return `${verb} ${target}${suffix}`.trim();
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Snapshot a page, tolerating a closed/broken page. */
export async function safeSnapshot(
  session: ScriptSession,
  maxChars: number,
): Promise<PageSnapshot | undefined> {
  const result = await session.basic.snapshot({ maxChars });
  return result.ok ? result.value : undefined;
}
