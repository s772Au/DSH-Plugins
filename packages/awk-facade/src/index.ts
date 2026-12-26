/**
 * @awk/facade — the unified tool outlet (CONTRACT.md §8).
 *
 * Exposes `WebSearch`, `WebFetch`, `WebScript`, `configure()` and
 * `toolDefinitions()`.
 *
 * ## Lazy dependency loading
 *
 * Sibling packages (`@awk/search`, `@awk/extract`, `@awk/script`, …) are built in
 * parallel and may legitimately be absent or unbuilt when this package compiles.
 * Two consequences shape the code below:
 *
 *  1. **No static type imports of sibling packages.** A `import type { X } from
 *     '@awk/search'` would make `tsc` fail with TS2307 whenever that package has no
 *     `dist/index.d.ts` yet. Option shapes are therefore mirrored structurally in
 *     `./types.ts`, which keeps the facade independently typecheckable.
 *  2. **No literal `import('@awk/x')` specifiers.** TypeScript resolves *literal*
 *     dynamic import specifiers and would again emit TS2307. Dependency loading
 *     goes through {@link loadDependency}, which takes the specifier as an
 *     ordinary `string` value (typed `any` by the compiler), so resolution happens
 *     purely at runtime.
 *
 * A missing or unbuildable dependency is never an exception: every entry point
 * returns `AwkResult` with `NOT_IMPLEMENTED` (CONTRACT.md §1.3, §1.2).
 */

import { err, ok, toAwkError } from '@awk/core';
import type { AwkErrorCode, AwkResult } from '@awk/core';

import { runUserScript } from './sandbox.js';
import { browserLaunchHint } from './browser-hints.js';
import {
  SandboxWorkerUnavailable,
  closeSandboxWorkers,
  isolatedSandboxAvailable,
  runUserScriptIsolated,
} from './sandbox-isolated.js';
import type { SandboxContext, SandboxOptions, SandboxResult } from './types.js';

/**
 * Default user-script execution: worker-isolated, inline as the fallback.
 *
 * The worker is what makes the 2026-10-28 crash class impossible (a floating
 * rejection from an `async function` intrinsic rejects in a thread that is not
 * the host). It needs a built `sandbox-worker.js` next to this module, so a
 * source-mode test run falls back to the in-process vm instead of failing;
 * `AWK_SANDBOX_INLINE=1` forces that path for debugging.
 */
export async function runScriptSandboxed(
  script: string,
  ctx: SandboxContext,
  options?: SandboxOptions,
): Promise<SandboxResult> {
  const forceInline = process.env.AWK_SANDBOX_INLINE === '1';
  if (!forceInline && isolatedSandboxAvailable()) {
    try {
      const result = await runUserScriptIsolated(script, ctx, options ?? {});
      // The isolated runner reports a wall-clock timeout as the generic
      // `TIMEOUT`; the sandbox contract (`runUserScript` and the inline
      // fallback) uses `SCRIPT_TIMEOUT`. Normalise at the facade boundary so a
      // caller cannot tell which execution path ran.
      if (!result.ok && result.error?.code === 'TIMEOUT') {
        return { ...result, error: { ...result.error, code: 'SCRIPT_TIMEOUT' } };
      }
      return result;
    } catch (error) {
      if (!(error instanceof SandboxWorkerUnavailable)) throw error;
      // Fall through: no worker available in this environment.
    }
  }
  return await runUserScript(script, ctx, options ?? {});
}
import type {
  ExtractConfig,
  ExtractResult,
  ExtractionPipelineLike,
  GlobalConfig,
  HtmlFetcherLike,
  ISessionPoolLike,
  JSONSchema,
  ModelProvider,
  RawFetchOptions,
  RawFetchResult,
  ResolvedGlobalConfig,
  ScriptRunOptions,
  ScriptRunResult,
  ScriptSessionLike,
  SearchOptions,
  SearchResponse,
  SearchServiceConfig,
  DeferredSearchService,
  SearchServiceLike,
  SecurityGateConfig,
  SessionPoolConfig,
  SessionPoolConnectorDiagnostics,
  ToolDefinition,
  WebFetchTool,
  WebScriptTool,
  WebSearchTool,
  WorkflowCallOptions,
  WorkflowOptions,
  WorkflowResult,
} from './types.js';

/* ------------------------------------------------------------------ *
 * Constants
 * ------------------------------------------------------------------ */

export const FACADE_VERSION = '0.1.0';

/**
 * Specifiers tried, in order, for each optional sibling package.
 *
 * `packages/awk-script` currently declares the name `@awk-script/core`; the
 * install-time link is named after the dependency key, so try both.
 */
const DEPENDENCY_SPECIFIERS = {
  search: ['@awk/search'],
  security: ['@awk/security'],
  extract: ['@awk/extract'],
  script: ['@awk/script', '@awk-script/core'],
} as const satisfies Record<string, readonly string[]>;

type DependencyName = keyof typeof DEPENDENCY_SPECIFIERS;

/** Default budgets, mirroring CONTRACT.md §3/§5/§7 defaults. */
const DEFAULTS = {
  searchMaxResults: 10,
  searchTimeoutMs: 20_000,
  extractTimeoutMs: 30_000,
  scriptTimeoutMs: 30_000,
  workflowTimeoutMs: 120_000,
  workflowMaxSteps: 20,
  workflowSnapshotMaxChars: 4_000,
} as const;

/* ------------------------------------------------------------------ *
 * Global configuration (CONTRACT.md §8 `configure`)
 * ------------------------------------------------------------------ */

let globalConfig: ResolvedGlobalConfig = { version: 1 };
let configGeneration = 0;

/** Cached, lazily created service/pipeline instances; invalidated by `configure`. */
const cache: {
  generation: number;
  searchService: SearchServiceLike | null;
  extractionPipeline: ExtractionPipelineLike | null;
  rawFetcher: HtmlFetcherLike | null;
  sessionPool: ISessionPoolLike | null;
  securityGate: unknown;
} = {
  generation: -1,
  searchService: null,
  extractionPipeline: null,
  rawFetcher: null,
  sessionPool: null,
  securityGate: undefined,
};

