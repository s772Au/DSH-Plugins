/**
 * @awk/facade — restricted user-script sandbox (CONTRACT.md §1.3, §7, §8).
 *
 * Runs an untrusted Playwright/CDP-style script with `node:vm` and exposes only
 * three globals: `page`, `cdp` and `log` (plus an inert `console` shim that feeds
 * the same log buffer).
 *
 * ## Threat model
 *
 * The user script is untrusted and runs in-process, so "escape the sandbox"
 * means "reach the host realm". The realistic routes are, in order of severity:
 *
 *  1. **Returned host values.** Any host object that reaches the script carries the
 *     *host* realm's `Object` on its prototype chain, so
 *     `(await page.text(sel)).constructor.constructor('return process.version')()`
 *     evaluates a string through the host `Function` and returns real host data.
 *     This route is *not* covered by `codeGeneration.strings = false`, because the
 *     restriction binds the context that owns the called constructor — and that
 *     constructor belongs to the host. It was reproduced live during development
 *     (it returned the running Node version) and is the reason every host function
 *     below is wrapped in {@link safeHostFunction}.
 *  2. `Function(...)` / `eval(...)` / `new Function(...)` reaching a *sandbox-realm*
 *     constructor.
 *  3. Dynamic `import('node:fs')` — fails closed with
 *     `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`, since no import callback is set.
 *  4. Injected host *functions* leaking `Function.prototype` through `.constructor`.
 *
 * ## Mitigations (each verified against a live probe before being adopted)
 *
 *  - `codeGeneration: { strings: false, wasm: false }` blocks every
 *    sandbox-realm `Function`/`eval` route, including
 *    `globalThis.constructor.constructor(...)`; deleting `globalThis.constructor`
 *    from inside the script does not restore it.
 *  - Every host function handed to the script is wrapped by
 *    {@link safeHostFunction}: the wrapper itself is sealed (null prototype) and
 *    its resolved/rejected values are run through {@link sanitizeCrossRealm}, so
 *    no host object or host prototype can cross the boundary.
 *  - Injected containers (`page`, `cdp`, `console`, stubs) are null-prototype and
 *    frozen — never `{...}` object literals, which would re-expose the host
 *    `Object.prototype`.
 *  - Host failures are converted into a value carrying an `AwkError` rather than
 *    rethrown, because a rethrown host `Error` would itself be an escape vector
 *    (CONTRACT.md §1.3 also requires APIs to return `AwkResult`, not throw).
 *  - `require` / `process` / `global` / `module` / `Buffer` are never defined and
 *    their lookups resolve closed: the context has no outer scope to fall through
 *    to, and their names are additionally pre-defined as throwing accessors so the
 *    failure message is explicit.
 *
 * ## Floating rejections and the timers that prevent them (2026-10-28 crash)
 *
 * The desktop app died with `process.exit(1)` because one generated script
 * contained
 *
 * ```js
 * await page.waitForTimeout ? await page.waitForTimeout(2500) : new Promise(r => setTimeout(r, 2500));
 * ```
 *
 * `await` binds to the *condition*, so the right-hand `new Promise(...)` was
 * never awaited; `setTimeout` did not exist in the sandbox realm, the executor
 * threw, and the resulting rejection had no handler. A reject-without-handler
 * from a `vm` context is a rejection in the *host* isolate, so DSH's fail-loud
 * `unhandledRejection` handler terminated the whole host process.
 *
 * Two fixes, both confined to the sandbox realm:
 *
 *  - **Timers exist in the realm.** `setTimeout` / `clearTimeout` /
 *    `setInterval` / `clearInterval` / `queueMicrotask` are host-owned but
 *    exposed as sandbox-realm functions through a sealed descriptor; see
 *    {@link BOOTSTRAP_SOURCE}. Every handle is tracked per run and cleared in
 *    `finally`, so nothing outlives `runUserScript`. `page.waitForTimeout(ms)`
 *    (Playwright's legacy API that models keep assuming) is shimmed on top.
 *  - **Floating rejections are contained.** The bootstrap replaces the realm's
 *    `Promise` with a subclass that attaches a reporting `.catch` to every
 *    promise *constructed through it* (`new Promise`, `Promise.resolve`,
 *    `Promise.reject`, `Promise.all`, …). The report is appended to the run's
 *    `logs` as `[unhandled] …`, so the tool result stays `ok: true` with visible
 *    diagnostics instead of becoming a host-level `unhandledRejection`.
 *
 * Neither wrapper opens a route back to the host realm: the timer descriptors are
 * sealed ({@link sealFunction}) and return only numbers or frozen null-prototype
 * descriptors; a failure becomes a **sandbox-realm** `Error` thrown by the
 * bootstrap, never a host one (a host `Error` would expose the host `Function`
 * through `.constructor`, the escape in threat-model route 1); argument coercion
 * is wrapped so `Number(Symbol())` cannot throw a host `TypeError` into the
 * script; and the rejection handler the host attaches to a callback's returned
 * promise is sealed as well, so even a script-supplied thenable that captures it
 * has no `.constructor` chain to follow. The only capability such a captured
 * handler carries is "append one line to the log buffer".
 *
 * Honest limitation: this in-process path is **not complete containment**.
 * Promises created by `async function` intrinsics (e.g. a floating
 * `(async () => { throw … })()`) and promises derived by `.then()` are not
 * constructed through the subclass, so a rejection from them can still reach the
 * host. The complete fix is the worker runner in `./sandbox-isolated.ts`
 * (`runUserScriptIsolated`), which is what the facade uses for `web_script`:
 * this same vm runs inside a `worker_threads` worker, `page`/`cdp` calls are
 * proxied over messages, and a rejection from a script intrinsic rejects in the
 * worker (logged there as `[unhandled] …`) instead of killing the DSH process.
 * This inline function stays for unit tests and as the fallback when a worker
 * cannot be created (`AWK_SANDBOX_INLINE=1` forces it).
 *
 * Also, because the reporting handler is attached eagerly, a rejection the script
 * *does* handle — e.g. `await new Promise(...)` that rejects — appears in the
 * logs too; the log is informational and never changes the run's verdict.
 */

import { createContext, Script } from 'node:vm';
import { err, ok, toAwkError } from '@awk/core';
import type { AwkError, AwkResult } from '@awk/core';
import type {
  SandboxCdp,
  SandboxContext,
  SandboxOptions,
  SandboxPage,
  SandboxResult,
} from './types.js';

