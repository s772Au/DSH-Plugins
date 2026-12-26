/**
 * @awk/facade — worker-thread entry for the user-script sandbox.
 *
 * The vm realm and the *process* now both end at the worker boundary: a promise
 * rejected by an `async function` intrinsic inside the script (the one class the
 * in-process promise subclass cannot intercept) rejects in *this* thread. The
 * worker installs its own `unhandledRejection` listener, turns the rejection into
 * an `[unhandled] …` log line and keeps going, so the host process never sees it.
 *
 * Everything the script reaches outside the worker goes through {@link rpc}:
 * `page` and `cdp` are proxies over `postMessage`, and a script-supplied callback
 * (only `cdp.interceptRequests`) is called back through the reverse channel.
 *
 * ## Pool reuse and run epochs
 *
 * A pooled worker outlives a single run, so every message is tagged with the
 * host-assigned `runId`. Per-run state (callbacks, reply waiters, rejection
 * sink) is cleared as soon as the run ends — not only when the next run starts —
 * and a callback or `rpc` from an old run is inert, so a route handler that
 * outlives its script can never make host calls attributed to a later run.
 *
 * The `unhandledRejection` listener stays installed for the worker's whole life.
 * Removing it between runs left a window where a late rejection (for example a
 * `.then()` on a host call that resolved after the script returned) crashed the
 * worker thread after it had already been parked in the host pool.
 */
import { parentPort } from 'node:worker_threads';
import { runUserScript } from './sandbox.js';
import { SANDBOX_CDP_METHODS, SANDBOX_PAGE_METHODS } from './sandbox.js';
import type { SandboxOptions, SandboxResult } from './types.js';

if (parentPort === null) throw new Error('sandbox-worker must run as a worker thread');
/** Non-null port; the throw above makes this provable for the closures below. */
const parent: NonNullable<typeof parentPort> = parentPort;

type CallKind = 'page' | 'cdp';
type HostCallback = (...args: unknown[]) => unknown;

interface CallMessage {
  type: 'call';
  runId: number;
  id: number;
  kind: CallKind;
  method: string;
  args: unknown[];
}
interface ReplyMessage {
  type: 'reply';
  runId: number;
  id: number;
  value: unknown;
}
interface InvokeMessage {
  type: 'invoke';
  runId: number;
  /** Invoice id chosen by the host; echoed back in `invokeResult`. */
  id: number;
  /** Marker id the script function was registered under. */
  callbackId: number;
  args: unknown[];
}
interface InvokeResultMessage {
  type: 'invokeResult';
  runId: number;
  id: number;
  value: unknown;
}
interface RunMessage {
  type: 'run';
  runId: number;
  script: string;
  options?: SandboxOptions;
  globals?: Record<string, unknown>;
}
interface ResultMessage {
  type: 'result';
  runId: number;
  result: SandboxResult;
}

let sequence = 1;
/** Run currently executing in this worker; 0 while the worker is parked. */
let activeRunId = 0;
const replyWaiters = new Map<number, (value: unknown) => void>();
/** Script callbacks the host may call back into, keyed by their marker id. */
const callbacks = new Map<number, HostCallback>();
/** `[unhandled]` lines for the run in progress; null while parked. */
let rejectionSink: string[] | null = null;
/** Serializes runs on a pooled worker. */
let queued: Promise<void> = Promise.resolve();

/**
 * Installed once for the worker's whole lifetime: a rejection that arrives after
 * the run ended must be swallowed, never escalate to an uncaught error in the
 * worker (which surfaces as an unhandled `'error'` event on the host's Worker).
 */
process.on('unhandledRejection', (reason: unknown) => {
  if (rejectionSink === null) return;
  let line: string;
  try {
    line = `[unhandled] ${describe(reason)}`;
  } catch {
    line = '[unhandled] unprintable rejection';
  }
  rejectionSink.push(line);
});

/** Structured-clone-safe copy of a sandbox value for the trip to the host. */
function wire(value: unknown, seen: WeakMap<object, unknown> = new WeakMap()): unknown {
  if (typeof value === 'function' || typeof value === 'symbol') return null;
  if (value === null || typeof value !== 'object') return value;
  const cached = seen.get(value);
  if (cached !== undefined) return cached;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (let i = 0; i < value.length; i += 1) out.push(wire(value[i], seen));
    return out;
  }
  const tag = Object.prototype.toString.call(value);
  // JSON used to be the wire format here; it flattened Map/Set to `{}`, turned
  // undefined into null, threw on bigint and turned NaN into null. Structured
  // clone carries those natively, so only the leaf types it cannot clone are
  // downgraded.
  if (tag === '[object Map]') {
    const out = new Map<unknown, unknown>();
    seen.set(value, out);
    for (const [key, entry] of value as Map<unknown, unknown>) {
      out.set(wire(key, seen), wire(entry, seen));
    }
    return out;
  }
  if (tag === '[object Set]') {
    const out = new Set<unknown>();
    seen.set(value, out);
    for (const entry of value as Set<unknown>) out.add(wire(entry, seen));
    return out;
  }
  if (
    tag === '[object Date]' ||
    tag === '[object RegExp]' ||
    tag === '[object ArrayBuffer]' ||
    tag === '[object Error]' ||
    ArrayBuffer.isView(value)
  ) {
    return value;
  }
  if (tag !== '[object Object]') return null; // Promise, WeakMap, WeakSet, …
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const key of Object.keys(value)) out[key] = wire((value as Record<string, unknown>)[key], seen);
  return out;
}