function invalidateCache(): void {
  cache.generation = configGeneration;
  cache.searchService = null;
  cache.extractionPipeline = null;
  cache.rawFetcher = null;
  cache.sessionPool = null;
  cache.securityGate = undefined;
}

/** Grace period for one cached service to close during teardown. */
const CLOSE_TIMEOUT_MS = 5_000;

/**
 * Close one cached service, bounded so a wedged browser cannot hang shutdown.
 *
 * Every cached service owns process-level resources (an HTTP agent, a browser,
 * a renderer). Dropping the reference without closing it leaks the resource —
 * and a leaked Playwright browser keeps the Node event loop alive, which is how
 * a "successful" CLI shutdown turned into an indefinite hang. The timeout keeps
 * the failure mode bounded even when the browser never answers.
 */
async function closeServiceBounded(service: unknown): Promise<void> {
  const close = (service as { close?: unknown } | null | undefined)?.close;
  if (typeof close !== 'function') return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve((close as () => Promise<void>).call(service)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    /* best-effort teardown: a failed close must not block the caller */
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Close and drop every cached service.
 *
 * The references are cleared *before* awaiting the closes, so no new caller can
 * observe a service that is already shutting down. Used by `configure()` (a
 * settings change must rebuild the browser/proxy identities, not leak them) and
 * by {@link closeFacade} (plugin unload).
 */
async function closeCachedServices(): Promise<void> {
  const closing = [
    cache.searchService,
    cache.extractionPipeline,
    cache.rawFetcher,
    cache.sessionPool,
    cache.securityGate,
  ];
  cache.searchService = null;
  cache.extractionPipeline = null;
  cache.rawFetcher = null;
  cache.sessionPool = null;
  cache.securityGate = undefined;
  await Promise.all(closing.map(service => closeServiceBounded(service)));
}

/**
 * Release every process-level resource this facade owns and drop the global
 * configuration.
 *
 * The host calls this when the plugin entry is disposed (profile reload,
 * settings-driven row re-apply, or process teardown). Without it, the browser
 * launched for `web_script` outlives the plugin: the process keeps the
 * Playwright child alive and a headless CLI never exits naturally.
 */
export async function closeFacade(): Promise<void> {
  await closeCachedServices();
  // Warm sandbox workers are process-level resources too: release their threads
  // on plugin unload instead of leaving parked workers behind.
  await closeSandboxWorkers();
  globalConfig = { version: 1 };
  configGeneration += 1;
  invalidateCache();
  succeededModules.clear();
}

function ensureCacheGeneration(): void {
  if (cache.generation !== configGeneration) invalidateCache();
}

/** Read the current global configuration (diagnostic helper; returns a copy). */
export function getConfig(): ResolvedGlobalConfig {
  return structuredClone(globalConfig) as ResolvedGlobalConfig;
}

/**
 * Per-connector browser snapshot: one entry per `mode|endpoint|profile` the pool
 * has talked to, with `connected`, `connects`, `launches`, `reconnects` and
 * `lastError`. Empty when no browser ran (or after `closeFacade()`).
 *
 * This is the pollable counterpart of `AWK_DEBUG_BROWSER=1`: a routed pool with
 * two consoles answers "which one did this agent actually reach, and how many
 * reconnects did it take?" without a trace channel.
 */
export function browserDiagnostics(): SessionPoolConnectorDiagnostics[] {
  const pool = cache.sessionPool;
  if (pool === null) return [];
  const read = pool.browserDiagnostics;
  return typeof read === 'function' ? read.call(pool) : [];
}

/**
 * Clear the global configuration and every cached service.
 * Intended for tests and for embedders that need to re-initialise from scratch.
 */
export function resetFacade(): void {
  globalConfig = { version: 1 };
  configGeneration += 1;
  invalidateCache();
  succeededModules.clear();
  void closeSandboxWorkers();
}

/* ------------------------------------------------------------------ *
 * Result helpers — the facade never throws (CONTRACT.md §1.3)
 * ------------------------------------------------------------------ */

function failure(
  code: AwkErrorCode,
  message: string,
  details?: Record<string, unknown>,
  cause?: unknown,
): AwkResult<never> {
  return err(code, message, { retryable: false, ...(details ? { details } : {}), cause });
}

/** Convert any thrown value into an `AwkResult` failure. */
function caught(error: unknown, fallback: AwkErrorCode, context: string): AwkResult<never> {
  const awkError = toAwkError(error, fallback);
  // The stage name belongs in diagnostics, not in front of the sentence the
  // operator needs to read. Prefixing produced
  //   INTERNAL_ERROR - createPipeline failed: proxy credentials are incomplete: …
  // where the only useful part was the tail, and the code was wrong on top of it
  // (a settings typo is not an internal error). Keep the message as the error
  // wrote it and carry the stage structurally.
  return err(awkError.code, awkError.message, {
    retryable: awkError.retryable,
    details: { ...(awkError.details ?? {}), stage: context },
    cause: error,
  });
}

/* ------------------------------------------------------------------ *
 * Lazy module loading
 * ------------------------------------------------------------------ */

/** Modules successfully imported in this process; failures are not cached. */
const succeededModules = new Map<DependencyName, Record<string, unknown>>();

function describeImportFailure(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? `${code}: ${error.message}` : error.message;
  }
  return String(error);
}

/**
 * Import the first specifier that resolves.
 *
 * The specifier is a runtime `string`, never a literal, so `tsc` does not attempt
 * to resolve `@awk/*` at compile time (see the module docstring). Import failures
 * — module not found, unbuilt `dist`, syntax error in a half-finished sibling
 * package — all become `NOT_IMPLEMENTED`.
 */
async function loadDependency(dependency: DependencyName): Promise<AwkResult<Record<string, unknown>>> {
  const cached = succeededModules.get(dependency);
  if (cached !== undefined) return ok(cached);

  const specifiers = DEPENDENCY_SPECIFIERS[dependency];
  const failures: string[] = [];

  for (const specifier of specifiers) {
    try {
      // Deliberately a variable: keeps tsc from resolving the sibling package.
      const imported: unknown = await import(specifier);
      if (imported === null || typeof imported !== 'object') {
        failures.push(`${specifier}: module has no exports`);
        continue;
      }
      const moduleRecord = imported as Record<string, unknown>;
      succeededModules.set(dependency, moduleRecord);
      return ok(moduleRecord);
    } catch (error) {
      failures.push(`${specifier}: ${describeImportFailure(error)}`);
    }
  }

  return err(
    'NOT_IMPLEMENTED',
    `@awk/${dependency} is not available (${failures.join(' | ')}). ` +
      `Tried: ${specifiers.join(', ')}. Install/build it inside its package directory and retry.`,
    { retryable: false, details: { dependency, attempted: [...specifiers], failures } },
  );
}

/** Find the first callable export among `names`, also checking the default export. */
function resolveExport(
  moduleRecord: Record<string, unknown>,
  names: readonly string[],
): ((...args: never[]) => unknown) | null {
  const scopes: Record<string, unknown>[] = [moduleRecord];
  const defaultExport = moduleRecord.default;
  if (defaultExport !== null && typeof defaultExport === 'object') {
    scopes.push(defaultExport as Record<string, unknown>);
  }
  for (const scope of scopes) {
    for (const name of names) {
      const candidate = scope[name];
      if (typeof candidate === 'function') return candidate as (...args: never[]) => unknown;
    }
  }
  return null;
}

function exportNames(moduleRecord: Record<string, unknown>): string[] {
  return Object.keys(moduleRecord).slice(0, 20);
}

/* ------------------------------------------------------------------ *
 * Shared services
 * ------------------------------------------------------------------ */

/**
 * The SSRF guard pre-resolves a hostname to decide whether the target is
 * private. That is right for a direct connection and *wrong* for a proxy exit:
 * the proxy resolves the name itself, and a fake-ip resolver (FlClash / mihomo
 * in `enhanced-mode: fake-ip`) answers with a reserved stub — so pre-resolving
 * turns every proxied host into an apparent private target. `@awk/security`
 * exposes `ssrf.trustProxyResolver` for exactly this case; the facade simply
 * never set it, which means the proxy modes shipped with the guard fighting
 * them.
 *
 * Exported so the rule can be tested directly: the signal is "a proxy server is
 * configured" (`GlobalConfig.proxy` only exists when the operator turned a proxy
 * section on — the host resolves `enabled` + `mode` into it), not "some proxy
 * field appears somewhere". An explicit `trustProxyResolver` always wins.
 */
export function securityGateConfigWithProxyTrust(
  security: SecurityGateConfig | undefined,
  proxy: { server?: string } | undefined,
): SecurityGateConfig | undefined {
  const server = typeof proxy?.server === 'string' ? proxy.server.trim() : '';
  // No exit configured: the local answer *is* the address that gets dialled, so
  // the default pre-resolution check stays exactly right.
  if (server === '') return security;
  const ssrf = security?.ssrf ?? {};
  if (Object.hasOwn(ssrf, 'trustProxyResolver')) return security;
  return { ...(security ?? {}), ssrf: { ...ssrf, trustProxyResolver: true } };
}

async function sharedSecurityGate(): Promise<AwkResult<unknown>> {
  ensureCacheGeneration();
  if (cache.securityGate !== undefined) return ok(cache.securityGate);

  const loaded = await loadDependency('security');
  if (!loaded.ok) return loaded;

  const factory = resolveExport(loaded.value, ['createSecurityGate']);
  if (factory === null) {
    return failure('NOT_IMPLEMENTED', '@awk/security does not export createSecurityGate()', {
      dependency: 'security',
      exports: exportNames(loaded.value),
    });
  }

  try {
    const gateConfig = securityGateConfigWithProxyTrust(globalConfig.security, globalConfig.proxy);
    const gate = (factory as (config?: SecurityGateConfig) => unknown)(gateConfig);
    if (!gate || typeof (gate as { checkRequest?: unknown }).checkRequest !== 'function') {
      return failure('INTERNAL_ERROR', 'Missing URL policy');
    }
    cache.securityGate = gate;
    return ok(gate);
  } catch (error) {
    return caught(error, 'INTERNAL_ERROR', 'createSecurityGate failed');
  }
}

/* ------------------------------------------------------------------ *
 * WebSearch (CONTRACT.md §3 / §8)
 * ------------------------------------------------------------------ */

function instantiateSearchService(
  moduleRecord: Record<string, unknown>,
  config?: Partial<SearchServiceConfig>,
): SearchServiceLike | null {
  // Prefer the constructor: `@awk/search`'s `createSearchService(path)` is an
  // async helper that takes a *config file path*, not an options object.
  const ctor = moduleRecord.SearchService;
  if (typeof ctor === 'function') {
    const Service = ctor as new (c?: Partial<SearchServiceConfig>) => SearchServiceLike;
    return new Service(config);
  }
  // Fall back to a factory only when it is synchronous.
  const factory = resolveExport(moduleRecord, ['createSearchService']);
  if (factory !== null) {
    const produced = (factory as (c?: Partial<SearchServiceConfig>) => unknown)(config);
    if (produced && typeof (produced as SearchServiceLike).search === 'function') {
      return produced as SearchServiceLike;
    }
  }
  return null;
}

async function initSearchService(service: SearchServiceLike): Promise<AwkResult<void>> {
  if (typeof service.init !== 'function') return ok(undefined);
  try {
    const initialized = await service.init();
    if (initialized && initialized.ok === false) {
      return err(initialized.error.code, `@awk/search init() failed: ${initialized.error.message}`, {
        retryable: initialized.error.retryable,
        ...(initialized.error.details ? { details: initialized.error.details } : {}),
      });
    }
    return ok(undefined);
  } catch (error) {
    return caught(error, 'INTERNAL_ERROR', '@awk/search init() threw');
  }
}

async function sharedSearchService(): Promise<AwkResult<SearchServiceLike>> {
  ensureCacheGeneration();
  if (cache.searchService) return ok(cache.searchService);

  const loaded = await loadDependency('search');
  if (!loaded.ok) return loaded as AwkResult<SearchServiceLike>;

  let service: SearchServiceLike | null;
  try {
    service = instantiateSearchService(loaded.value, globalConfig.search);
  } catch (error) {
    return caught(error, 'INTERNAL_ERROR', 'createSearchService failed');
  }
  if (service === null) {
    return failure('NOT_IMPLEMENTED', '@awk/search exports neither createSearchService() nor SearchService', {
      dependency: 'search',
      exports: exportNames(loaded.value),
    });
  }

  const initialized = await initSearchService(service);
  if (!initialized.ok) return initialized as AwkResult<SearchServiceLike>;

  cache.searchService = service;
  return ok(service);
}

/**
 * Deferred `SearchService` returned by `WebSearch.create`.
 *
 * CONTRACT.md §8 declares `create()` as synchronous while sibling packages are ESM
 * and can only be reached through `await import()`. `create()` therefore returns a
 * handle that binds to the real service on first use. Every method still returns
 * `AwkResult`, and `init()` performs the binding — surfacing `NOT_IMPLEMENTED`
 * when `@awk/search` is unavailable, which matches the lazy-initialisation pattern
 * CONTRACT.md §3 already prescribes.
 */
function createDeferredSearchService(config?: Partial<SearchServiceConfig>): DeferredSearchService {
  let bound: SearchServiceLike | null = null;

  const bind = async (): Promise<AwkResult<SearchServiceLike>> => {
    if (bound) return ok(bound);

    const loaded = await loadDependency('search');
    if (!loaded.ok) return loaded as AwkResult<SearchServiceLike>;

    let service: SearchServiceLike | null;
    try {
      service = instantiateSearchService(loaded.value, config);
    } catch (error) {
      return caught(error, 'INTERNAL_ERROR', 'createSearchService(config) failed');
    }
    if (service === null) {
      return failure('NOT_IMPLEMENTED', '@awk/search exports neither createSearchService() nor SearchService', {
        dependency: 'search',
        exports: exportNames(loaded.value),
      });
    }
    bound = service;
    return ok(service);
  };

  return {
    async init(): Promise<AwkResult<void>> {
      const service = await bind();
      if (!service.ok) return service as AwkResult<void>;
      return initSearchService(service.value);
    },
    async search(request: { query: string; options?: SearchOptions }): Promise<AwkResult<SearchResponse>> {
      const service = await bind();
      if (!service.ok) return service as AwkResult<SearchResponse>;
      try {
        // `SearchServiceLike.search` resolves to a bare `SearchResponse` (see the
        // interface), so the envelope is built here. Forwarding it unchanged was
        // the bug: `result.ok` was undefined and every caller that checks the
        // envelope reported failure for a search that had worked.
        return await service.value.search(request);
      } catch (error) {
        // CONTRACT.md §3: when every backend fails, report ALL_BACKENDS_FAILED.
        const message = error instanceof Error ? error.message : String(error);
        if (/all backends failed/i.test(message)) {
          return failure('ALL_BACKENDS_FAILED', message, { cause: message });
        }
        return caught(error, 'INTERNAL_ERROR', '@awk/search search() threw');
      }
    },
    async getBackendStatus(): Promise<AwkResult<Record<string, unknown>>> {
      const service = await bind();
      if (!service.ok) return service as AwkResult<Record<string, unknown>>;
      if (typeof service.value.getBackendStatus !== 'function') {
        return failure('NOT_IMPLEMENTED', '@awk/search service has no getBackendStatus()');
      }
      try {
        return await service.value.getBackendStatus();
      } catch (error) {
        return caught(error, 'INTERNAL_ERROR', '@awk/search getBackendStatus() threw');
      }
    },
    async close(): Promise<void> {
      if (!bound) return;
      try {
        await bound.close();
      } catch {
        /* close() is best-effort */
      }
    },
  };
}

async function performSearch(query: string, opts?: SearchOptions): Promise<AwkResult<SearchResponse>> {
  if (typeof query !== 'string' || query.trim().length === 0) {
    return failure('INVALID_QUERY', 'query must be a non-empty string', { query });
  }

  const service = await sharedSearchService();
  if (!service.ok) return service;

  const options: SearchOptions = {
    maxResults: DEFAULTS.searchMaxResults,
    timeoutMs: DEFAULTS.searchTimeoutMs,
    ...(globalConfig.search?.defaults ?? {}),
    ...(opts ?? {}),
  };

  try {
    // Same as the deferred service above: build the envelope here.
    return await service.value.search({ query, options });
  } catch (error) {
    // CONTRACT.md §3: every backend failing is ALL_BACKENDS_FAILED, not INTERNAL.
    const message = error instanceof Error ? error.message : String(error);
    if (/all backends failed/i.test(message)) {
      return failure('ALL_BACKENDS_FAILED', message);
    }
    return caught(error, 'INTERNAL_ERROR', '@awk/search search() threw');
  }
}

const WebSearch: WebSearchTool = Object.assign(
  (query: string, opts?: SearchOptions): Promise<AwkResult<SearchResponse>> => performSearch(query, opts),
  {
    create: (config?: Partial<SearchServiceConfig>): DeferredSearchService => createDeferredSearchService(config),
  },
);

/* ------------------------------------------------------------------ *
 * WebFetch (CONTRACT.md §5 / §8)
 * ------------------------------------------------------------------ */

function buildExtractConfig(opts?: Partial<ExtractConfig>): Partial<ExtractConfig> {
  const base: Partial<ExtractConfig> = { ...(globalConfig.extract ?? {}) };
  if (opts) {
    for (const [key, value] of Object.entries(opts)) {
      if (value !== undefined) (base as Record<string, unknown>)[key] = value;
    }
  }
  if (base.timeoutMs === undefined) base.timeoutMs = DEFAULTS.extractTimeoutMs;
  return base;
}

async function sharedExtractionPipeline(): Promise<AwkResult<ExtractionPipelineLike>> {
  ensureCacheGeneration();
  if (cache.extractionPipeline) return ok(cache.extractionPipeline);

  const loaded = await loadDependency('extract');
  if (!loaded.ok) return loaded as AwkResult<ExtractionPipelineLike>;

  const factory = resolveExport(loaded.value, ['createPipeline']);
  if (factory === null) {
    return failure('NOT_IMPLEMENTED', '@awk/extract does not export createPipeline()', {
      dependency: 'extract',
      exports: exportNames(loaded.value),
    });
  }

  const gate = await sharedSecurityGate();
  if (!gate.ok) return gate;
  const security = gate.value;

  // The exit the scrape should leave from. `@awk/extract` binds it for both
  // paths: the HTTP fetcher dials it per request, the playwright fetcher at
  // browser launch. Omitting it keeps the direct connection the pipeline had.
  // `mapConfig` writes this key on every call, so its presence — not its
  // truthiness — is what says "route through this exit". Falling through to
  // `globalConfig.proxy` when it is `undefined` resurrected a proxy the operator
  // had just switched off.
  const proxy =
    globalConfig.extract !== undefined && Object.hasOwn(globalConfig.extract, 'proxy')
      ? globalConfig.extract.proxy
      : globalConfig.proxy;

  try {
    const pipeline = (factory as (opts?: Record<string, unknown>) => ExtractionPipelineLike)({
      ...(security === undefined ? {} : { security }),
      ...(proxy === undefined ? {} : { proxy }),
      ...(globalConfig.extract?.launchOptions === undefined
        ? {}
        : { launchOptions: globalConfig.extract.launchOptions }),
    });
    cache.extractionPipeline = pipeline;
    return ok(pipeline);
  } catch (error) {
    return caught(error, 'INTERNAL_ERROR', 'createPipeline failed');
  }
}

async function performFetch(url: string, opts?: Partial<ExtractConfig>): Promise<AwkResult<ExtractResult>> {
  if (typeof url !== 'string' || url.trim().length === 0) {
    return failure('INVALID_ARGUMENT', 'url must be a non-empty string', { url });
  }

  const pipeline = await sharedExtractionPipeline();
  if (!pipeline.ok) return pipeline as AwkResult<ExtractResult>;

  try {
    return await pipeline.value.run(url, buildExtractConfig(opts));
  } catch (error) {
    return caught(error, 'EXTRACTION_FAILED', `WebFetch(${url}) threw`);
  }
}

async function performRawFetch(url: string, opts?: RawFetchOptions): Promise<AwkResult<RawFetchResult>> {
  if (typeof url !== 'string' || url.trim().length === 0) {
    return failure('INVALID_ARGUMENT', 'url must be a non-empty string', { url });
  }

  ensureCacheGeneration();

  if (!cache.rawFetcher) {
    const loaded = await loadDependency('extract');
    if (!loaded.ok) return loaded as AwkResult<RawFetchResult>;

    const factory = resolveExport(loaded.value, ['createHttpFetcher']);
    if (factory === null) {
      return failure('NOT_IMPLEMENTED', '@awk/extract does not export createHttpFetcher()', {
        dependency: 'extract',
        exports: exportNames(loaded.value),
      });
    }

    const gate = await sharedSecurityGate();
    if (!gate.ok) return gate;
    const security = gate.value;
    try {
      cache.rawFetcher = (factory as (security?: unknown, options?: unknown) => HtmlFetcherLike)(
        security,
      );
    } catch (error) {
      return caught(error, 'INTERNAL_ERROR', 'createHttpFetcher failed');
    }
  }

  const config = buildExtractConfig({
    ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts?.maxBytes !== undefined ? { maxHtmlBytes: opts.maxBytes } : {}),
  });

  try {
    const result = await cache.rawFetcher.fetch(url, config as ExtractConfig);
    return result as AwkResult<RawFetchResult>;
  } catch (error) {
    return caught(error, 'NETWORK_ERROR', `WebFetch.raw(${url}) threw`);
  }
}