export const DEFAULT_SANDBOX_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_LOGS = 1_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576; // 1 MiB
export const DEFAULT_MAX_TIMERS = 1_000;
/** Node clamps a timer to this anyway (2^31 - 1 ms); keep it explicit. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;
export const SANDBOX_FILENAME = 'awk-user-script.js';

/**
 * Globals that must never resolve inside the sandbox.
 *
 * `globalThis` is deliberately absent: it is intrinsic to every V8 context and
 * cannot be removed (deleting the property just re-exposes the context's own
 * global object), so defining a throwing accessor for it only breaks legitimate
 * code — including this module's own bootstrap. It stays in
 * {@link RESERVED_GLOBALS} so callers cannot inject over it.
 */
const DENIED_GLOBALS = [
  'process',
  'require',
  'global',
  'module',
  'exports',
  'Buffer',
  '__dirname',
  '__filename',
] as const;

/** Names that are always denied or reserved, and cannot be injected via `globals`. */
const RESERVED_GLOBALS = new Set<string>([
  ...DENIED_GLOBALS,
  'globalThis',
  'page',
  'cdp',
  'log',
  'console',
  'Function',
  'eval',
  '__awkHost',
]);

/** Methods available on the `page` global (CONTRACT.md §7 `BasicApi`). */
const PAGE_METHODS = [
  'goto',
  'click',
  'fill',
  'type',
  'press',
  'hover',
  'scroll',
  'waitFor',
  'text',
  'html',
  'attribute',
  'evaluate',
  'screenshot',
  'snapshot',
  // Read-only conveniences a script author reaches for first.
  'title',
  'url',
  'bodyText',
] as const;

/** Methods available on the `cdp` global (CONTRACT.md §7 `CdpApi`). */
const CDP_METHODS = [
  'send',
  'setExtraHeaders',
  'blockUrls',
  'interceptRequests',
  'getResponseBody',
  'setCookies',
  'getCookies',
] as const;

const LOG_LEVELS = ['log', 'info', 'warn', 'error', 'debug'] as const;
type SandboxLogLevel = (typeof LOG_LEVELS)[number];

class SandboxTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxTimeoutError';
  }
}

class SandboxCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxCancelledError';
  }
}

/* ------------------------------------------------------------------ *
 * Realm-boundary hardening
 * ------------------------------------------------------------------ */

/**
 * Strip the prototype from a host function so the script cannot reach the host
 * `Function.prototype` (and thus the host realm) through `.constructor`.
 * Verified: without this, `log.constructor('return typeof process')()` escapes.
 */
function sealFunction<T extends (...args: never[]) => unknown>(fn: T): T {
  Object.setPrototypeOf(fn, null);
  return fn;
}

/**
 * Seal a host function and type it loosely, for functions the *bootstrap* calls.
 *
 * Used for the timer descriptors and the rejection sink: these are invoked from
 * sandbox-realm wrappers, so they must be callable from the script's realm while
 * still being unreachable as prototype-bearing host objects.
 */
function sealHostCallable(impl: (...args: unknown[]) => unknown): (...args: unknown[]) => unknown {
  return sealFunction(impl as unknown as (...args: never[]) => unknown) as unknown as (
    ...args: unknown[]
  ) => unknown;
}

/** One live sandbox timer, tracked so `finally` can always clear it. */
interface TrackedTimer {
  kind: 'timeout' | 'interval';
  handle: ReturnType<typeof setTimeout>;
}

/** Read the prototype of an arbitrary object without triggering the sandbox guard. */
function protoOf(value: object): object | null {
  return Object.getPrototypeOf(value) as object | null;
}

function describeTag(value: object): string {
  return Object.prototype.toString.call(value);
}

/**
 * Convert a host value into one that is safe to hand across the realm boundary.
 *
 * Guarantees for the result: every object container has a **null prototype**
 * (so `.constructor` is `undefined` and the host `Function` is unreachable),
 * host functions are downgraded to inert descriptors (calling a crossed host
 * function would return host-realm objects and promises, so they never cross),
 * and the graph is frozen. Rich host types are
 * downgraded to inert data because passing them through would reintroduce the
 * host prototype chain:
 *
 * | host value            | sandbox representation                                   |
 * |-----------------------|----------------------------------------------------------|
 * | plain object          | frozen null-prototype object                             |
 * | array                 | frozen null-prototype array (indices + `length`)          |
 * | `Error`               | `{ name, message, code? }`                               |
 * | `Date`                | ISO-8601 string                                          |
 * | `Buffer`/TypedArray   | `{ __kind: 'binary', length, base64 }`                   |
 * | `Map` / `Set`         | `{ __kind: 'map'/'set', entries/values }`                |
 * | function              | `{ __kind: 'function', name }` — inert, never callable   |
 * | other object          | `{ __kind: 'opaque', tag }`                              |
 *
 * Note the array downgrade: null-prototyping an array removes `Array.prototype`,
 * so `map`/`join`/`filter` are unavailable on values *returned by the host*.
 * Arrays the script creates itself keep the normal sandbox-realm prototype.
 */
