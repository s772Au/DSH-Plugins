/**
 * @awk/facade — out-of-process runner for the user-script sandbox.
 *
 * `runUserScript` executes the vm in the calling thread, so a promise rejected by
 * an `async function` intrinsic inside the script still rejects in the *host*
 * isolate and trips DSH's fail-loud `unhandledRejection` handler (the 2026-10-28
 * crash class). This runner puts the very same vm inside a `worker_threads`
 * worker and proxies `page` / `cdp` over messages:
 *
 *   host (facade)                            worker (sandbox + vm)
 *   ─────────────────────────────────────    ────────────────────────────────
 *   await ctx.page.goto(url)  ◀── call ───   page.goto(url)
 *        └─ reply(value) ───────  reply ──▶  (AwkResult, plain data)
 *   cdp.interceptRequests(cb) ── invoke ─▶   cb(request)  ── call/reply ──▶
 *
 * Consequences worth knowing:
 *
 *  - A floating rejection inside the script rejects in the *worker*, where the
 *    worker entry logs it as `[unhandled] …` and continues. The host process is
 *    untouched: this is the complete fix for the crash class, not a mitigation.
 *  - Every host value crossing back is walked into plain data, so no host object
 *    or prototype can reach the script realm even by accident.
 *  - A hung script is killed by `worker.terminate()`, so a `while (true)` in the
 *    script can no longer pin the host's event loop past the timeout.
 *  - Only `cdp.interceptRequests` takes a callback; it is called back through the
 *    reverse channel.
 *
 * ## Warm workers
 *
 * Starting a worker costs ~77 ms (measured: `sandbox-cost.mjs`), which is a lot
 * for a script that only reads a title. Finished workers are therefore kept in a
 * small idle pool and reused: each run still gets a fresh `vm` context, and the
 * worker clears its per-run callback/reply maps between runs. Idle workers are
 * `unref()`ed, so a parked worker can never keep the host process alive (the
 * headless-exit bug class); a worker is `ref()`ed for the duration of a run.
 * Timeouts, aborts and worker errors poison the thread and it is terminated
 * instead of being reused.
 *
 * Every message carries a `runId`. A worker's per-run state (callbacks,
 * in-flight host calls) is cleared when the run ends, not only when the next one
 * starts, and a reply from an older run can never resolve the current run's
 * `invoke` waiter even though both number their callbacks from 1.
 *
 * The in-process runner stays: it is what the unit tests exercise directly and
 * the fallback when a worker cannot be created (exotic bundling, no fs access).
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  normalizeHostError,
  SANDBOX_CDP_METHODS,
  SANDBOX_PAGE_METHODS,
  sanitizeCrossRealm,
} from './sandbox.js';
import type { SandboxContext, SandboxOptions, SandboxResult } from './types.js';

/** Raised when this environment cannot start a worker; callers run inline. */
export class SandboxWorkerUnavailable extends Error {
  constructor(cause: unknown) {
    super(`the isolated sandbox worker is unavailable: ${String(cause)}`);
    this.name = 'SandboxWorkerUnavailable';
    (this as { cause?: unknown }).cause = cause;
  }
}

function workerEntry(): URL {
  return new URL('./sandbox-worker.js', import.meta.url);
}

/** True when a built worker entry sits next to this module (always true in `dist`). */
export function isolatedSandboxAvailable(): boolean {
  try {
    return existsSync(fileURLToPath(workerEntry()));
  } catch {
    return false;
  }
}

/** How many finished workers to keep warm. Two covers a typical agent pipeline. */
const MAX_IDLE_WORKERS = 2;

interface PoolWorker {
  worker: Worker;
  /** Pool generation this worker was taken from; see {@link closeSandboxWorkers}. */
  epoch: number;
}

const idleWorkers: PoolWorker[] = [];
/**
 * Bumped by `closeSandboxWorkers()`. A worker taken before the close is never
 * parked afterwards, so "close" cannot be undone by a run that was still in
 * flight when it was called.
 */
let poolEpoch = 0;

/** Diagnostics for tests/harness: how many warm workers are waiting. */
export function sandboxWorkerPoolStats(): { idle: number } {
  return { idle: idleWorkers.filter((entry) => entry.worker.threadId !== -1).length };
}

/** Terminate every parked worker (tests and shutdown paths). */
export async function closeSandboxWorkers(): Promise<void> {
  poolEpoch += 1;
  const parked = idleWorkers.splice(0, idleWorkers.length);
  await Promise.all(
    parked.map(async (entry) => {
      try {
        await entry.worker.terminate();
      } catch {
        /* already gone */
      }
    }),
  );
}