const WebFetch: WebFetchTool = Object.assign(
  (url: string, opts?: Partial<ExtractConfig>): Promise<AwkResult<ExtractResult>> => performFetch(url, opts),
  {
    raw: (url: string, opts?: RawFetchOptions): Promise<AwkResult<RawFetchResult>> => performRawFetch(url, opts),
  },
);

/* ------------------------------------------------------------------ *
 * WebScript (CONTRACT.md §7 / §8)
 * ------------------------------------------------------------------ */

interface WorkflowEngineLike {
  run(instruction: string, opts: WorkflowOptions): Promise<AwkResult<WorkflowResult>>;
}


async function sharedSessionPool(config?: Partial<SessionPoolConfig>): Promise<AwkResult<ISessionPoolLike>> {
  ensureCacheGeneration();
  if (cache.sessionPool) return ok(cache.sessionPool);

  const loaded = await loadDependency('script');
  if (!loaded.ok) return loaded as AwkResult<ISessionPoolLike>;

  const factory = resolveExport(loaded.value, ['createSessionPool']);
  if (factory === null) {
    return failure('NOT_IMPLEMENTED', '@awk/script does not export createSessionPool()', {
      dependency: 'script',
      exports: exportNames(loaded.value),
    });
  }

  const merged: Partial<SessionPoolConfig> = { ...(globalConfig.script ?? {}), ...(config ?? {}) };


  let pool: ISessionPoolLike;
  try {
    // `humanize` is a sibling of `config` in `SessionPoolOptions`, not a member
    // of `SessionPoolConfig`. Passing it inside `merged` made the switch look
    // applied while the pool ignored it, so it is forwarded on the options bag.
    const humanize = globalConfig.humanize?.enabled;
    // Browser sessions leave from the same exit as the fetches; `@awk/script`
    // takes it as a sibling of `config`, not inside `SessionPoolConfig`.
    const exit =
      globalConfig.extract !== undefined && Object.hasOwn(globalConfig.extract, 'proxy')
        ? globalConfig.extract.proxy
        : globalConfig.proxy;
    // Every scripted navigation must be judged by the same gate as `web_fetch`:
    // `page.goto` follows redirects itself and accepts schemes/hosts the fetch
    // path never sees, so `@awk/script` takes this hook and calls it before
    // navigating. Fail closed (keep only the package's built-in scheme/host
    // checks) when the security package is unavailable.
    let allowUrl: ((url: string) => Promise<boolean>) | undefined;
    const gate = await sharedSecurityGate();
    if (!gate.ok) return gate;
    if (gate.value !== null && typeof gate.value === 'object') {
      const checkRequest = (gate.value as { checkRequest?: unknown }).checkRequest;
      if (typeof checkRequest === 'function') {
        const check = checkRequest as (url: string) => Promise<AwkResult<unknown>>;
        allowUrl = async (url: string): Promise<boolean> => {
          try {
            const verdict = await check(url);
            return verdict.ok === true;
          } catch {
            return false;
          }
        };
      }
    }
    const poolOptions = {
      config: merged,
      ...(humanize !== undefined ? { humanize: { enabled: humanize } } : {}),
      ...(exit !== undefined ? { defaultProxy: exit } : {}),
      // The async gate above already applies the full SSRF policy (including the
      // operator's `allowLoopback` / `allowPrivateIps`). The package's built-in
      // synchronous check is *stricter* than that policy — it always refuses
      // loopback literals — so keeping it in "strict" mode made
      // `security.ssrf.allowLoopback: true` unreachable for `page.goto` while the
      // fetch path honoured it. Delegate to the gate when it exists; without a
      // gate the package's strict check stays in force (fail closed).
      ...(allowUrl !== undefined ? { allowUrl, navigationPolicy: 'permissive' as const } : {}),
    };
    pool = (factory as (c?: Partial<SessionPoolConfig> | typeof poolOptions) => ISessionPoolLike)(poolOptions);
  } catch (error) {
    return caught(error, 'INTERNAL_ERROR', 'createSessionPool failed');
  }

  cache.sessionPool = pool;
  return ok(pool);
}