export function sanitizeCrossRealm(value: unknown, seen: Map<object, unknown> = new Map()): unknown {
  if (value === null || value === undefined) return value;

  switch (typeof value) {
    case 'function':
      // Host functions never cross the boundary in a *value*. Sealing one used
      // to be enough to hide its prototype, but *calling* the sealed function
      // would return raw host objects — including a host-realm Promise, whose
      // `.constructor.constructor` is the host `Function` (threat-model route 1;
      // the bootstrap's sandbox-realm re-wrap exists for the page/cdp methods
      // precisely because of this, and values get no such hop). Re-wrapping via
      // safeHostFunction does not help: the wrapper still settles on a host
      // Promise. So the route is closed at the boundary instead.
      return freezeNullProto({
        __kind: 'function',
        name: (value as { name?: unknown }).name ?? '',
      });
    case 'bigint':
    case 'boolean':
    case 'number':
    case 'string':
    case 'symbol':
    case 'undefined':
      return value;
    default:
      break;
  }

  const asObject = value as object;
  const cached = seen.get(asObject);
  if (cached !== undefined) return cached;

  if (ArrayBuffer.isView(asObject)) {
    const view = asObject as unknown as { byteLength: number; buffer: ArrayBuffer; byteOffset: number };
    let base64: string | null = null;
    try {
      base64 = Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString('base64');
    } catch {
      base64 = null;
    }
    return freezeNullProto({ __kind: 'binary', length: view.byteLength, base64 });
  }

  if (asObject instanceof Date) {
    const time = asObject.getTime();
    return Number.isNaN(time) ? null : asObject.toISOString();
  }

  if (asObject instanceof Error) {
    const extra = asObject as Error & { code?: unknown };
    return freezeNullProto({
      name: asObject.name,
      message: asObject.message,
      ...(typeof extra.code === 'string' ? { code: extra.code } : {}),
    });
  }

  if (asObject instanceof Map) {
    // Register `seen` *before* walking the entries so a self-referential Map
    // terminates, and keep every array in the structure null-prototype + frozen:
    // a plain `[key, value]` literal inside a frozen wrapper still carries the
    // host `Array.prototype`, and `g.entries.constructor.constructor(...)`
    // evaluated in the host realm via `ctx.globals` (reproduced live).
    const entries: unknown[] = [];
    const target: Record<string, unknown> = Object.create(null);
    target.__kind = 'map';
    target.entries = entries;
    seen.set(asObject, target);
    for (const [key, val] of asObject.entries()) {
      entries.push(sanitizeCrossRealm([key, val], seen));
    }
    Object.setPrototypeOf(entries, null);
    Object.freeze(entries);
    return Object.freeze(target);
  }

  if (asObject instanceof Set) {
    const values: unknown[] = [];
    const target: Record<string, unknown> = Object.create(null);
    target.__kind = 'set';
    target.values = values;
    seen.set(asObject, target);
    for (const val of asObject.values()) values.push(sanitizeCrossRealm(val, seen));
    Object.setPrototypeOf(values, null);
    Object.freeze(values);
    return Object.freeze(target);
  }

  if (Array.isArray(asObject)) {
    const clone: unknown[] = new Array(asObject.length);
    seen.set(asObject, clone);
    for (let i = 0; i < asObject.length; i += 1) {
      clone[i] = sanitizeCrossRealm((asObject as unknown[])[i], seen);
    }
    Object.setPrototypeOf(clone, null);
    return Object.freeze(clone);
  }

  const proto = protoOf(asObject);
  const isPlainObject = proto === Object.prototype || proto === null;

  const target: Record<string, unknown> = Object.create(null);
  seen.set(asObject, target);

  if (isPlainObject) {
    for (const key of Object.keys(asObject)) {
      target[key] = sanitizeCrossRealm((asObject as Record<string, unknown>)[key], seen);
    }
  } else {
    // Non-plain, non-special host instance: expose only inert metadata, never the
    // instance itself (its prototype chain reaches host intrinsics).
    target.__kind = 'opaque';
    target.tag = describeTag(asObject);
    for (const key of Object.keys(asObject)) {
      const val = (asObject as Record<string, unknown>)[key];
      if (typeof val === 'function') continue;
      target[key] = sanitizeCrossRealm(val, seen);
    }
  }

  return Object.freeze(target);
}

/** Build a frozen null-prototype container from a plain source object. */
function freezeNullProto(source: Record<string, unknown>): Record<string, unknown> {
  const target: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(source)) target[key] = source[key];
  return Object.freeze(target);
}

/** Normalise a thrown host value into an inert `AwkError`-shaped object. */
export function normalizeHostError(error: unknown): AwkError {
  if (error !== null && typeof error === 'object' && 'code' in error && 'message' in error) {
    const candidate = error as Partial<AwkError>;
    if (typeof candidate.code === 'string' && typeof candidate.message === 'string') {
      return {
        code: candidate.code as AwkError['code'],
        message: candidate.message,
        retryable: Boolean(candidate.retryable),
        ...(candidate.details ? { details: candidate.details as Record<string, unknown> } : {}),
      };
    }
  }
  const awkError = toAwkError(error, 'INTERNAL_ERROR');
  return { ...awkError, message: `host call failed: ${awkError.message}` };
}

/**
 * Host-side trampoline for a sandbox-realm callback passed to a host API
 * (`cdp.interceptRequests`). Host APIs invoke their callback with *host-realm*
 * objects (the request info); handing those straight to the script reopened the
 * realm escape (`req.constructor.constructor('return process.version')()`),
 * because only arguments in the other direction were sanitised. Sanitise the
 * arguments here and make the callback inert once its run has finished.
 */
function sandboxCallback(
  fn: (...args: unknown[]) => unknown,
  isActive: () => boolean,
): (...hostArgs: unknown[]) => unknown {
  return (...hostArgs: unknown[]): unknown => {
    if (!isActive()) return undefined;
    return fn(...hostArgs.map((arg) => sanitizeCrossRealm(arg)));
  };
}

/**
 * Wrap a host function so that **both** the wrapper and everything it yields are
 * realm-safe. Rejections become resolved `AwkResult` shapes carrying an
 * `AwkError`: rethrowing would hand the script a host `Error` and reopen the
 * escape described in the module docstring (CONTRACT.md §1.3 also forbids
 * throwing across API boundaries).
 *
 * Note this returns a *host* promise. That is safe only because the value never
 * reaches the script directly: {@link BOOTSTRAP_SOURCE} re-wraps every one of
 * these functions in a **sandbox-realm** `async` function, so the promise the
 * script observes belongs to the sandbox realm. Without that hop,
 * `(await page.text(sel)).constructor.constructor('return process.version')()`
 * escaped the sandbox (reproduced live during development).
 */
function safeHostFunction(
  impl: (...args: unknown[]) => unknown,
  isActive: () => boolean = () => true,
): (...args: unknown[]) => Promise<unknown> {
  const wrapped = async (...args: unknown[]): Promise<unknown> => {
    try {
      const callArgs = args.map((arg) =>
        typeof arg === 'function' ? sandboxCallback(arg as (...a: unknown[]) => unknown, isActive) : arg,
      );
      return sanitizeCrossRealm(await impl(...callArgs));
    } catch (error) {
      const normalized = normalizeHostError(error);
      return sanitizeCrossRealm(
        err(normalized.code, normalized.message, {
          retryable: normalized.retryable,
          ...(normalized.details ? { details: normalized.details } : {}),
        }),
      );
    }
  };
  return sealFunction(wrapped as (...args: never[]) => unknown) as unknown as (...args: unknown[]) => Promise<unknown>;
}

/**
 * Bootstrap executed inside the sandbox realm before the user script.
 *
 * It turns the host-side descriptors into sandbox-realm `async` wrappers. Because
 * the wrapper function *and* the promises it produces are created by sandbox
 * code, `.constructor` on either resolves to the sandbox `Function`, which
 * `codeGeneration.strings = false` has disabled. The `__awkHost` descriptor is
 * deleted afterwards so the script cannot reach the host wrappers directly.
 *
 * Placeholders `__AWK_PAGE_METHODS__` / `__AWK_CDP_METHODS__` are replaced with
 * JSON string arrays. The source must not contain any `)` sequences that could be
 * confused with the wrapper prefix — it is compiled separately from user code.
 */