function discardIdle(entry: PoolWorker): void {
  const index = idleWorkers.indexOf(entry);
  if (index !== -1) idleWorkers.splice(index, 1);
}

function createPoolWorker(): PoolWorker {
  const worker = new Worker(workerEntry());
  const entry: PoolWorker = { worker, epoch: poolEpoch };
  // A `Worker` is an EventEmitter: an unhandled 'error' event is rethrown as an
  // uncaughtException in the HOST process. Run listeners are detached when a run
  // settles (that was the 2026-12-14 pooled-worker crash: a script returned, its
  // worker was parked, and a late `.then()` rejection in the thread became a
  // host-level uncaught error). Keep a lifetime listener that only drops a dead
  // parked worker; the active run's own `onError` still delivers its failure.
  worker.on('error', () => {
    discardIdle(entry);
  });
  worker.on('exit', () => {
    discardIdle(entry);
  });
  return entry;
}

function takeWorker(): PoolWorker {
  while (idleWorkers.length > 0) {
    const candidate = idleWorkers.pop() as PoolWorker;
    // `threadId === -1` means the thread already exited; that worker is dead.
    if (candidate.epoch === poolEpoch && candidate.worker.threadId !== -1) {
      candidate.worker.ref();
      return candidate;
    }
    void candidate.worker.terminate().catch(() => undefined);
  }
  return createPoolWorker();
}

/**
 * Park a finished worker, or terminate it when the run poisoned the thread.
 *
 * `unref()` is what keeps a parked worker from holding the process open; the
 * worker is re-`ref()`ed by {@link takeWorker}. Listeners are detached by the run
 * itself — never with `removeAllListeners()`, which would also detach Node's
 * internal message/exit listeners on the `Worker` object and silently stop
 * delivery (found the hard way: the second pooled run timed out).
 */
function releaseWorker(entry: PoolWorker, reusable: boolean): void {
  const { worker } = entry;
  if (
    !reusable ||
    entry.epoch !== poolEpoch ||
    worker.threadId === -1 ||
    idleWorkers.length >= MAX_IDLE_WORKERS
  ) {
    discardIdle(entry);
    void worker.terminate().catch(() => undefined);
    return;
  }
  worker.unref();
  idleWorkers.push(entry);
}

interface Marker {
  __awkCallback: number;
}

function isMarker(value: unknown): value is Marker {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Marker).__awkCallback === 'number'
  );
}

interface AwkResultLike {
  ok: boolean;
  value?: unknown;
  error?: { code: string; message: string; retryable?: boolean };
}

interface ExecuteOutcome {
  result: SandboxResult;
  reusable: boolean;
}

const PAGE_METHOD_SET = new Set<string>(SANDBOX_PAGE_METHODS);
const CDP_METHOD_SET = new Set<string>(SANDBOX_CDP_METHODS);

let nextRunId = 1;

/** Build a failed {@link SandboxResult} in the same shape the inline runner uses. */
function failed(code: string, message: string, startedAt: number): SandboxResult {
  return {
    ok: false,
    error: { code: code as never, message, retryable: code === 'TIMEOUT' },
    logs: [],
    durationMs: Date.now() - startedAt,
  };
}