async function acquireSession(
  pool: ISessionPoolLike,
): Promise<AwkResult<ScriptSessionLike>> {
  try {
    const acquired = await pool.acquire({});
    if (!acquired || acquired.ok === false) {
      const acquireError = acquired && acquired.ok === false ? acquired.error : undefined;
      const message = acquireError?.message ?? 'no session returned';
      return err(
        acquireError?.code ?? 'SCRIPT_ERROR',
        // A missing browser binary is a resolution problem, and the raw message does
        // not say which setting chose the client - see `browser-hints.ts`.
        `Failed to acquire a browser session: ${message}${browserLaunchHint(message)}`,
        {
          retryable: acquireError?.retryable ?? false,
          ...(acquireError?.details ? { details: acquireError.details } : {}),
        },
      );
    }
    return ok(acquired.value);
  } catch (error) {
    return caught(error, 'SCRIPT_ERROR', 'session acquire threw');
  }
}

/**
 * `WebScript.run` — one-shot script against a pooled browser session
 * (CONTRACT.md §8). The script executes inside the restricted sandbox from
 * `./sandbox.ts` with only `page`, `cdp` and `log` in scope.
 *
 * Returns `ok(ScriptRunResult)` for both script success and script failure, since
 * `ScriptRunResult.ok` carries the script verdict (CONTRACT.md §8). Only failures
 * to *set up* the run (no dependency, no session) are `ok: false` at the
 * `AwkResult` level.
 */