const BOOTSTRAP_SOURCE = `
(() => {
  const host = globalThis.__awkHost;
  if (!host) return;

  // Rebuild host values with THIS realm's intrinsics.
  //
  // The host hands over escape-safe values: arrays and objects with a null
  // prototype, so no host intrinsic is reachable through them. The cost was that
  // page.evaluate(() => [1,2,3]) returned an array without map/filter/find
  // — ordinary script idioms failed on every array-returning method. Rebuilding
  // here uses the sandbox realm's own Array/Object, which are safe by
  // construction (code-generation is disabled in this realm), and never touches a
  // host prototype.
  const revive = (value, seen) => {
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    if (Array.isArray(value)) {
      const out = [];
      seen.set(value, out);
      for (let i = 0; i < value.length; i += 1) out.push(revive(value[i], seen));
      return out;
    }
    const out = {};
    seen.set(value, out);
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      out[key] = revive(value[key], seen);
    }
    return out;
  };

  const buildApi = (descriptor, names, decorate) => {
    const api = Object.create(null);
    for (const name of names) {
      const hostFn = descriptor[name];
      if (typeof hostFn !== 'function') continue;
      // Sandbox-realm async function: owns its own promise and prototype chain.
      api[name] = async (...args) => revive(await hostFn(...args), new Map());
    }
    // Decorations (the waitForTimeout shim) must be added before the freeze.
    if (typeof decorate === 'function') decorate(api);
    api.available = descriptor.available === true;
    return Object.freeze(api);
  };

  // ---- timers ------------------------------------------------------------
  //
  // The host owns the handles; these wrappers are sandbox-realm functions, so
  // user code sees ordinary-looking globals. Nothing host-realm crosses:
  //  - success returns a number id,
  //  - failure returns a frozen null-prototype descriptor, which unwrapTimerCall
  //    turns into a SANDBOX-realm Error (so the script never catches a host
  //    Error, whose .constructor would reach the host Function),
  //  - the host never hands the callback's value or the host functions back.
  const timers = host.timers;
  const unwrapTimerCall = (result, label) => {
    if (typeof result === 'number') return result;
    const message =
      result && typeof result === 'object' && typeof result.__awkTimerError === 'string'
        ? result.__awkTimerError
        : 'AWK sandbox: ' + label + ' could not be scheduled';
    throw new Error(message);
  };
  // A host function that throws hands the script a HOST-realm Error object, whose
  // .constructor.constructor is the host Function — a direct escape. Replace any
  // throw with a this-realm Error; the host side already avoids throwing.
  const callTimerHost = (label, invoke) => {
    try {
      return invoke();
    } catch (hostError) {
      throw new Error('AWK sandbox: ' + label + ' failed');
    }
  };

  const sandboxSetTimeout = (fn, ms, ...args) =>
    unwrapTimerCall(callTimerHost('setTimeout', () => timers.setTimeout(fn, ms, args)), 'setTimeout');
  const sandboxSetInterval = (fn, ms, ...args) =>
    unwrapTimerCall(callTimerHost('setInterval', () => timers.setInterval(fn, ms, args)), 'setInterval');
  const sandboxClearTimer = (id) => {
    callTimerHost('clearTimeout', () => timers.clearTimer(id));
  };
  const sandboxQueueMicrotask = (fn) => {
    const result = callTimerHost('queueMicrotask', () => timers.queueMicrotask(fn));
    if (result !== undefined && result !== null) unwrapTimerCall(result, 'queueMicrotask');
  };

  globalThis.setTimeout = sandboxSetTimeout;
  globalThis.clearTimeout = sandboxClearTimer;
  globalThis.setInterval = sandboxSetInterval;
  globalThis.clearInterval = sandboxClearTimer;
  globalThis.queueMicrotask = sandboxQueueMicrotask;

  // ---- page.waitForTimeout(ms) ------------------------------------------
  //
  // Playwright's legacy API is the first thing a generated script reaches for;
  // without it the run dies on "page.waitForTimeout is not a function" (seen in
  // a 10-27 session). Built on the sandbox timer above, and clamped so a
  // hallucinated 10-minute wait cannot consume the run budget.
  const MAX_WAIT_FOR_TIMEOUT_MS = 30000;
  const clampDelay = (value) => {
    const asNumber = typeof value === 'number' ? value : Number(value);
    if (asNumber !== asNumber || asNumber < 0 || asNumber === Infinity) return 0;
    return Math.min(Math.floor(asNumber), MAX_WAIT_FOR_TIMEOUT_MS);
  };
  const withWaitForTimeout = (api) => {
    if (typeof api.waitForTimeout === 'function') return;
    api.waitForTimeout = (ms) =>
      new Promise((resolve) => {
        sandboxSetTimeout(resolve, clampDelay(ms));
      });
  };

  globalThis.page = buildApi(host.page, __AWK_PAGE_METHODS__, withWaitForTimeout);
  globalThis.cdp = buildApi(host.cdp, __AWK_CDP_METHODS__, undefined);

  // ---- floating-rejection containment ------------------------------------
  //
  // See the module docstring: a rejection with no handler from this vm context is
  // a rejection in the HOST isolate, and DSH's fail-loud handler exits the whole
  // app. A promise built with "new Promise(...)" gets a reporting .catch attached
  // eagerly, which routes the rejection into the run's log buffer instead.
  //
  // Scope: only promises constructed through this subclass are traced
  // (new Promise, Promise.resolve/reject/all/…). Promises produced by async
  // function intrinsics or by .then() are not — a worker/subprocess is the only
  // complete fix for that class, and the docstring says so.
  const reportRejection = host.reportRejection;
  const BasePromise = Promise;
  const baseThen = BasePromise.prototype.then;
  const traceUnhandled = (promise) => {
    try {
      baseThen.call(promise, undefined, (error) => {
        try {
          reportRejection(String(error));
        } catch (ignored) {
          // The host sink must never turn its own failure into a rejection.
        }
      });
    } catch (ignored) {
      // Attaching a handler must never break promise construction.
    }
  };
  // Class name stays "Promise" so scripts inspecting Promise.name see no change.
  const SandboxPromise = class Promise extends BasePromise {
    static get [Symbol.species]() {
      return BasePromise;
    }
    constructor(executor) {
      super(executor);
      traceUnhandled(this);
    }
  };
  globalThis.Promise = SandboxPromise;

  delete globalThis.__awkHost;
})();
`;