/** Replace function arguments with markers the host can call back. */
function encodeArgs(args: unknown[]): unknown[] {
  return args.map((arg) => {
    if (typeof arg !== 'function') return wire(arg);
    const id = sequence++;
    callbacks.set(id, arg as HostCallback);
    return { __awkCallback: id };
  });
}

function endedRun(): unknown {
  return {
    ok: false,
    error: { code: 'CANCELLED', message: 'the sandbox run that made this call has ended', retryable: false },
  };
}

/** One host call: post it and wait for the parent's reply. */
function rpc(runId: number, kind: CallKind, method: string, args: unknown[]): Promise<unknown> {
  // A callback from an earlier run may still be awaiting something inside its
  // vm; it must not reach the host once the run that created it has ended.
  if (runId !== activeRunId || activeRunId === 0) return Promise.resolve(endedRun());
  const id = sequence++;
  return new Promise((resolve) => {
    replyWaiters.set(id, resolve);
    try {
      parent.postMessage({ type: 'call', runId, id, kind, method, args: encodeArgs(args) } satisfies CallMessage);
    } catch {
      // Arguments structured clone cannot carry (never awaited as an unhandled
      // rejection: the script gets an AwkResult-shaped refusal instead).
      replyWaiters.delete(id);
      resolve({
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `${kind}.${method}: arguments could not cross the sandbox boundary`, retryable: false },
      });
    }
  });
}

function buildContext(runId: number, globals?: Record<string, unknown>): Record<string, unknown> {
  const page: Record<string, unknown> = Object.create(null);
  for (const method of SANDBOX_PAGE_METHODS) {
    page[method] = (...args: unknown[]) => rpc(runId, 'page', method, args);
  }
  const cdp: Record<string, unknown> = Object.create(null);
  for (const method of SANDBOX_CDP_METHODS) {
    cdp[method] = (...args: unknown[]) => rpc(runId, 'cdp', method, args);
  }
  return {
    page,
    cdp,
    ...(globals !== undefined ? { globals } : {}),
  };
}

function describe(reason: unknown): string {
  if (reason !== null && typeof reason === 'object') {
    // Duck-typed: an Error thrown inside the vm belongs to the sandbox realm, so
    // `instanceof Error` is false here. Keep the line single-line (no stack):
    // every log entry is one array element the host renders as a line.
    const candidate = reason as { message?: unknown; name?: unknown };
    try {
      if (typeof candidate.message === 'string') {
        return typeof candidate.name === 'string' && candidate.name !== ''
          ? `${candidate.name}: ${candidate.message}`
          : candidate.message;
      }
    } catch {
      /* exotic getter on the rejection value */
    }
  }
  return typeof reason === 'string' ? reason : String(reason);
}

async function run(message: RunMessage): Promise<void> {
  const { runId } = message;
  const extraLogs: string[] = [];
  rejectionSink = extraLogs;
  // The host pools this worker between runs: drop anything a previous script
  // registered so a stale callback id cannot be invoked by a later run.
  callbacks.clear();
  replyWaiters.clear();
  activeRunId = runId;
  let result: SandboxResult;
  try {
    result = await runUserScript(
      message.script,
      buildContext(runId, message.globals) as never,
      message.options ?? {},
    );
  } catch (thrown) {
    result = {
      ok: false,
      error: { code: 'SCRIPT_ERROR', message: describe(thrown), retryable: false },
      logs: [...extraLogs],
      durationMs: 0,
    };
  }
  // The script has ended. From here on nothing it registered may call the host
  // and no in-flight host reply may wake it up again.
  activeRunId = 0;
  callbacks.clear();
  replyWaiters.clear();
  // `runUserScript` already drains the microtask queue and one setImmediate
  // before resolving, so no extra timer belongs here: the previous
  // `setTimeout(…, 10)` added a full ~15 ms Windows timer tick to every warm
  // worker call. Any rejection that still arrives after this point is swallowed
  // by the lifetime listener above.
  const payload: SandboxResult = { ...result, logs: [...result.logs, ...extraLogs] };
  parent.postMessage({ type: 'result', runId, result: payload } satisfies ResultMessage);
  rejectionSink = null;
}

parent.on('message', (message: unknown) => {
  const typed = message as { type?: string };
  if (typed.type === 'reply') {
    const reply = message as ReplyMessage;
    if (reply.runId !== activeRunId) return;
    const waiter = replyWaiters.get(reply.id);
    if (waiter !== undefined) {
      replyWaiters.delete(reply.id);
      waiter(reply.value);
    }
    return;
  }
  if (typed.type === 'invoke') {
    const invoke = message as InvokeMessage;
    void (async () => {
      let value: unknown;
      if (invoke.runId !== activeRunId || activeRunId === 0) {
        value = null;
      } else {
        const callback = callbacks.get(invoke.callbackId);
        try {
          value = await callback?.(...(invoke.args ?? []));
        } catch (thrown) {
          value = {
            ok: false,
            error: { code: 'SCRIPT_ERROR', message: describe(thrown), retryable: false },
          };
        }
      }
      let safeValue: unknown;
      try {
        safeValue = wire(value);
      } catch {
        safeValue = null;
      }
      try {
        parent.postMessage({
          type: 'invokeResult',
          runId: invoke.runId,
          id: invoke.id,
          value: safeValue,
        } satisfies InvokeResultMessage);
      } catch {
        parent.postMessage({
          type: 'invokeResult',
          runId: invoke.runId,
          id: invoke.id,
          value: null,
        } satisfies InvokeResultMessage);
      }
    })();
    return;
  }
  if (typed.type === 'run') {
    // One run at a time per worker (the host pool guarantees it); chain anyway so
    // a stray second message cannot interleave two vm contexts.
    queued = queued.then(() => run(message as RunMessage)).catch(() => undefined);
  }
});