async function performScriptRun(script: string, opts?: ScriptRunOptions): Promise<AwkResult<ScriptRunResult>> {
  if (typeof script !== 'string' || script.trim().length === 0) {
    return failure('INVALID_ARGUMENT', 'script must be a non-empty string');
  }

  const notes: string[] = [];
  const pool = await sharedSessionPool();
  if (!pool.ok) return pool as AwkResult<ScriptRunResult>;

  const session = await acquireSession(pool.value);
  if (!session.ok) return session as AwkResult<ScriptRunResult>;

  try {
    // `startUrl` is part of the documented tool surface; honour it for a
    // one-shot script too, not just for workflow mode.
    if (typeof opts?.startUrl === 'string' && opts.startUrl.trim() !== '') {
      const navigated = await session.value.basic.goto(opts.startUrl.trim(), {
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });
      if (navigated.ok !== true) {
        notes.push(`startUrl navigation failed: ${navigated.error.code} ${navigated.error.message}`);
      }
    }
    const result = await runScriptSandboxed(
      script,
      { page: session.value.basic, cdp: session.value.cdp },
      {
        timeoutMs: opts?.timeoutMs ?? DEFAULTS.scriptTimeoutMs,
        ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
      },
    );

    const logs = [...notes.map((note) => `[warn] ${note}`), ...result.logs];

    return ok({
      ok: result.ok,
      ...(result.output === undefined ? {} : { output: result.output }),
      logs,
      ...(result.error === undefined ? {} : { error: result.error }),
      durationMs: result.durationMs,
    });
  } finally {
    try {
      await pool.value.release(session.value.id);
    } catch {
      /* release is best-effort; a leaked context shows up in pool.stats() */
    }
  }
}