let compiledBootstrap: Script | undefined;

/**
 * Compile the static bootstrap once per module realm. A `vm.Script` is
 * context-independent compiled code, so every run reuses the same instance
 * instead of paying for a fresh compile on each call.
 */
function getBootstrapScript(): Script {
  if (compiledBootstrap === undefined) {
    compiledBootstrap = new Script(
      BOOTSTRAP_SOURCE.replace('__AWK_PAGE_METHODS__', JSON.stringify(PAGE_METHODS)).replace(
        '__AWK_CDP_METHODS__',
        JSON.stringify(CDP_METHODS),
      ),
      { filename: 'awk-sandbox-bootstrap.js' },
    );
  }
  return compiledBootstrap;
}

/**
 * Build the `page` / `cdp` global.
 *
 * When the dependency is unavailable every method resolves to `NOT_IMPLEMENTED`
 * (never a bare `undefined`, which would surface as a confusing `TypeError`).
 */
function buildApiGlobal(
  api: Record<string, unknown> | undefined,
  methods: readonly string[],
  label: string,
  isActive: () => boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);

  if (!api) {
    for (const method of methods) {
      out[method] = safeHostFunction(
        () =>
          err('NOT_IMPLEMENTED', `${label}.${method} is unavailable: no ${label} API was injected`, {
            retryable: false,
            details: { provider: label, method },
          }),
        isActive,
      );
    }
    out.available = false;
    return Object.freeze(out);
  }

  for (const method of methods) {
    const impl = (api as Record<string, unknown>)[method];
    if (typeof impl === 'function') {
      out[method] = safeHostFunction(impl as (...args: unknown[]) => unknown, isActive);
    } else {
      out[method] = safeHostFunction(
        () =>
          err('NOT_IMPLEMENTED', `${label}.${method} is not implemented by the provided ${label} API`, {
            retryable: false,
            details: { provider: label, method },
          }),
        isActive,
      );
    }
  }

  // Surface non-method metadata (e.g. `expertExposed`) as inert data.
  for (const key of Object.keys(api)) {
    if (key in out) continue;
    const val = (api as Record<string, unknown>)[key];
    if (typeof val === 'function') continue;
    out[key] = sanitizeCrossRealm(val);
  }

  out.available = true;
  return Object.freeze(out);
}

/* ------------------------------------------------------------------ *
 * Logging
 * ------------------------------------------------------------------ */

function safeStringify(value: unknown, depth = 0): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return value.toString();
  if (value === null || typeof value !== 'object') return String(value);
  if (depth > 3) return '[deep]';
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    const seen = new WeakSet<object>();
    return (
      JSON.stringify(value, (_key, val: unknown) => {
        if (typeof val === 'bigint') return `${val}n`;
        if (typeof val === 'function') return `[Function ${(val as { name?: string }).name ?? 'anonymous'}]`;
        if (typeof val === 'object' && val !== null) {
          if (seen.has(val)) return '[Circular]';
          seen.add(val);
        }
        return val;
      }) ?? String(value)
    );
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function formatLogArguments(args: unknown[]): string {
  return args.map((arg) => safeStringify(arg)).join(' ');
}

/* ------------------------------------------------------------------ *
 * Errors
 * ------------------------------------------------------------------ */

function sandboxError(message: string, details?: Record<string, unknown>, cause?: unknown): AwkError {
  return { code: 'SCRIPT_ERROR', message, retryable: false, ...(details ? { details } : {}), cause };
}

function classifyThrown(error: unknown): AwkError {
  if (error instanceof SandboxTimeoutError) {
    return { code: 'SCRIPT_TIMEOUT', message: error.message, retryable: true };
  }
  if (error instanceof SandboxCancelledError) {
    return { code: 'CANCELLED', message: error.message, retryable: false };
  }

  const name = error instanceof Error ? error.name : '';
  const code = (error as { code?: unknown } | null)?.code;
  const rawMessage = error instanceof Error ? error.message : String(error);

  if (code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || /script execution timed out/i.test(rawMessage)) {
    return { code: 'SCRIPT_TIMEOUT', message: rawMessage, retryable: true };
  }

  const looksLikeViolation =
    name === 'EvalError' ||
    code === 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING' ||
    /code generation from strings disallowed|is not defined|is denied|dynamic import callback|disallowed/i.test(
      rawMessage,
    );

  if (looksLikeViolation) {
    return sandboxError(
      `Script blocked by the AWK sandbox: ${rawMessage}. ` +
        'Only `page`, `cdp` and `log` are available; require/process/global/import/eval are denied.',
      { sandboxViolation: true },
      error,
    );
  }

  return sandboxError(rawMessage || 'user script failed', { thrownName: name || 'Error' }, error);
}

/* ------------------------------------------------------------------ *
 * Output
 * ------------------------------------------------------------------ */

/**
 * Convert a value into something JSON-safe.
 *
 * The tool-result boundary rejects `undefined` inside a value ("value is not
 * lossless JSON"), and a plain `return await page.goto(...)` returns
 * `{ ok: true, value: undefined }` — so the most ordinary script idiom used to
 * kill the whole call with a host-level error and no model-visible output.
 * `structuredClone` preserves `undefined`, functions and symbols, so the clone
 * itself is not enough: drop those keys/elements, stringify BigInt, and turn
 * non-finite numbers into `null` (JSON has no NaN/Infinity).
 */
function toJsonSafe(value: unknown, seen: Set<object> = new Set()): unknown {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return value;
  if (kind === 'number') return Number.isFinite(value as number) ? value : null;
  if (kind === 'bigint') return String(value);
  if (kind === 'undefined' || kind === 'function' || kind === 'symbol') return undefined;
  if (kind !== 'object') return undefined;
  const object = value as object;
  if (seen.has(object)) return '[Circular]';
  seen.add(object);
  try {
    if (Array.isArray(object)) {
      return object.map((item) => {
        const converted = toJsonSafe(item, seen);
        return converted === undefined ? null : converted;
      });
    }
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(object as Record<string, unknown>)) {
      const converted = toJsonSafe(child, seen);
      if (converted !== undefined) out[key] = converted;
    }
    return out;
  } finally {
    seen.delete(object);
  }
}