/** Run one script on one worker; resolves with the result and reusability. */
async function execute(
  worker: Worker,
  script: string,
  ctx: SandboxContext,
  options: SandboxOptions,
  timeoutMs: number,
  startedAt: number,
  runId: number,
): Promise<ExecuteOutcome> {
  return await new Promise<ExecuteOutcome>((resolve) => {
    const invokeWaiters = new Map<number, (value: unknown) => void>();
    let invokeSequence = 1;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    /** Detach only this run's listeners; Node's internal ones must survive. */
    function detach(): void {
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
    }

    function finish(result: SandboxResult, reusable: boolean): void {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener?.('abort', onAbort);
      detach();
      // No invokeResult can reach this run after `detach()`. Release host
      // callbacks waiting on a script function (e.g. a persistent
      // `page.route` handler from `cdp.interceptRequests`) instead of leaking
      // them forever.
      for (const waiter of invokeWaiters.values()) waiter(undefined);
      invokeWaiters.clear();
      resolve({ result, reusable });
    }

    function fail(code: string, message: string, reusable = false): void {
      finish(failed(code, message, startedAt), reusable);
    }

    function onAbort(): void {
      fail('CANCELLED', 'script was cancelled');
    }

    /** Parent-side host function for a script callback (`interceptRequests`). */
    function makeHostCallback(callbackId: number): (...args: unknown[]) => Promise<unknown> {
      return async (...args: unknown[]): Promise<unknown> => {
        // The script that registered this callback has already ended: never
        // touch a worker that may now be running someone else's script.
        if (settled) return undefined;
        const id = invokeSequence++;
        return await new Promise<unknown>((resolveInvoke) => {
          invokeWaiters.set(id, resolveInvoke);
          try {
            worker.postMessage({
              type: 'invoke',
              runId,
              id,
              callbackId,
              args: args.map((entry) => sanitizeCrossRealm(entry)),
            });
          } catch {
            invokeWaiters.delete(id);
            resolveInvoke(undefined);
          }
        });
      };
    }

    function onMessage(message: unknown): void {
      if (settled) return;
      const typed = message as { type?: string };
      if (typed.type === 'call') {
        const call = message as {
          runId?: number;
          id: number;
          kind: 'page' | 'cdp';
          method: string;
          args: unknown[];
        };
        if (call.runId !== runId) return;
        const allowed =
          call.kind === 'page'
            ? PAGE_METHOD_SET.has(call.method)
            : call.kind === 'cdp'
              ? CDP_METHOD_SET.has(call.method)
              : false;
        let target: Record<string, unknown> | undefined;
        let fn: unknown;
        try {
          target = (call.kind === 'cdp' ? ctx.cdp : ctx.page) as Record<string, unknown> | undefined;
          fn = allowed ? target?.[call.method] : undefined;
        } catch {
          fn = undefined;
        }
        void (async () => {
          // No rejection may escape this IIFE: in the HOST process an unhandled
          // rejection is fatal (DSH exits). Everything below is already inside
          // per-step catches; this outer guard only covers a failure while
          // serialising the reply itself.
          try {
            let value: unknown;
            if (typeof fn !== 'function') {
              value = {
                ok: false,
                error: {
                  code: 'NOT_IMPLEMENTED',
                  message: `${call.kind}.${call.method} is not available in this session`,
                  retryable: false,
                },
              } satisfies AwkResultLike;
            } else {
              try {
                const callArgs = Array.isArray(call.args) ? call.args : [];
                const args = callArgs.map((arg) =>
                  isMarker(arg) ? makeHostCallback(arg.__awkCallback) : arg,
                );
                const raw = await (fn as (...a: unknown[]) => Promise<unknown>).apply(target, args);
                // Preserve exactly what the host method returned: `undefined`
                // stays `undefined` (the inline path does the same), `null`
                // stays `null`.
                value = raw;
              } catch (thrown) {
                // Same envelope the inline runner produces for a throwing host
                // method (normalizeHostError + AwkResult error), not a generic
                // SCRIPT_ERROR: the two paths must stay interchangeable.
                const normalized = normalizeHostError(thrown);
                value = {
                  ok: false,
                  error: {
                    code: normalized.code,
                    message: normalized.message,
                    retryable: normalized.retryable,
                    ...(normalized.details ? { details: normalized.details } : {}),
                  },
                } satisfies AwkResultLike;
              }
            }
            if (settled) return;
            let payload: unknown;
            try {
              payload = sanitizeCrossRealm(value);
            } catch {
              // A throwing getter in a host result must not leave the script's
              // `await page.x()` hanging until the timeout.
              payload = {
                ok: false,
                error: {
                  code: 'INTERNAL_ERROR',
                  message: `${call.kind}.${call.method} returned a value that could not cross the sandbox boundary`,
                  retryable: false,
                },
              } satisfies AwkResultLike;
            }
            try {
              worker.postMessage({ type: 'reply', runId, id: call.id, value: payload });
            } catch {
              // A payload structured clone rejects (e.g. a Symbol leaf) must
              // become an error envelope, not a script stuck on `await` until
              // the timeout.
              try {
                worker.postMessage({
                  type: 'reply',
                  runId,
                  id: call.id,
                  value: {
                    ok: false,
                    error: {
                      code: 'INTERNAL_ERROR',
                      message: `${call.kind}.${call.method} returned a value that could not cross the sandbox boundary`,
                      retryable: false,
                    },
                  },
                });
              } catch {
                /* the worker went away while the host call was in flight */
              }
            }
          } catch (thrown) {
            if (!settled) {
              const message =
                thrown instanceof Error ? thrown.message : 'host result could not be serialized';
              try {
                worker.postMessage({
                  type: 'reply',
                  runId,
                  id: call.id,
                  value: sanitizeCrossRealm({
                    ok: false,
                    error: { code: 'INTERNAL_ERROR', message, retryable: false },
                  }),
                });
              } catch {
                /* nothing left to answer on */
              }
            }
          }
        })();
        return;
      }
      if (typed.type === 'invokeResult') {
        const reply = message as { runId?: number; id: number; value: unknown };
        // `invokeSequence` restarts at 1 for every run, so without the runId
        // check a stale reply meant for an earlier run resolved this run's
        // waiter with `null` (the handler id is unknown to the new run).
        if (reply.runId !== runId) return;
        const waiter = invokeWaiters.get(reply.id);
        if (waiter !== undefined) {
          invokeWaiters.delete(reply.id);
          waiter(reply.value);
        }
        return;
      }
      if (typed.type === 'result') {
        const reply = message as { runId?: number; result: SandboxResult };
        if (reply.runId !== runId) return;
        finish(reply.result, true);
      }
    }

    function onError(error: unknown): void {
      fail('SCRIPT_ERROR', error instanceof Error ? error.message : String(error));
    }

    function onExit(code: number): void {
      if (!settled) fail('SCRIPT_ERROR', `sandbox worker exited with code ${code}`);
    }

    options.signal?.addEventListener?.('abort', onAbort, { once: true });
    if (options.signal?.aborted) {
      // An 'abort' listener never fires for a signal that is already aborted.
      onAbort();
      return;
    }
    timer = setTimeout(() => fail('TIMEOUT', `script exceeded ${timeoutMs} ms`), timeoutMs);
    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);

    try {
      // `sanitizeCrossRealm` makes the globals structured-clone-safe and mirrors
      // the inline runner's conversion (functions become inert descriptors,
      // Map/Set/Date/Buffer become the inert shapes below). A raw function or
      // symbol used to make postMessage throw DataCloneError, which rejected
      // this Promise, leaked the ref'd worker and broke the never-throws contract.
      const globals = ctx.globals === undefined ? undefined : sanitizeCrossRealm(ctx.globals);
      worker.postMessage({
        type: 'run',
        runId,
        script,
        options: {
          timeoutMs,
          ...(options.filename !== undefined ? { filename: options.filename } : {}),
          ...(options.maxLogs !== undefined ? { maxLogs: options.maxLogs } : {}),
          ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
          ...(options.maxTimers !== undefined ? { maxTimers: options.maxTimers } : {}),
        },
        ...(globals !== undefined ? { globals } : {}),
      });
    } catch (thrown) {
      fail(
        'SCRIPT_ERROR',
        `could not hand the script to the sandbox worker: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
      );
    }
  });
}

/**
 * Run a user script in a worker thread.
 *
 * Returns the same shape as `runUserScript`; throws `SandboxWorkerUnavailable`
 * when the worker cannot even start (the caller then falls back inline). Every
 * other failure — including inputs that cannot be structured-cloned — is a
 * `SandboxResult` failure, and the worker is always released.
 */
export async function runUserScriptIsolated(
  script: string,
  ctx: SandboxContext = {},
  options: SandboxOptions = {},
): Promise<SandboxResult> {
  const startedAt = Date.now();
  // Validate before touching the pool: these are the inline runner's exact
  // responses and the worker would only repeat them after a thread round-trip.
  if (typeof script !== 'string') return failed('INVALID_ARGUMENT', 'script must be a string', startedAt);
  if (script.trim().length === 0) return failed('INVALID_ARGUMENT', 'script must not be empty', startedAt);

  const safeCtx = ctx ?? {};
  const safeOptions = options ?? {};
  if (safeOptions.signal?.aborted) {
    return failed('CANCELLED', 'script cancelled before it started', startedAt);
  }

  const timeoutMs =
    typeof safeOptions.timeoutMs === 'number' &&
    Number.isFinite(safeOptions.timeoutMs) &&
    safeOptions.timeoutMs > 0
      ? safeOptions.timeoutMs
      : 30_000;

  let entry: PoolWorker;
  try {
    entry = takeWorker();
  } catch (thrown) {
    throw new SandboxWorkerUnavailable(thrown);
  }

  let outcome: ExecuteOutcome;
  try {
    outcome = await execute(entry.worker, script, safeCtx, safeOptions, timeoutMs, startedAt, nextRunId++);
  } catch (thrown) {
    releaseWorker(entry, false);
    return failed(
      'INTERNAL_ERROR',
      `sandbox worker run failed: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
      startedAt,
    );
  }
  releaseWorker(entry, outcome.reusable);
  return outcome.result;
}