async function performSession(opts?: Partial<SessionPoolConfig>): Promise<AwkResult<ScriptSessionLike>> {
  const pool = await sharedSessionPool(opts);
  if (!pool.ok) return pool as AwkResult<ScriptSessionLike>;
  return acquireSession(pool.value);
}

async function performWorkflow(
  instruction: string,
  opts: WorkflowCallOptions,
): Promise<AwkResult<WorkflowResult>> {
  if (typeof instruction !== 'string' || instruction.trim().length === 0) {
    return failure('INVALID_ARGUMENT', 'instruction must be a non-empty string');
  }
  if (opts === null || typeof opts !== 'object' || opts.provider === undefined) {
    return failure('INVALID_ARGUMENT', 'workflow requires a ModelProvider via opts.provider');
  }

  const loaded = await loadDependency('script');
  if (!loaded.ok) return loaded as AwkResult<WorkflowResult>;

  const engineFactory = resolveExport(loaded.value, ['createWorkflowEngine']);
  if (engineFactory === null) {
    return failure('NOT_IMPLEMENTED', '@awk/script does not export createWorkflowEngine()', {
      dependency: 'script',
      exports: exportNames(loaded.value),
    });
  }

  const pool = await sharedSessionPool();
  if (!pool.ok) return pool as AwkResult<WorkflowResult>;

  let session = opts.session ?? null;
  let ownsSession = false;

  if (session === null) {
    const acquired = await acquireSession(pool.value);
    if (!acquired.ok) return acquired as AwkResult<WorkflowResult>;
    session = acquired.value;
    ownsSession = true;
  }

  try {
    const engine = (
      engineFactory as (o: {
        provider: ModelProvider;
        pool: ISessionPoolLike;
        humanize?: Record<string, unknown>;
      }) => WorkflowEngineLike
    )({ provider: opts.provider, pool: pool.value });

    const workflowOptions: WorkflowOptions = {
      maxSteps: opts.maxSteps ?? DEFAULTS.workflowMaxSteps,
      timeoutMs: opts.timeoutMs ?? DEFAULTS.workflowTimeoutMs,
      snapshotMaxChars: opts.snapshotMaxChars ?? DEFAULTS.workflowSnapshotMaxChars,
      selfHealing: opts.selfHealing ?? true,
      exposeExpertOnFailure: opts.exposeExpertOnFailure ?? true,
      session,
      ...(opts.startUrl !== undefined ? { startUrl: opts.startUrl } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    };

    return await engine.run(instruction, workflowOptions);
  } catch (error) {
    return caught(error, 'MODEL_ERROR', 'workflow engine threw');
  } finally {
    if (ownsSession) {
      try {
        await pool.value.release(session.id);
      } catch {
        /* best-effort */
      }
    }
  }
}

const WebScript: WebScriptTool = {
  run: (script: string, opts?: ScriptRunOptions): Promise<AwkResult<ScriptRunResult>> =>
    performScriptRun(script, opts),
  session: (opts?: Partial<SessionPoolConfig>): Promise<AwkResult<ScriptSessionLike>> => performSession(opts),
  workflow: (instruction: string, opts: WorkflowCallOptions): Promise<AwkResult<WorkflowResult>> =>
    performWorkflow(instruction, opts),
};

/* ------------------------------------------------------------------ *
 * configure (CONTRACT.md §8)
 * ------------------------------------------------------------------ */

/**
 * Store the global configuration shared by all three tools (CONTRACT.md §8).
 *
 * Successive calls merge into the previous configuration. Cached services are
 * dropped so the next call rebuilds them with the new settings. Never throws and
 * performs no network I/O: initialisation stays lazy, so this is safe to call
 * before sibling packages are installed.
 */
export async function configure(opts: GlobalConfig = {}): Promise<AwkResult<void>> {
  if (opts === null || typeof opts !== 'object') {
    return failure('INVALID_ARGUMENT', 'configure(opts) expects an object');
  }

  try {
    // A settings save that changes proxy / fingerprint / browser settings must
    // rebuild the resources those settings configured. Close the old ones first:
    // dropping the cache alone leaked a browser per save.
    await closeCachedServices();
    globalConfig = {
      version: 1,
      search: mergeSection(globalConfig.search, opts.search),
      security: mergeSection(globalConfig.security, opts.security),
      extract: mergeSection(globalConfig.extract, opts.extract),
      script: mergeSection(globalConfig.script, opts.script),
      // `humanize` and `proxy` are siblings of `script` / `extract`, not members
      // of them. Omitting them here silently dropped both on every configure():
      // the humanize switch never reached `@awk/script`, and the top-level proxy
      // never reached the browser pool.
      // These two are cleared, not just set: `mergeSection` keeps the previous
      // value when `next` is `undefined`, which cannot express "the operator
      // switched the proxy off". Key presence is what decides, so an explicit
      // `undefined` overwrites and an omitted key preserves.
      humanize: Object.hasOwn(opts, 'humanize') ? opts.humanize : globalConfig.humanize,
      proxy: Object.hasOwn(opts, 'proxy') ? opts.proxy : globalConfig.proxy,
      model: mergeSection(globalConfig.model, opts.model),
      configuredAt: Date.now(),
    } as ResolvedGlobalConfig;
    configGeneration += 1;
    invalidateCache();
    return ok(undefined);
  } catch (error) {
    return caught(error, 'INTERNAL_ERROR', 'configure failed');
  }
}

/** Shallow-merge a config section, keeping the previous value when `next` is absent. */
function mergeSection<T extends object>(previous: T | undefined, next: T | undefined): T | undefined {
  if (next === undefined) return previous;
  if (previous === undefined) return { ...next };
  return { ...previous, ...next };
}

/* ------------------------------------------------------------------ *
 * toolDefinitions (CONTRACT.md §8)
 * ------------------------------------------------------------------ */

const SEARCH_TOOL_SCHEMA: JSONSchema = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description: 'Search query in natural language. Be specific; include the year for time-sensitive topics.',
    },
    maxResults: {
      type: 'integer',
      minimum: 1,
      maximum: 50,
      default: DEFAULTS.searchMaxResults,
      description: 'Maximum number of fused results to return.',
    },
    backends: {
      type: 'array',
      items: { type: 'string' },
      description: 'Restrict the query to these backend ids (e.g. ["tavily","searxng"]). Empty means all enabled backends.',
    },
    platform: {
      type: 'string',
      description: 'Search one specific platform by name instead of the general web roster: github, hackernews, stackexchange, reddit, huggingface, npm, openalex or devto. Platform backends need no configuration or API key.',
    },
    fusion: {
      type: 'string',
      enum: ['rrf', 'weighted', 'best'],
      description: 'Cross-backend result fusion strategy. Defaults to the configured strategy.',
    },
    timeRange: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'ISO-8601 lower bound, inclusive.' },
        to: { type: 'string', description: 'ISO-8601 upper bound, inclusive.' },
      },
      additionalProperties: false,
      description: 'Restrict results to a publication time range.',
    },
    language: { type: 'string', description: 'BCP-47 language hint, e.g. "en" or "zh-CN".' },
    safeSearch: { type: 'boolean', description: 'Filter explicit results when the backend supports it.' },
    includeDomains: {
      type: 'array',
      items: { type: 'string' },
      description: 'Only keep results from these domains (exact or subdomain match).',
    },
    excludeDomains: { type: 'array', items: { type: 'string' }, description: 'Drop results from these domains.' },
    cache: { type: 'boolean', default: true, description: 'Allow serving this query from the result cache.' },
    timeoutMs: {
      type: 'integer',
      minimum: 1,
      default: DEFAULTS.searchTimeoutMs,
      description: 'Overall budget for the aggregated search, in milliseconds.',
    },
  },
  required: ['query'],
  additionalProperties: false,
};