function sanitizeOutput(value: unknown, maxOutputBytes: number): unknown {
  if (value === undefined) return null;

  let cloned: unknown;
  try {
    cloned = structuredClone(value);
  } catch {
    try {
      cloned = JSON.parse(JSON.stringify(value));
    } catch {
      return `[unserialisable output: ${Object.prototype.toString.call(value)}]`;
    }
  }

  cloned = toJsonSafe(cloned);
  if (cloned === undefined) cloned = null;

  try {
    const json = JSON.stringify(cloned);
    if (typeof json === 'string') {
      const bytes = Buffer.byteLength(json, 'utf8');
      if (bytes > maxOutputBytes) {
        return { __truncated: true, bytes, maxOutputBytes, preview: json.slice(0, 2_048) };
      }
    }
  } catch {
    /* keep the clone as-is */
  }

  return cloned;
}

/* ------------------------------------------------------------------ *
 * Public API
 * ------------------------------------------------------------------ */

/**
 * Wrap the user script in an async IIFE so it may `await` and `return`.
 * The prefix adds exactly one line, so a VM stack frame reporting line `N` for
 * user code corresponds to source line `N + 1` of `script`.
 */
function wrapUserScript(script: string): string {
  return `(async () => {\n${script}\n})()`;
}

function normalizeTimeout(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_SANDBOX_TIMEOUT_MS;
  }
  return Math.floor(value);
}

function normalizeLimit(value: number | undefined, fallback: number, allowZero: boolean): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  if (value < 0 || (!allowZero && value === 0)) return fallback;
  return Math.floor(value);
}

/**
 * Execute an untrusted script in a restricted VM context.
 *
 * Never throws: every failure becomes a {@link SandboxResult} carrying an
 * `AwkError` whose code is one of `INVALID_ARGUMENT`, `SCRIPT_ERROR`,
 * `SCRIPT_TIMEOUT` or `CANCELLED`.
 *
 * The returned `output` is whatever the script `return`ed, sanitised via
 * `structuredClone` and bounded by `maxOutputBytes`; an oversized result comes back
 * as `{ __truncated: true, bytes, maxOutputBytes, preview }`.
 *
 * The script realm has `setTimeout`/`clearTimeout`/`setInterval`/`clearInterval`/
 * `queueMicrotask` and a `page.waitForTimeout(ms)` shim (see the module
 * docstring). Every timer handle is host-owned and cleared before this function
 * returns; `maxTimers` bounds how many may be live at once.
 */
