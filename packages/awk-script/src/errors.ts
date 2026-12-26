/**
 * Error helpers — thin wrappers over `@awk/core` so the rest of the package has
 * one consistent way to fail. Public APIs never throw (CONTRACT.md §1.3).
 */

import { err, isAwkError, toAwkError } from '@awk/core';
import type { AwkError, AwkErrorCode, AwkResult } from '@awk/core';

/** A result that is *known* to be a failure — lets callers read `.error` directly. */
export type Failure = { ok: false; error: AwkError };

/**
 * Build a failed result. `@awk/core`'s `err()` is typed as `AwkResult<never>`
 * (a union), so we narrow once here and every caller gets `.error` for free.
 */
export function fail(
  code: AwkErrorCode,
  message: string,
  extra: Partial<Omit<AwkError, 'code' | 'message'>> = {},
): Failure {
  const result = err(code, message, extra);
  if (result.ok === false) return result;
  // Unreachable: `err` always fails. Kept so the type stays honest.
  return { ok: false, error: { code, message, retryable: false } };
}

/** Normalise anything thrown into a failed `AwkResult`. */
export function failFrom(
  thrown: unknown,
  fallback: AwkErrorCode,
  context?: Record<string, unknown>,
): Failure {
  const base = toAwkError(thrown, fallback);
  const code: AwkErrorCode = isAbortError(thrown) ? 'CANCELLED' : base.code;
  return {
    ok: false,
    error: {
      code,
      message: base.message,
      retryable: code === 'CANCELLED' ? false : base.retryable,
      ...(base.retryAfterMs !== undefined ? { retryAfterMs: base.retryAfterMs } : {}),
      details: { ...base.details, ...context },
      cause: base.cause ?? thrown,
    },
  };
}

/** Normalise anything thrown into an `AwkError`. */
export function toScriptError(
  thrown: unknown,
  fallback: AwkErrorCode,
  context?: Record<string, unknown>,
): AwkError {
  return failFrom(thrown, fallback, context).error;
}

/** True for `AbortSignal`-driven cancellations. */
export function isAbortError(value: unknown): boolean {
  if (isAwkError(value)) return value.code === 'CANCELLED' || value.code === 'WORKFLOW_ABORTED';
  if (value instanceof Error) {
    return value.name === 'AbortError' || /abort/i.test(value.message);
  }
  return false;
}

/** Standard abort error for workflow/engine cancellation. */
export function abortedError(why = 'operation aborted'): AwkError {
  return { code: 'WORKFLOW_ABORTED', message: why, retryable: false };
}

export function timeoutError(why: string): AwkError {
  return { code: 'SCRIPT_TIMEOUT', message: why, retryable: false };
}

export function notImplementedError(why: string, details?: Record<string, unknown>): AwkError {
  return { code: 'NOT_IMPLEMENTED', message: why, retryable: false, details };
}

/**
 * The remote browser (CDP console / WSL2 Playwright server) is unreachable or
 * went away. Retryable: the endpoint can usually be restarted or reconnected.
 */
export function browserDisconnected(
  why: string,
  details?: Record<string, unknown>,
): AwkError {
  return { code: 'BROWSER_DISCONNECTED', message: why, retryable: true, details };
}

export function selectorNotFound(selector: string, cause?: unknown): AwkError {
  return {
    code: 'SELECTOR_NOT_FOUND',
    message: `selector not found: ${selector}`,
    retryable: false,
    details: { selector },
    cause,
  };
}

/** True when the failure is a selector miss that self-healing can address. */
export function isSelectorMiss(error: AwkError | undefined): boolean {
  if (!error) return false;
  return error.code === 'SELECTOR_NOT_FOUND' || error.code === 'TIMEOUT';
}

/** Wrap a `Promise` so `AbortSignal` cancels it with a `CANCELLED` error. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const reason = signal.reason;
    const message = typeof reason === 'string' ? reason : 'aborted';
    throw Object.assign(new Error(message), { name: 'AbortError' });
  }
}

/** Wrap a returned promise's rejection into `AwkResult`. */
export async function guard<T>(
  fn: () => Promise<T>,
  fallback: AwkErrorCode,
  context?: Record<string, unknown>,
): Promise<AwkResult<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (thrown) {
    return failFrom(thrown, fallback, context);
  }
}