const FETCH_TOOL_SCHEMA: JSONSchema = {
  type: 'object',
  properties: {
    url: {
      type: 'string',
      description:
        'Absolute http(s) URL to fetch. Private/loopback targets are blocked by the SSRF guard.',
    },
    raw: {
      type: 'boolean',
      default: false,
      description: 'Return the raw HTTP response instead of extracted main content.',
    },
    formats: {
      type: 'array',
      items: { type: 'string', enum: ['markdown', 'text', 'json', 'html'] },
      description: 'Output formats to produce. Defaults to ["markdown","json"].',
    },
    render: {
      type: 'string',
      enum: ['auto', 'static', 'spa', 'none'],
      description: 'Rendering strategy. "auto" fetches statically and falls back to a real browser for SPAs.',
    },
    waitUntil: {
      type: 'string',
      enum: ['load', 'domcontentloaded', 'networkidle'],
      description: 'Navigation completion condition when rendering.',
    },
    waitForSelectors: {
      type: 'array',
      items: { type: 'string' },
      description: 'CSS selectors to wait for before extracting.',
    },
    scrollToBottom: {
      type: 'boolean',
      description: 'Scroll to the bottom before extracting (lazy-loaded content).',
    },
    extractor: {
      type: 'string',
      enum: ['readability', 'linkedom', 'auto'],
      description: 'Main-content extractor. "auto" tries readability then a heuristic fallback.',
    },
    maxHtmlBytes: { type: 'integer', minimum: 1, description: 'Reject responses larger than this many bytes.' },
    timeoutMs: {
      type: 'integer',
      minimum: 1,
      default: DEFAULTS.extractTimeoutMs,
      description: 'Fetch/render/extract budget in milliseconds.',
    },
    generateSummary: { type: 'boolean', description: 'Ask the extractor to produce a short summary.' },
    extractMetadata: {
      type: 'boolean',
      default: true,
      description: 'Include title/byline/timestamps/OpenGraph metadata.',
    },
    includeLinks: { type: 'boolean', default: false, description: 'Keep outbound links in the extracted content.' },
    includeImages: { type: 'boolean', default: true, description: 'Keep image references in the extracted content.' },
  },
  required: ['url'],
  additionalProperties: false,
};