export async function runUserScript(
  script: string,
  ctx: SandboxContext = {},
  opts: SandboxOptions = {},
): Promise<SandboxResult> {
  const startedAt = Date.now();
  const logs: string[] = [];
  // Ring buffer: a script may log tens of thousands of lines while `maxLogs`
  // stays small. `logs.shift()` on every line made that O(lines × maxLogs) and
  // dominated the run; once full, overwrite the oldest slot in O(1).
  let logHead = 0;
  const timeoutMs = normalizeTimeout(opts.timeoutMs);
  const maxLogs = normalizeLimit(opts.maxLogs, DEFAULT_MAX_LOGS, true);
  const maxOutputBytes = normalizeLimit(opts.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, false);
  const maxTimers = normalizeLimit(opts.maxTimers, DEFAULT_MAX_TIMERS, true);
  const filename = opts.filename?.trim() || SANDBOX_FILENAME;

  const finish = (result: { ok: boolean; output?: unknown; error?: AwkError }): SandboxResult => ({
    ok: result.ok,
    ...(result.output === undefined ? {} : { output: result.output }),
    logs: logHead === 0 ? [...logs] : [...logs.slice(logHead), ...logs.slice(0, logHead)],
    ...(result.error === undefined ? {} : { error: result.error }),
    durationMs: Date.now() - startedAt,
  });

  if (typeof script !== 'string') {
    return finish({
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'script must be a string', retryable: false },
    });
  }
  if (script.trim().length === 0) {
    return finish({
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'script must not be empty', retryable: false },
    });
  }

  const signal = opts.signal;
  if (signal?.aborted) {
    return finish({
      ok: false,
      error: { code: 'CANCELLED', message: 'script cancelled before it started', retryable: false },
    });
  }

  /* --- sandbox globals (all null-prototype: never object literals) --- */
  const sandbox: Record<string, unknown> = Object.create(null);

  const pushLine = (line: string): void => {
    if (maxLogs === 0) return;
    if (logs.length < maxLogs) {
      logs.push(line);
      return;
    }
    logs[logHead] = line;
    logHead = (logHead + 1) % maxLogs;
  };

  const pushLog = (level: SandboxLogLevel, args: unknown[]): void => {
    pushLine(`[${level}] ${formatLogArguments(args)}`);
  };

  /* --- sandbox timers: host-owned handles, sandbox-realm wrappers --- *
   *
   * The host allocates every handle so `finally` can guarantee none outlives the
   * run (in particular no interval keeps firing after `runUserScript` returns).
   * The bootstrap exposes sandbox-realm wrappers; the descriptors below never
   * return a host object (ids are numbers, failures are frozen null-prototype
   * descriptors), so a script cannot reach the host realm through a timer.
   */

  const trackedTimers = new Map<number, TrackedTimer>();
  let nextTimerId = 1;
  // Set before the timer sweep in `finally`; also stops late microtasks/sink
  // reports from mutating a result that has already been produced.
  let runFinished = false;
  /** `[unhandled] …` lines recorded for this run (logs, plus error details). */
  const containedRejections: string[] = [];

  const describeThrown = (error: unknown): string => {
    if (error === null || error === undefined) return String(error);
    if (typeof error === 'string') return error;
    if (typeof error === 'object' || typeof error === 'function') {
      try {
        const candidate = error as { name?: unknown; message?: unknown };
        const name = typeof candidate.name === 'string' ? candidate.name : '';
        const message = typeof candidate.message === 'string' ? candidate.message : '';
        if (message !== '') return name !== '' ? `${name}: ${message}` : message;
      } catch {
        return 'unprintable rejection';
      }
    }
    try {
      return safeStringify(error);
    } catch {
      return 'unprintable rejection';
    }
  };

  /** How many `[unhandled]` messages are captured in error details (logs keep all). */
  const MAX_CONTAINED_REJECTIONS = 200;
  let suppressedRejections = 0;

  const recordRejection = (message: string): void => {
    pushLine(`[unhandled] ${message}`);
    if (containedRejections.length < MAX_CONTAINED_REJECTIONS) containedRejections.push(message);
    else suppressedRejections += 1;
  };

  // Handed to a promise *returned by a timer callback* as its rejection handler.
  // Sealed: if a script returns a thenable and captures the handler, the captured
  // function has no prototype chain, so `.constructor.constructor(...)` stays
  // unreachable; it can only write a log line.
  const reportFromPromise = sealHostCallable((error: unknown): void => {
    if (runFinished) return;
    recordRejection(describeThrown(error));
  });

  const invokeSandboxCallback = (fn: unknown, args: unknown[]): void => {
    if (runFinished) return;
    try {
      const returned = (fn as (...callArgs: unknown[]) => unknown)(...args);
      if (returned === null || returned === undefined) return;
      if (typeof returned !== 'object' && typeof returned !== 'function') return;
      const thenFn = (returned as { then?: unknown }).then;
      if (typeof thenFn !== 'function') return;
      try {
        (thenFn as (onFulfilled: unknown, onRejected: unknown) => unknown).call(
          returned,
          undefined,
          reportFromPromise,
        );
      } catch {
        // A script-supplied thenable that throws from .then() is its own problem.
      }
    } catch (error) {
      // A throwing callback must be reported to the run, never escape as an
      // uncaught host exception (which would take down the DSH process).
      recordRejection(`timer callback threw: ${describeThrown(error)}`);
    }
  };

  const timerError = (message: string): Record<string, unknown> => freezeNullProto({ __awkTimerError: message });

  /**
   * Coerce a script-supplied value to a number **without ever throwing a host
   * Error across the boundary**.
   *
   * `Number(Symbol())` throws a *host-realm* `TypeError`; so does a `valueOf` that
   * returns a symbol, and a rethrown host Error would hand the script
   * `error.constructor.constructor` — the host `Function`. A throwing user
   * `valueOf` is swallowed here for the same reason (it becomes a 0 delay /
   * ignored id, not a host exception).
   */
  const coerceTimerNumber = (value: unknown): number => {
    try {
      if (typeof value === 'number') return value;
      return Number(value);
    } catch {
      return Number.NaN;
    }
  };

  const normalizeTimerDelay = (value: unknown): number => {
    const asNumber = coerceTimerNumber(value);
    if (!Number.isFinite(asNumber) || asNumber < 0) return 0;
    return Math.min(Math.floor(asNumber), MAX_TIMER_DELAY_MS);
  };

  const scheduleSandboxTimer = (
    kind: TrackedTimer['kind'],
    fn: unknown,
    ms: unknown,
    args: unknown,
  ): unknown => {
    try {
      if (runFinished) return timerError('AWK sandbox: timers are no longer available in this run');
      if (typeof fn !== 'function') return timerError(`AWK sandbox: ${kind} requires a callback function`);
      if (trackedTimers.size >= maxTimers) {
        return timerError(
          `AWK sandbox: timer limit exceeded (maxTimers=${maxTimers}); clear timers that already fired`,
        );
      }
      // `args` is a sandbox-realm array of sandbox values; copying it into a host
      // array keeps the values inside the callback invocation and never returns
      // them to the script.
      const argv: unknown[] = Array.isArray(args) ? (Array.prototype.slice.call(args) as unknown[]) : [];
      const delay = normalizeTimerDelay(ms);
      const id = nextTimerId;
      nextTimerId += 1;
      const fire = (): void => {
        // A timeout handle is done once it fires; removing it here keeps the live
        // count (and therefore `maxTimers`) accurate.
        if (kind === 'timeout') trackedTimers.delete(id);
        invokeSandboxCallback(fn, argv);
      };
      const handle = kind === 'timeout' ? setTimeout(fire, delay) : setInterval(fire, delay);
      trackedTimers.set(id, { kind, handle });
      return id;
    } catch {
      // Defence in depth: nothing host-realm may be thrown into the script realm.
      return timerError(`AWK sandbox: ${kind} could not be scheduled`);
    }
  };

  const clearTrackedTimer = (tracked: TrackedTimer): void => {
    if (tracked.kind === 'interval') clearInterval(tracked.handle);
    else clearTimeout(tracked.handle);
  };

  const clearSandboxTimer = (id: unknown): void => {
    try {
      const key = coerceTimerNumber(id);
      if (!Number.isFinite(key)) return;
      const tracked = trackedTimers.get(key);
      if (tracked === undefined) return;
      trackedTimers.delete(key);
      clearTrackedTimer(tracked);
    } catch {
      // Clearing a timer is best-effort; a host throw here must never reach the script.
    }
  };

  const clearAllSandboxTimers = (): void => {
    for (const tracked of trackedTimers.values()) clearTrackedTimer(tracked);
    trackedTimers.clear();
  };

  const queueSandboxMicrotask = (fn: unknown): unknown => {
    if (runFinished) return undefined;
    if (typeof fn !== 'function') return timerError('AWK sandbox: queueMicrotask requires a callback function');
    queueMicrotask(() => {
      invokeSandboxCallback(fn, []);
    });
    return undefined;
  };

  // Sink for the bootstrap's traced promises: it appends `[unhandled] …` to the
  // run's logs and keeps the recorded message for error details. Never throws.
  const reportRejection = sealHostCallable((message: unknown): void => {
    if (runFinished) return;
    let text: string;
    try {
      text = typeof message === 'string' ? message : describeThrown(message);
    } catch {
      text = 'unknown rejection';
    }
    if (text.length > 2_000) text = `${text.slice(0, 2_000)}…`;
    recordRejection(text);
  });

  const timerHostApi = Object.freeze({
    setTimeout: sealHostCallable((fn, ms, args) => scheduleSandboxTimer('timeout', fn, ms, args)),
    setInterval: sealHostCallable((fn, ms, args) => scheduleSandboxTimer('interval', fn, ms, args)),
    clearTimer: sealHostCallable((id) => {
      clearSandboxTimer(id);
    }),
    queueMicrotask: sealHostCallable((fn) => queueSandboxMicrotask(fn)),
  });

  sandbox.log = sealFunction(((...args: unknown[]): void => {
    pushLog('log', args);
  }) as unknown as (...args: never[]) => unknown);

  const consoleShim: Record<string, unknown> = Object.create(null);
  for (const level of LOG_LEVELS) {
    consoleShim[level] = sealFunction(((...args: unknown[]): void => {
      pushLog(level, args);
    }) as unknown as (...args: never[]) => unknown);
  }
  Object.defineProperty(sandbox, 'console', {
    value: Object.freeze(consoleShim),
    writable: false,
    configurable: false,
    enumerable: true,
  });

  // Host-side descriptors. The bootstrap below converts these into
  // sandbox-realm async wrappers and then deletes `__awkHost`.
  sandbox.__awkHost = Object.freeze({
    page: buildApiGlobal(
      ctx.page as unknown as Record<string, unknown> | undefined,
      PAGE_METHODS,
      'page',
      () => !runFinished,
    ),
    cdp: buildApiGlobal(
      ctx.cdp as unknown as Record<string, unknown> | undefined,
      CDP_METHODS,
      'cdp',
      () => !runFinished,
    ),
    timers: timerHostApi,
    reportRejection,
  });

  for (const [key, value] of Object.entries(ctx.globals ?? {})) {
    if (RESERVED_GLOBALS.has(key)) continue;
    sandbox[key] = sanitizeCrossRealm(value);
  }

  // Defense in depth: a defined-but-throwing accessor yields an explicit denial
  // message, and `configurable: false` stops the script from deleting the name and
  // falling through to a real host global.
  for (const denied of DENIED_GLOBALS) {
    if (Object.prototype.hasOwnProperty.call(sandbox, denied)) continue;
    Object.defineProperty(sandbox, denied, {
      get() {
        throw new Error(`AWK sandbox: access to "${denied}" is denied`);
      },
      configurable: false,
      enumerable: false,
    });
  }

  /* --- context --- */
  let context: ReturnType<typeof createContext>;
  try {
    context = createContext(sandbox, {
      name: 'awk-sandbox',
      // Decisive control for every sandbox-realm Function/eval route.
      codeGeneration: { strings: false, wasm: false },
    });
  } catch (error) {
    return finish({ ok: false, error: toAwkError(error, 'INTERNAL_ERROR') });
  }

  /* --- bootstrap: build sandbox-realm page/cdp wrappers --- */
  try {
    getBootstrapScript().runInContext(context, { timeout: 5_000, displayErrors: true });
  } catch (error) {
    return finish({
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: `Sandbox bootstrap failed: ${toAwkError(error, 'INTERNAL_ERROR').message}`,
        retryable: false,
        cause: error,
      },
    });
  }

  /* --- compile --- */
  let compiled: Script;
  try {
    compiled = new Script(wrapUserScript(script), {
      filename,
      // No importModuleDynamically callback => dynamic import fails closed with
      // ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING, reported by classifyThrown.
    });
  } catch (error) {
    const synth = classifyThrown(error);
    return finish({
      ok: false,
      error: {
        code: synth.code === 'SCRIPT_TIMEOUT' ? 'SCRIPT_ERROR' : synth.code,
        message: `Script failed to compile: ${synth.message}`,
        retryable: false,
        details: { ...(synth.details ?? {}), phase: 'compile' },
        cause: error,
      },
    });
  }

  /* --- run --- */
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;
  let aborted = false;

  /**
   * Let the microtask queue and any already-due host timers run before the logs
   * are snapshotted, so `[unhandled] …` reports from floating rejections and
   * throwing timer callbacks land in this run's result. Host-side `setImmediate`,
   * and wrapped so this step can never fail the run.
   */
  const settlePendingWork = async (): Promise<void> => {
    try {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    } catch {
      /* settling is best-effort; the run verdict is already decided */
    }
  };

  /** Record `[unhandled] …` lines alongside a failure (they are in `logs` too). */
  const withContainedRejections = (awkError: AwkError): AwkError => {
    if (containedRejections.length === 0 && suppressedRejections === 0) return awkError;
    return {
      ...awkError,
      details: {
        ...(awkError.details ?? {}),
        unhandledRejections: containedRejections.slice(0, 10),
        unhandledRejectionCount: containedRejections.length + suppressedRejections,
      },
    };
  };

  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new SandboxTimeoutError(`Script timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    const abortPromise = new Promise<never>((_resolve, reject) => {
      if (!signal) return;
      abortListener = () => {
        aborted = true;
        reject(new SandboxCancelledError('Script cancelled via AbortSignal'));
      };
      signal.addEventListener('abort', abortListener, { once: true });
    });

    // `timeout` aborts a *synchronous* infinite loop; the outer timer covers a
    // script that hangs on a pending await (e.g. a stuck host call).
    const execution = compiled.runInContext(context, {
      timeout: timeoutMs,
      breakOnSigint: true,
      displayErrors: true,
    }) as Promise<unknown>;

    const awaited = Promise.resolve(execution);
    // Attach a no-op handler so a late rejection (after we settle on timeout or
    // abort) never surfaces as an unhandled rejection.
    awaited.catch(() => {
      /* resolved via Promise.race, or intentionally abandoned on timeout */
    });

    const output = await Promise.race([awaited, timeoutPromise, abortPromise]);
    await settlePendingWork();
    return finish({ ok: true, output: sanitizeOutput(output, maxOutputBytes) });
  } catch (error) {
    // The in-VM `timeout` and the AbortSignal can fire almost simultaneously; an
    // explicit cancellation wins so callers can tell "user aborted" from "too slow".
    if (aborted) {
      return finish({
        ok: false,
        error: { code: 'CANCELLED', message: 'Script cancelled via AbortSignal', retryable: false },
      });
    }
    return finish({ ok: false, error: withContainedRejections(classifyThrown(error)) });
  } finally {
    // Stop any in-flight callback and make sure NO sandbox timer (especially an
    // interval) survives this call.
    runFinished = true;
    clearAllSandboxTimers();
    if (timer !== undefined) clearTimeout(timer);
    if (signal && abortListener) signal.removeEventListener('abort', abortListener);
  }
}

/**
 * `AwkResult`-returning wrapper around {@link runUserScript} for callers that
 * prefer the project-wide result convention.
 */
export async function runUserScriptResult(
  script: string,
  ctx: SandboxContext = {},
  opts: SandboxOptions = {},
): Promise<AwkResult<SandboxResult>> {
  const result = await runUserScript(script, ctx, opts);
  if (result.ok) return ok(result);
  return err(result.error?.code ?? 'SCRIPT_ERROR', result.error?.message ?? 'script failed', {
    retryable: result.error?.retryable ?? false,
    ...(result.error?.details ? { details: result.error.details } : {}),
    cause: result.error?.cause,
  });
}

/** Exposed for tests and tooling: the globals a sandbox context provides. */
export const SANDBOX_PAGE_METHODS = PAGE_METHODS;
export const SANDBOX_CDP_METHODS = CDP_METHODS;
export const SANDBOX_DENIED_GLOBALS = DENIED_GLOBALS;