const SCRIPT_TOOL_SCHEMA: JSONSchema = {
  type: 'object',
  properties: {
    mode: {
      type: 'string',
      enum: ['run', 'session', 'workflow'],
      description:
        'run: execute one script; session: open a reusable browser session; workflow: let a model drive the browser toward an instruction.',
    },
    script: {
      type: 'string',
      description:
        'For mode "run": an async script body with `page`, `cdp` and `log` in scope; use `return` to produce output. require/process/fs are denied.',
    },
    instruction: {
      type: 'string',
      description: 'For mode "workflow": the natural-language goal for the model-driven browser loop.',
    },
    startUrl: { type: 'string', description: 'Open this URL before running the script or the workflow.' },
    timeoutMs: {
      type: 'integer',
      minimum: 1,
      default: DEFAULTS.scriptTimeoutMs,
      description: 'Wall-clock budget in milliseconds.',
    },
    maxSteps: {
      type: 'integer',
      minimum: 1,
      default: DEFAULTS.workflowMaxSteps,
      description: 'For mode "workflow": maximum model/tool steps before aborting.',
    },
    selfHealing: {
      type: 'boolean',
      default: true,
      description: 'For mode "workflow": retry failed selectors with healed candidates.',
    },
    headless: { type: 'boolean', default: true, description: 'For mode "session": launch the browser headless.' },
    maxContexts: {
      type: 'integer',
      minimum: 1,
      description: 'For mode "session": maximum concurrent browser contexts.',
    },
  },
  required: ['mode'],
  additionalProperties: false,
  anyOf: [
    { properties: { mode: { const: 'run' } }, required: ['script'] },
    { properties: { mode: { const: 'session' } } },
    { properties: { mode: { const: 'workflow' } }, required: ['instruction'] },
  ],
};

const TOOL_DEFINITIONS: readonly ToolDefinition[] = Object.freeze([
  {
    name: 'web_search',
    description:
      'Search the live web across multiple backends and return deduplicated, fusion-ranked results (title, URL, snippet, score). Use for current facts, discovery, and finding source URLs to fetch.',
    parameters: SEARCH_TOOL_SCHEMA,
  },
  {
    name: 'web_fetch',
    description:
      'Fetch a URL and return clean main-content markdown/text with metadata instead of raw HTML, or the raw HTTP response when raw=true. Handles JS-rendered pages and applies SSRF/size/prompt-injection safety checks.',
    parameters: FETCH_TOOL_SCHEMA,
  },
  {
    name: 'web_script',
    description:
      'Drive a real browser: run a Playwright/CDP-style script, open a session, or let a model operate the page step by step toward an instruction. Scripts may only use page, cdp and log.',
    parameters: SCRIPT_TOOL_SCHEMA,
  },
]);

/**
 * JSON Schema definitions for LLM function calling (CONTRACT.md §8).
 * Returns a fresh deep copy so callers may mutate the result freely.
 */
export function toolDefinitions(): ToolDefinition[] {
  return structuredClone(TOOL_DEFINITIONS as ToolDefinition[]) as ToolDefinition[];
}

/* ------------------------------------------------------------------ *
 * Public surface
 * ------------------------------------------------------------------ */

export { WebSearch, WebFetch, WebScript };
export { runUserScript, runUserScriptResult, sanitizeCrossRealm } from './sandbox.js';
export {
  runUserScriptIsolated,
  isolatedSandboxAvailable,
  sandboxWorkerPoolStats,
  closeSandboxWorkers,
  SandboxWorkerUnavailable,
} from './sandbox-isolated.js';
export { SANDBOX_PAGE_METHODS, SANDBOX_CDP_METHODS, SANDBOX_DENIED_GLOBALS } from './sandbox.js';
export type * from './types.js';
export type { AwkError, AwkErrorCode, AwkResult } from '@awk/core';
