import {
  err,
  isAwkError,
  ok,
  toAwkError,
  type AwkError,
  type AwkErrorCode,
  type AwkResult,
} from '@awk/core';
/**
 * Search Service Facade
 * Orchestrates backends, fusion, deduplication, circuit breaker, and caching
 */

import pino from 'pino';
import {
  SearchRequest,
  SearchResponse,
  SearchResult,
  SearchOptions,
  SearchServiceConfig,
  SearchTimeRange,
  SearchTimeRangeName,
  FusionStrategyName,
  PlatformEngine,
  BackendConfig,
  HealthStatus,
  ISearchBackend,
  ICache,
  ICircuitBreaker,
  IFusionStrategy,
  IDedupeStrategy,
} from './types.js';
import { createBackend } from './backends/index.js';
import { PLATFORM_ENGINES, normalizePlatformEngine } from './backends/platform.js';
import { createFusionStrategy } from './fusion/rrf.js';
import { createDedupeStrategy } from './dedupe/index.js';
import { CircuitBreakerManager } from './circuit-breaker/index.js';
import { createCache, MultiLevelCache } from './cache/index.js';
import { loadConfig, createDefaultConfigFile } from './config.js';

/**
 * Main search service class
 */
export class SearchService {
  private readonly config: SearchServiceConfig;
  private readonly logger: pino.Logger;
  private readonly backends: Map<string, ISearchBackend> = new Map();
  /** Platform adapters created lazily for `options.platform`. */
  private readonly platformBackends: Map<string, ISearchBackend> = new Map();
  private readonly circuitBreakers: CircuitBreakerManager;
  private readonly cache: ICache;
  private readonly fusionStrategy: IFusionStrategy;
  private readonly dedupeStrategy: IDedupeStrategy;
  private initialized = false;
  /** Single-flight guard for lazy cache connection; cleared after settling. */
  private initializePromise: Promise<void> | undefined;
  /** Bumped when the dynamic roster changes so cached results cannot outlive it. */
  private rosterVersion = 0;

  constructor(config?: Partial<SearchServiceConfig> | string) {
    // Load configuration
    if (typeof config === 'string') {
      this.config = loadConfig(config);
    } else {
      this.config = loadConfig();
      if (config) {
        // Merge provided config
        Object.assign(this.config, config);
      }
    }

    // Initialize logger
    this.logger = pino({
      level: this.config.logLevel,
      name: 'awk-search',
    });

    // Initialize components
    this.circuitBreakers = new CircuitBreakerManager(this.config.circuitBreaker);
    this.cache = createCache(this.config.cache);
    this.fusionStrategy = createFusionStrategy(this.config.fusion);
    this.dedupeStrategy = createDedupeStrategy(this.config.dedupe);

    // Initialize backends
    this.initializeBackends();
  }

  /**
   * Initialize backends from configuration
   */
  private initializeBackends(): void {
    for (const backendConfig of this.config.backends) {
      if (!backendConfig.enabled) {
        this.logger.info({ backend: backendConfig.id }, 'Backend disabled, skipping');
        continue;
      }

      try {
        const backend = createBackend(backendConfig);
        this.backends.set(backendConfig.id, backend);
        this.logger.info({ backend: backendConfig.id, name: backendConfig.name }, 'Backend initialized');
      } catch (error) {
        this.logger.error({ backend: backendConfig.id, error }, 'Failed to initialize backend');
      }
    }

    // An empty backend set is legal: `search()` reports ALL_BACKENDS_FAILED,
    // and tests / embedders may inject backends after construction. Throwing
    // here would make the object unusable for those cases.
    if (this.backends.size === 0) {
      this.logger.warn('No enabled backends available at construction time');
    }
  }

  /**
   * Initialize the service (async initialization for cache connections)
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initializePromise !== undefined) return this.initializePromise;

    this.initializePromise = (async () => {
      // Connect Redis if enabled.
      if (this.cache instanceof MultiLevelCache) {
        const redisCache = this.cache.getRedisCache();
        if (redisCache) {
          try {
            await redisCache.connect();
            this.logger.info('Redis cache connected');
          } catch (error) {
            this.logger.warn({ error }, 'Failed to connect Redis cache, using memory only');
          }
        }
      }
      // Do NOT probe every backend here. Tavily/Serper's healthCheck() is a
      // billable POST /search, so the old "health check, then query" charged
      // twice for the first search and blocked on arbitrary upstream latency.
      // The breaker learns health lazily from real requests; healthCheckAll()
      // remains available for explicit diagnostics.
      this.initialized = true;
      this.logger.info('Search service initialized');
    })();
    try {
      await this.initializePromise;
    } finally {
      this.initializePromise = undefined;
    }
  }

  /**
   * Run one search across the enabled backends.
   *
   * Returns `AwkResult` and never throws (CONTRACT.md §1.3): total backend
   * failure is `ALL_BACKENDS_FAILED`, a caller cancel is `CANCELLED`, an
   * exhausted per-request budget is `TIMEOUT`, a bad request is
   * `INVALID_ARGUMENT`, and anything unexpected is `INTERNAL_ERROR`.
   */
  async search(request: SearchRequest): Promise<AwkResult<SearchResponse>> {
    const startTime = Date.now();
    // A JS caller can bypass the facade's validation, so dereferencing `request`
    // before the try would turn `search(undefined)` into a rejected promise — the
    // one thing CONTRACT.md §1.3 forbids at this boundary.
    const requestId = request?.requestId || `req_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const callerSignal = request?.signal ?? request?.options?.signal;
    let timedOut = false;
    let budgetMs: number | undefined;
    let budgetTimer: ReturnType<typeof setTimeout> | undefined;

    const failed = (
      code: AwkErrorCode,
      message: string,
      details: Record<string, unknown> = {}
    ): AwkResult<SearchResponse> => err(code, message, { details: { ...details, requestId } });
    const aborted = (): AwkResult<SearchResponse> =>
      timedOut && callerSignal?.aborted !== true
        ? failed('TIMEOUT', `search exceeded its ${budgetMs}ms budget`, { timeoutMs: budgetMs })
        : failed('CANCELLED', 'search aborted by the caller');

    try {
      if (request === null || typeof request !== 'object') {
        return failed('INVALID_ARGUMENT', 'search request must be an object');
      }
      if (typeof request.query !== 'string' || request.query.trim() === '') {
        return failed('INVALID_ARGUMENT', 'query must be a non-empty string', { query: String(request.query) });
      }
      if (request.query.length > MAX_QUERY_CHARS) {
        return failed('INVALID_ARGUMENT', `query exceeds ${MAX_QUERY_CHARS} characters`, {
          maxLength: MAX_QUERY_CHARS,
          length: request.query.length,
        });
      }
      const rawMaxResults = request.options?.maxResults;
      if (rawMaxResults !== undefined && (typeof rawMaxResults !== 'number' || !Number.isInteger(rawMaxResults) || rawMaxResults < 1)) {
        return failed('INVALID_ARGUMENT', 'maxResults must be a positive integer', { maxResults: rawMaxResults });
      }
      for (const key of ['backends', 'includeDomains', 'excludeDomains', 'platform'] as const) {
        const list = request.options?.[key];
        if (Array.isArray(list) && list.length > MAX_FILTER_LIST) {
          return failed('INVALID_ARGUMENT', `${key} accepts at most ${MAX_FILTER_LIST} entries`, {
            field: key,
            maxLength: MAX_FILTER_LIST,
          });
        }
      }

      // Merge with defaults, then normalise the option shapes a caller may use.
      const requestedOptions: SearchOptions = { ...this.config.defaults, ...request.options };
      const mergedMaxResults = requestedOptions.maxResults;
      if (
        mergedMaxResults !== undefined &&
        (typeof mergedMaxResults !== 'number' || !Number.isInteger(mergedMaxResults) || mergedMaxResults < 1)
      ) {
        // An invalid default is an operator typo; reject it just like the same
        // value passed per request instead of silently disabling truncation.
        return failed('INVALID_ARGUMENT', 'maxResults must be a positive integer', {
          maxResults: mergedMaxResults,
        });
      }
      const timeRange = normalizeTimeRange(requestedOptions.timeRange);
      if (request.options?.timeRange !== undefined && timeRange === undefined) {
        return failed('INVALID_ARGUMENT', 'timeRange must be { from?, to? } or one of day|week|month|year', {
          timeRange: request.options.timeRange,
        });
      }
      if (timeRange === undefined && request.options?.timeRange === undefined && requestedOptions.timeRange !== undefined) {
        // A bad value in `defaults` is an operator typo, not a caller error: say so
        // instead of silently dropping the filter.
        this.logger.warn({ timeRange: requestedOptions.timeRange }, 'Ignoring unusable default timeRange');
      }
      const mergedOptions: SearchOptions = { ...requestedOptions };
      if (timeRange === undefined) {
        delete mergedOptions.timeRange;
      } else {
        mergedOptions.timeRange = timeRange;
      }
      // Keep the caller's absolute bounds for backends that can express them.
      // Only a caller-supplied window qualifies: deriving one from the normalised
      // bucket would invent a precision the caller never asked for.
      const callerWindow = request.options?.timeRange;
      if (callerWindow !== undefined && callerWindow !== null && typeof callerWindow === 'object') {
        const from = typeof callerWindow.from === 'string' ? callerWindow.from : undefined;
        const to = typeof callerWindow.to === 'string' ? callerWindow.to : undefined;
        if (from !== undefined || to !== undefined) {
          mergedOptions.timeRangeWindow = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
        }
      }

      const fusionName = mergedOptions.fusion;
      if (fusionName !== undefined && !isFusionStrategyName(fusionName)) {
        return failed('INVALID_ARGUMENT', `unknown fusion strategy: ${String(fusionName)}`, { fusion: fusionName });
      }

      // `options.platform` is a first-class, alias-aware selector for a specific
      // source. It owns its roster: a configured adapter for the platform is
      // reused (so its site/token settings apply), otherwise a key-less built-in
      // adapter is created on first use. This keeps platform search useful
      // without asking the caller to configure a backend row or know backend ids.
      const platformChoice = parsePlatforms(mergedOptions.platform);
      if (platformChoice.invalid.length > 0) {
        return failed('INVALID_ARGUMENT', `unknown platform(s): ${platformChoice.invalid.join(', ')}`, {
          platform: mergedOptions.platform,
          unknown: platformChoice.invalid,
          knownPlatforms: [...PLATFORM_ENGINES],
        });
      }
      const platformNames = platformChoice.names;
      if (platformNames.length > 0) {
        mergedOptions.platform = platformNames.length === 1 ? platformNames[0] : [...platformNames];
      } else {
        delete mergedOptions.platform;
      }
      const roster = platformNames.length > 0 ? this.platformRoster(platformNames) : this.backends;
      if (platformNames.length > 0 && roster.size === 0) {
        return failed('INVALID_ARGUMENT', `platform disabled or unavailable: ${platformNames.join(', ')}`, {
          platforms: platformNames,
          knownPlatforms: [...PLATFORM_ENGINES],
        });
      }

      // `options.backends` is a caller promise (CONTRACT.md §3): an unknown id is a
      // request error, not something to silently ignore. With `platform`, it
      // narrows the platform roster and must name one of that roster's ids.
      const wantedBackends = normalizeStringList(mergedOptions.backends);
      const unknownBackends = wantedBackends.filter((id) => !roster.has(id));
      if (unknownBackends.length > 0) {
        return failed(
          'INVALID_ARGUMENT',
          platformNames.length > 0
            ? `unknown backend id(s) for platform ${platformNames.join(', ')}: ${unknownBackends.join(', ')}`
            : `unknown backend id(s): ${unknownBackends.join(', ')}`,
          {
            unknown: unknownBackends,
            known: Array.from(roster.keys()),
            ...(platformNames.length > 0 ? { platforms: platformNames } : {}),
          }
        );
      }

      const mergedRequest: SearchRequest = { ...request, requestId, options: mergedOptions };

      // Per-request budget (CONTRACT.md §3 `timeoutMs`), combined with the caller's
      // signal so one abort path serves both. `timedOut` distinguishes the budget
      // from a caller cancel for the error code.
      if (typeof mergedOptions.timeoutMs === 'number' && Number.isFinite(mergedOptions.timeoutMs) && mergedOptions.timeoutMs > 0) {
        budgetMs = mergedOptions.timeoutMs;
      }
      const budgetController = budgetMs === undefined ? undefined : new AbortController();
      if (budgetController !== undefined) {
        budgetTimer = setTimeout(() => {
          timedOut = true;
          budgetController.abort();
        }, budgetMs);
        (budgetTimer as { unref?: () => void }).unref?.();
      }
      const signal = combineSignals(callerSignal, budgetController?.signal);

      // A cancel must be observed before any work (and before the cache read, so a
      // cancelled call cannot answer from a warm entry).
      if (signal?.aborted) return aborted();

      // Lazily initialize so callers can use the service immediately after
      // construction (explicit initialize() is still honoured and idempotent).
      if (!this.initialized) {
        if (signal === undefined) {
          await this.initialize();
        } else {
          // Redis connect can take seconds; a tiny request budget or a caller
          // cancel must win over initialization, not wait for it to finish.
          const init = this.initialize();
          const abortedInit = new Promise<undefined>((resolve) => {
            const onAbort = (): void => resolve(undefined);
            if (signal.aborted) {
              resolve(undefined);
              return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
            void init.then(
              () => signal.removeEventListener('abort', onAbort),
              () => signal.removeEventListener('abort', onAbort),
            );
          });
          const ready = await Promise.race([init.then(() => true), abortedInit]);
          if (ready === undefined || signal.aborted) return aborted();
        }
      }

      this.logger.debug({ requestId, query: mergedRequest.query }, 'Search request received');

      // Check cache first — unless the caller asked for a fresh answer.
      const cacheEnabled = mergedOptions.cache !== false;
      const cacheKey = this.generateCacheKey(mergedRequest, platformNames);
      if (cacheEnabled) {
        const cached = await this.readCache(cacheKey);
        if (signal?.aborted) return aborted();
        if (cached !== undefined && cached !== null) {
          this.logger.debug({ requestId }, 'Cache hit');
          // The memory cache hands out live references; a caller mutating them
          // must not poison the next hit.
          let copy: SearchResponse;
          try {
            copy = structuredClone(cached as SearchResponse);
          } catch {
            copy = JSON.parse(JSON.stringify(cached)) as SearchResponse;
          }
          return ok({
            ...copy,
            requestId,
            fromCache: true,
            metadata: { ...copy.metadata, fromCache: true },
            latencyMs: Date.now() - startTime,
          });
        }
      }

      // Pick the backends that can serve this request, and explain any exclusion.
      // Only the caller's own options act as hints: a package default such as
      // `defaults.language: 'en'` is not a request to narrow the roster.
      const explicit = request.options ?? {};
      const plan = this.planBackends(mergedRequest, {
        language: explicit.language !== undefined,
        safeSearch: explicit.safeSearch === true,
      }, roster);
      if (plan.chosen.length === 0) {
        if (plan.hardExcluded.length > 0) {
          return failed(
            'INVALID_ARGUMENT',
            `no enabled backend can honour the requested filter(s): ${plan.requestedFilters.join(', ')}`,
            {
              requestedFilters: plan.requestedFilters,
              excluded: plan.hardExcluded,
              knownBackends: Array.from(roster.keys()),
            }
          );
        }
        // Nothing was called; saying ALL_BACKENDS_FAILED here would invent failures.
        return failed('ALL_BACKENDS_FAILED', 'All backends failed (no enabled backends)', {
          backendsFailed: {},
          knownBackends: Array.from(roster.keys()),
        });
      }

      // Per-backend request: cap `maxResults` at what the backend can actually
      // return, so a big page cannot make one backend dominate the pool.
      //
      // A domain allow/deny filter runs *after* the backends answer, so asking
      // each backend for exactly `maxResults` rows starves the filtered list
      // (3 of 5 rows kept when only one backend actually honours the domain).
      // Over-fetch by a bounded factor when a filter is present: the per-call
      // capability cap above and the dedupe candidate cap below keep it bounded.
      const requestedMax = mergedOptions.maxResults;
      const wantsDomainFilter =
        (mergedOptions.includeDomains?.length ?? 0) > 0 || (mergedOptions.excludeDomains?.length ?? 0) > 0;
      const overFetch = 3;
      const runs = plan.chosen.map(([id, backend]) => {
        const perCall = backend.capabilities?.maxResultsPerCall;
        const cap =
          typeof perCall === 'number' && Number.isFinite(perCall) && perCall > 0 ? Math.floor(perCall) : undefined;
        const wanted =
          typeof requestedMax === 'number' && requestedMax > 0
            ? wantsDomainFilter
              ? Math.floor(requestedMax) * overFetch
              : Math.floor(requestedMax)
            : undefined;
        const effective =
          wanted !== undefined && cap !== undefined && cap < wanted ? cap : wanted;
        const options =
          effective !== undefined && effective !== requestedMax
            ? { ...mergedOptions, maxResults: effective }
            : mergedOptions;
        const perBackendRequest: SearchRequest = options === mergedOptions ? mergedRequest : { ...mergedRequest, options };
        return { id, backend, request: perBackendRequest } as const;
      });

      const promises = runs.map(({ id, backend, request: req }) =>
        this.searchWithCircuitBreaker(id, backend, req, signal)
      );
      const responses = await settleOrAbort(promises, signal);
      if (responses === undefined) return aborted();

      // Collect responses, pairing every settled result with the id it was
      // launched under. Re-deriving ids from `this.backends` insertion order was
      // wrong as soon as `planBackends()` filtered or cost-sorted the roster.
      const successfulResponses: SearchResponse[] = [];
      const backendsFailed: Record<string, AwkError> = {};
      responses.forEach((result, index) => {
        const id = runs[index]?.id ?? `backend#${index}`;
        if (result.status === 'fulfilled') {
          successfulResponses.push(result.value);
        } else {
          const failure = toBackendFailure(result.reason);
          backendsFailed[id] = failure;
          this.logger.warn({ backend: id, code: failure.code }, 'Backend search failed');
        }
      });

      if (successfulResponses.length === 0) {
        // Report ids and codes only: an upstream message can embed a backend's
        // internal base URL, and this message is the one a model sees. An open
        // breaker is our own local state, so it is safe to name.
        const why = Object.entries(backendsFailed)
          .map(([id, error]) => `${id}: ${error.code}${error.details?.['circuitOpen'] === true ? ' (circuit OPEN)' : ''}`)
          .join('; ');
        return failed('ALL_BACKENDS_FAILED', `All backends failed${why ? ` (${why})` : ''}`, { backendsFailed });
      }

      // Fuse results — honour the per-request maxResults and fusion overrides.
      const maxResults = resolveMaxResults(mergedOptions.maxResults, this.config.fusion.maxResults);
      // The fusion pool is bounded by the dedupe cap, not by `maxResults`: the
      // domain filters and the dedupe pass must see the full candidate set, or a
      // filtered-out hit could occupy a slot that a keepable result should have.
      const candidateCap = this.dedupeCandidateCap(maxResults);
      const strategy =
        fusionName !== undefined && fusionName !== this.config.fusion.strategy
          ? createFusionStrategy({ ...this.config.fusion, strategy: fusionName })
          : this.fusionStrategy;
      const fusionConfig = {
        ...this.config.fusion,
        strategy: fusionName ?? this.config.fusion.strategy,
        maxResults: candidateCap,
        // Resolve each backend's weight so the RRF term `weight_b / (k + rank_b)`
        // carries the roster's tuning. A `weights` map in the config still wins.
        weights: {
          ...this.backendWeights(),
          ...(this.config.fusion.weights ?? {}),
        },
      };
      let fusedResults = strategy.fuse(successfulResponses, fusionConfig);

      // Domain filters are applied to the fused pool before truncation, so a
      // filtered-out hit cannot crowd a kept one out of the result list.
      fusedResults = filterByDomains(fusedResults, mergedOptions.includeDomains, mergedOptions.excludeDomains);

      // Deduplicate the (already bounded) pool: simHash dedupe compares every row
      // against every kept row, so an oversized upstream page would otherwise
      // block the event loop quadratically.
      fusedResults = this.dedupeStrategy.deduplicate(fusedResults, this.config.dedupe);

      // Final truncation guarantees the per-request limit even after dedupe.
      if (typeof maxResults === 'number' && maxResults > 0) {
        fusedResults = fusedResults.slice(0, maxResults);
      }

      // Build final response
      const finalResponse: SearchResponse = {
        results: fusedResults,
        metadata: {
          query: mergedRequest.query,
          totalResults: fusedResults.length,
          fromCache: false,
          backendMetadata: {
            backendsUsed: successfulResponses.map((r) => r.source),
            backendCount: successfulResponses.length,
            ...(platformNames.length > 0 ? { platforms: platformNames } : {}),
            ...(plan.softExcluded.length > 0 ? { skippedSoftFilters: plan.softExcluded } : {}),
            ...(Object.keys(backendsFailed).length > 0 ? { backendsFailed } : {}),
          },
        },
        source: 'fused',
        latencyMs: Date.now() - startTime,
        fromCache: false,
        ...(Object.keys(backendsFailed).length > 0 ? { backendsFailed } : {}),
        requestId,
      };

      // Only a clean response is cached: replaying a partial failure would serve
      // a stale `backendsFailed` (and missing results) for the whole TTL.
      if (cacheEnabled && Object.keys(backendsFailed).length === 0) {
        await this.writeCache(cacheKey, finalResponse);
      }
      return ok(finalResponse);
    } catch (error) {
      // §1.3 — nothing escapes as a throw.
      return toResult(error, requestId);
    } finally {
      if (budgetTimer !== undefined) clearTimeout(budgetTimer);
    }
  }

  /**
   * Build the candidate roster for one or more explicitly requested platforms.
   * The returned map uses each adapter's real id, including a configured custom
   * id, so `options.backends` can still narrow the selection.
   */
  private platformRoster(names: readonly PlatformEngine[]): Map<string, ISearchBackend> {
    const out = new Map<string, ISearchBackend>();
    for (const engine of names) {
      const selected = this.platformBackendFor(engine);
      if (selected !== undefined) out.set(selected[0], selected[1]);
    }
    return out;
  }

  /** Reuse a configured adapter for `engine`, or create the built-in one once. */
  private platformBackendFor(engine: PlatformEngine): [string, ISearchBackend] | undefined {
    for (const [id, backend] of this.backends) {
      if (backend.platform === engine) return [id, backend];
    }
    for (const [id, backend] of this.platformBackends) {
      if (backend.platform === engine) return [id, backend];
    }
    // Respect an explicit configured row (enabled or disabled). If enabled it
    // would already be in `this.backends`; if it failed to instantiate or the
    // operator disabled it, silently constructing a default would bypass that
    // decision (and drop the row's apiKey/site/proxy).
    const configured = (this.config.backends ?? []).some((row) => {
      const type = (row.config as Record<string, unknown> | undefined)?.['type'];
      return type === `platform-${engine}` || row.id === `platform-${engine}`;
    });
    if (configured) return undefined;
    let id = `platform-${engine}`;
    let suffix = 2;
    while (this.backends.has(id) || this.platformBackends.has(id)) {
      id = `platform-${engine}-${suffix++}`;
    }
    const backend = createBackend({
      id,
      name: `Platform ${engine}`,
      priority: 30,
      costPerRequest: 0,
      enabled: true,
      config: { type: `platform-${engine}` },
    });
    this.platformBackends.set(id, backend);
    return [id, backend];
  }

  /**
   * Choose which backends to spend on, given what they can do and what they cost.
   *
   * Three rules, all from `capabilities` and the caller's options:
   *
   *  - **Roster**: `options.backends` restricts the pool (validated by `search()`).
   *  - **Fit**: a backend that cannot serve a *hard* filter (a publication time
   *    range) is skipped with an explanation — letting it answer would return
   *    results that quietly ignore the filter. A *soft hint* (language, safe
   *    search) only narrows the pool when some backend declares support; when
   *    none does, the full roster runs rather than returning nothing.
   *  - **Cost**: order by `costPerRequest` so a free engine gets the chance first.
   *    The fan-out is still parallel — this only decides *who is invited*.
   */
  private planBackends(
    request: SearchRequest,
    hints: { language: boolean; safeSearch: boolean } = {
      language: request.options?.language !== undefined,
      safeSearch: request.options?.safeSearch === true,
    },
    roster: Map<string, ISearchBackend> = this.backends
  ): RosterPlan {
    const options = request.options ?? {};
    const wanted = normalizeStringList(options.backends);
    const candidates: Array<[string, ISearchBackend]> = Array.from(roster.entries()).filter(
      ([id]) => wanted.length === 0 || wanted.includes(id)
    );

    const requestedFilters: string[] = [];
    const hardExcluded: string[] = [];
    if (options.timeRange !== undefined) requestedFilters.push('timeRange');

    const hardKept = candidates.filter(([id, backend]) => {
      const caps = backend.capabilities;
      // Undeclared capabilities cannot disqualify a backend (custom/injected).
      if (caps === undefined) return true;
      if (options.timeRange !== undefined && !caps.supportsTimeRange) {
        hardExcluded.push(id);
        return false;
      }
      return true;
    });

    const softHints: string[] = [];
    if (hints.language) softHints.push('language');
    if (hints.safeSearch) softHints.push('safeSearch');
    requestedFilters.push(...softHints);

    let chosen = hardKept;
    let softExcluded: string[] = [];
    if (softHints.length > 0 && hardKept.length > 0) {
      const preferred = hardKept.filter(([id, backend]) => {
        const caps = backend.capabilities;
        if (caps === undefined) return true;
        if (hints.language && !caps.supportsLanguage) {
          softExcluded.push(id);
          return false;
        }
        if (hints.safeSearch && !caps.supportsSafeSearch) {
          softExcluded.push(id);
          return false;
        }
        return true;
      });
      if (preferred.length > 0) {
        chosen = preferred;
        softExcluded = Array.from(new Set(softExcluded));
      } else {
        // Every backend would be dropped by a preference: run the full roster
        // rather than answering a searchable query with nothing.
        softExcluded = [];
        this.logger.warn(
          { requestId: request.requestId, hints: softHints },
          'No backend declares the requested optional filter; running the full roster'
        );
      }
    }

    // Cheapest first; `costPerRequest` is an estimate that a custom backend may
    // omit or set to NaN, so treat anything non-finite as free.
    const cost = (backend: ISearchBackend): number =>
      typeof backend.costPerRequest === 'number' && Number.isFinite(backend.costPerRequest) ? backend.costPerRequest : 0;
    chosen = [...chosen].sort(([, a], [, b]) => cost(a) - cost(b));

    return { chosen, hardExcluded, softExcluded, requestedFilters };
  }

  /**
   * Upper bound on the rows that reach the dedupe strategy.
   *
   * simHash dedupe is O(n²) in the candidate count (each row is compared with
   * every kept row), so one oversized backend page could block the host event
   * loop for seconds. Fused rows are already score-ordered, so the cap only ever
   * drops rows that would be truncated later anyway: normal `maxResults` values
   * (10-50) keep 10x headroom and never hit it.
   */
  private dedupeCandidateCap(maxResults: number | undefined): number {
    if (typeof maxResults !== 'number' || !Number.isFinite(maxResults) || maxResults <= 0) {
      return DEDUPE_CANDIDATE_CEILING;
    }
    return Math.min(DEDUPE_CANDIDATE_CEILING, Math.max(DEDUPE_CANDIDATE_FLOOR, Math.floor(maxResults) * 10));
  }

  /** Weights by backend id, from the configured roster (default 1). */
  private backendWeights(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [id, backend] of this.backends) {
      let row: (BackendConfig & { config?: Record<string, unknown> }) | undefined;
      try {
        row = backend.getConfig?.() as (BackendConfig & { config?: Record<string, unknown> }) | undefined;
      } catch {
        row = undefined;
      }
      // Hosts emit `weight` on the backend row; older configs may nest it in the
      // backend's own `config` bag. Read both, and never let a negative or NaN
      // weight reach the RRF formula (it would produce out-of-range scores).
      const raw = row?.weight ?? row?.config?.['weight'];
      out[id] = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 1;
    }
    return out;
  }

  /** Cache read that cannot turn a successful search into a failure. */
  private async readCache(key: string): Promise<unknown> {
    try {
      return await this.cache.get(key);
    } catch (error) {
      this.logger.warn({ error: String(error) }, 'Cache read failed; continuing without it');
      return undefined;
    }
  }

  /** Cache write that cannot turn a successful search into a failure. */
  private async writeCache(key: string, value: SearchResponse): Promise<void> {
    try {
      // Let each cache layer apply its own configured TTL. Passing the memory
      // TTL here used to clamp Redis to five minutes regardless of its config.
      // Store a private snapshot: the live response we return is also handed to
      // the caller, whose mutation must not alter what a later hit sees.
      await this.cache.set(key, structuredClone(value));
    } catch (error) {
      this.logger.warn({ error: String(error) }, 'Cache write failed; returning the fresh response');
    }
  }

  /**
   * Search with circuit breaker protection
   */
  private async searchWithCircuitBreaker(
    backendId: string,
    backend: ISearchBackend,
    request: SearchRequest,
    signal?: AbortSignal
  ): Promise<SearchResponse> {
    const breaker = this.circuitBreakers.getBreaker(backendId);

    // The signal is handed to the backend (CONTRACT.md §1.4) *and* to the breaker,
    // which must not count a caller cancel as a backend fault.
    return breaker.execute(
      async () => backend.search(request, signal),
      signal === undefined ? undefined : { signal }
    );
  }


  /**
   * Generate cache key from request.
   *
   * The key must be injective over every option that changes the response. The
   * previous version omitted `customParams` entirely (so two different
   * customParams shared a cache entry and returned each other's results) and
   * used `||` for maxResults, which made an explicit `0` collide with the
   * default. `undefined` and absent are treated as the same thing, so a sparse
   * options object does not inflate the key.
   */
  private generateCacheKey(request: SearchRequest, platforms: readonly PlatformEngine[] = []): string {
    const options = request.options ?? {};
    const d = this.config.defaults;
    /** Case/order-insensitive list, so two spellings of one roster share a key. */
    const domains = (value: string[] | undefined): string[] =>
      normalizeStringList(value)
        .map((entry) => entry.toLowerCase())
        .sort();
    const material: Record<string, unknown> = {
      // An explicit 0 is a real request, not "use the default".
      maxResults: options.maxResults ?? d.maxResults,
      depth: options.depth ?? d.depth,
      language: options.language ?? d.language,
      region: options.region ?? d.region,
      // Already normalised onto a bucket by search(), so the contract object form
      // and the legacy name select the same entry.
      timeRange: options.timeRange ?? null,
      // A different absolute window is a different response, even when both map
      // onto the same relative bucket.
      timeRangeWindow: options.timeRangeWindow ?? null,
      includeRawContent: options.includeRawContent ?? false,
      includeImages: options.includeImages ?? false,
      includeAnswer: options.includeAnswer ?? false,
      // Sorted so key order in the caller's object cannot fork the key space.
      customParams: canonicalize(options.customParams) ?? null,
      // Everything below changes which backends run or which rows survive, so two
      // requests that differ here must never share an entry.
      backends: normalizeStringList(options.backends).sort(),
      ...(platforms.length > 0 ? { platform: [...platforms].sort() } : {}),
      ...(this.rosterVersion > 0 ? { roster: this.rosterVersion } : {}),
      safeSearch: options.safeSearch ?? false,
      includeDomains: domains(options.includeDomains),
      excludeDomains: domains(options.excludeDomains),
      fusion: options.fusion ?? this.config.fusion.strategy,
      timeoutMs: options.timeoutMs ?? d.timeoutMs ?? null,
    };
    // Response-affecting service config is fixed per SearchService instance, so
    // the request is the only variable part of the key.
    return `search:${request.query}:${stableStringify(material)}`;
  }

  /**
   * Health check all backends
   */
  async healthCheckAll(): Promise<Record<string, HealthStatus>> {
    const results: Record<string, HealthStatus> = {};

    const promises = Array.from(this.backends.entries()).map(
      async ([id, backend]) => {
        try {
          const health = await backend.healthCheck();
          results[id] = health;

          // Update circuit breaker based on health.
          //
          // An unhealthy probe opens the breaker immediately (same as before).
          // A healthy one is fed through the normal state machine instead of
          // `forceClose()`: forcing the breaker closed skipped the
          // open → half-open → closed probe, so an operator's health check
          // silently overrode the recovery process and made `getBackendHealth()`
          // disagree with the breaker's own state.
          const breaker = this.circuitBreakers.get(id);
          if (breaker) {
            if (health.healthy) {
              breaker.recordHealthProbe(true);
            } else {
              breaker.forceOpen();
            }
          }
        } catch (error) {
          results[id] = {
            backendId: id,
            healthy: false,
            error: error instanceof Error ? error.message : 'Unknown error',
            checkedAt: Date.now(),
          };
        }
      }
    );

    await Promise.all(promises);
    return results;
  }

  /**
   * Get health status of all backends
   */
  getBackendHealth(): Record<string, HealthStatus> {
    const results: Record<string, HealthStatus> = {};
    for (const [id, backend] of this.backends) {
      // Return cached health or trigger new check
      const breaker = this.circuitBreakers.get(id);
      results[id] = {
        backendId: id,
        healthy: breaker ? breaker.getStats().state === 'closed' : true,
        checkedAt: Date.now(),
      };
    }
    return results;
  }

  /**
   * Get service statistics
   */
  getStats() {
    const backendStats: Record<string, unknown> = {};
    for (const [id, backend] of this.backends) {
      if ('getStats' in backend && typeof backend.getStats === 'function') {
        backendStats[id] = (backend as any).getStats();
      }
    }

    return {
      initialized: this.initialized,
      backends: {
        total: this.backends.size,
        enabled: Array.from(this.backends.keys()),
        stats: backendStats,
      },
      circuitBreakers: this.circuitBreakers.getAllStats(),
      cache: null, // Async, would need separate call
      config: {
        fusionStrategy: this.config.fusion.strategy,
        dedupeEnabled: this.config.dedupe.normalizeUrl || this.config.dedupe.simHash.enabled,
        cacheEnabled: this.config.cache.memory.enabled || (this.config.cache.redis?.enabled ?? false),
      },
    };
  }

  /**
   * Get cache statistics
   */
  async getCacheStats() {
    return this.cache.getStats();
  }

  /**
   * Clear all caches
   */
  async clearCache(): Promise<void> {
    await this.cache.clear();
    this.logger.info('Cache cleared');
  }

  /**
   * Reset all circuit breakers
   */
  resetCircuitBreakers(): void {
    // Keep the cumulative counters: a reset clears the state machine so traffic
    // flows again, but the failure history is the evidence an operator needs to
    // judge whether the backend recovered or merely reopened.
    this.circuitBreakers.resetAll({ keepStats: true });
    this.logger.info('All circuit breakers reset (statistics preserved)');
  }

  /**
   * Add a backend dynamically.
   *
   * Accepts either a `BackendConfig` (resolved through the factory registry)
   * or a ready `ISearchBackend` instance — the latter lets callers inject
   * mocks or custom backends that are not in the factory table.
   */
  addBackend(configOrBackend: BackendConfig | ISearchBackend): ISearchBackend {
    const backend: ISearchBackend =
      'search' in configOrBackend && typeof (configOrBackend as ISearchBackend).search === 'function'
        ? (configOrBackend as ISearchBackend)
        : createBackend(configOrBackend as BackendConfig);

    if (this.backends.has(backend.id) || this.platformBackends.has(backend.id)) {
      throw new Error(`Backend ${backend.id} already exists`);
    }

    this.backends.set(backend.id, backend);
    this.rosterVersion += 1;
    this.logger.info({ backend: backend.id }, 'Backend added dynamically');
    return backend;
  }

  /**
   * Remove a backend
   */
  removeBackend(id: string): boolean {
    const removed = this.backends.delete(id) || this.platformBackends.delete(id);
    if (removed) {
      this.rosterVersion += 1;
      this.circuitBreakers.remove(id);
      this.logger.info({ backend: id }, 'Backend removed');
    }
    return removed;
  }

  /**
   * Shutdown the service
   */
  async shutdown(): Promise<void> {
    this.logger.info('Shutting down search service');

    // Clear cache
    if (this.cache instanceof MultiLevelCache) {
      await this.cache.destroy();
    }

    this.initialized = false;
    this.logger.info('Search service shut down');
  }
}

/**
 * Create search service from config file
 */
export async function createSearchService(configPath?: string): Promise<SearchService> {
  const service = new SearchService(configPath);
  await service.initialize();
  return service;
}

/**
 * Create default config file
 */
export function createDefaultConfig(outputPath: string): void {
  createDefaultConfigFile(outputPath);
}

/**
 * Sort an object's keys recursively so two equal values serialize the same way.
 *
 * @param value - any JSON-serializable value.
 * @returns the same value with every object's keys in sorted order.
 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** Deterministic JSON for a canonicalized value (used for cache keys). */
function stableStringify(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * Convert an escaped throw into the `AwkResult` the contract promises.
 *
 * `search()` is the package boundary; CONTRACT.md §1.3 allows throwing inside,
 * never across. Anything that still reached the caller as an exception was a
 * contract violation regardless of how unlikely the path.
 */
function toResult(error: unknown, requestId: string): AwkResult<SearchResponse> {
  const mapped = isAwkError(error) ? error : toAwkError(error, 'INTERNAL_ERROR');
  return err(mapped.code, String(mapped.message ?? error), {
    ...mapped,
    details: { ...(mapped.details ?? {}), requestId },
  });
}


/* ------------------------------------------------------------------ *
 * Scheduling / option helpers
 * ------------------------------------------------------------------ */

/** Lower bound of the dedupe candidate pool (see `dedupeCandidateCap`). */
const DEDUPE_CANDIDATE_FLOOR = 200;
/** Hard ceiling of the dedupe candidate pool. */
const DEDUPE_CANDIDATE_CEILING = 1000;

/** What `planBackends()` decided, including why a backend was left out. */
interface RosterPlan {
  /** Backends to call, cheapest first. */
  chosen: Array<[string, ISearchBackend]>;
  /** Ids removed because they cannot serve a hard filter (time range). */
  hardExcluded: string[];
  /** Ids removed because they cannot serve an optional hint (language/safe search). */
  softExcluded: string[];
  /** Names of the filters/hints the caller asked for. */
  requestedFilters: string[];
}

const TIME_RANGE_BUCKETS: ReadonlyArray<{ name: SearchTimeRangeName; days: number }> = [
  { name: 'day', days: 1 },
  { name: 'week', days: 7 },
  { name: 'month', days: 30 },
  { name: 'year', days: 365 },
];

const TIME_RANGE_NAMES: readonly SearchTimeRangeName[] = ['day', 'week', 'month', 'year'];
const FUSION_NAMES: readonly FusionStrategyName[] = ['rrf', 'weighted', 'best'];

/** Whether `value` is one of the legacy time-range buckets. */
function isSearchTimeRangeName(value: string): value is SearchTimeRangeName {
  return (TIME_RANGE_NAMES as readonly string[]).includes(value);
}

/** Whether `value` names a known fusion strategy. */
function isFusionStrategyName(value: unknown): value is FusionStrategyName {
  return typeof value === 'string' && (FUSION_NAMES as readonly string[]).includes(value);
}

/**
 * Map a CONTRACT.md §3 `{from,to}` publication window onto a bucket.
 *
 * The enum has no exact-span form, so the heuristic takes the *smallest bucket
 * that covers the requested span* (`day` -> `week` -> `month` -> `year`): a
 * 10-day window becomes `month`, never `week`, because narrowing the upstream
 * filter would silently drop results the caller asked for. Windows wider than a
 * year clamp to `year` (the widest the backend APIs express). When only `to` is
 * given, the window is bucketed by its age relative to now. An unparseable date —
 * or an empty object, which is no constraint at all — yields `undefined` so the
 * caller can reject an explicit filter instead of silently ignoring it.
 */
export function normalizeTimeRange(
  value: SearchTimeRange | SearchTimeRangeName | undefined
): SearchTimeRangeName | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return isSearchTimeRangeName(value) ? value : undefined;
  if (typeof value !== 'object') return undefined;
  if (value.from === undefined && value.to === undefined) return undefined;

  const now = Date.now();
  const to = value.to === undefined ? now : Date.parse(value.to);
  if (!Number.isFinite(to)) return undefined;
  if (to > now) return undefined;

  let spanDays: number;
  if (value.from !== undefined) {
    const from = Date.parse(value.from);
    if (!Number.isFinite(from)) return undefined;
    // A reversed window is a caller error, not a span to fold into a bucket.
    if (from > to) return undefined;
    spanDays = (to - from) / 86_400_000;
  } else {
    spanDays = (now - to) / 86_400_000;
  }

  for (const bucket of TIME_RANGE_BUCKETS) {
    if (spanDays <= bucket.days) return bucket.name;
  }
  return 'year';
}

/** Trim, drop empties and de-duplicate a list option, preserving order. */
function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed !== '' && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/** Hard ceilings that stop one request from monopolising the event loop. */
const MAX_QUERY_CHARS = 4096;
const MAX_FILTER_LIST = 256;

/**
 * Resolve the caller's `platform` option into canonical engines.
 *
 * Accepts a single name or an array (federation across several platforms) and
 * remembers any unknown/non-string values so the caller gets one structured
 * INVALID_ARGUMENT instead of a vague no-backend failure.
 */
function parsePlatforms(value: unknown): { names: PlatformEngine[]; invalid: string[] } {
  if (value === undefined || value === null) return { names: [], invalid: [] };
  const inputs = Array.isArray(value) ? value : [value];
  const names = new Set<PlatformEngine>();
  const invalid = new Set<string>();
  for (const input of inputs) {
    if (typeof input !== 'string') {
      invalid.add(String(input));
      continue;
    }
    const normalized = normalizePlatformEngine(input);
    if (normalized === undefined) {
      invalid.add(input);
    } else {
      names.add(normalized);
    }
  }
  return { names: [...names], invalid: [...invalid] };
}

/** Per-request limit, falling back to the configured fusion limit. */
function resolveMaxResults(requested: number | undefined, configured: number | undefined): number | undefined {
  return typeof requested === 'number' ? requested : configured;
}

/**
 * Combine the caller's signal with the per-request budget signal.
 *
 * `AbortSignal.any` exists on Node >= 20.3; the manual fallback keeps the package
 * usable on anything the engines field still allows.
 */
function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const anyOf = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyOf === 'function') return anyOf([a, b]);

  const controller = new AbortController();
  const abort = (): void => controller.abort();
  for (const signal of [a, b]) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener('abort', abort, { once: true });
  }
  return controller.signal;
}

/**
 * Await every backend, unless the caller cancels first.
 *
 * A cancel must resolve promptly instead of waiting for slow or paid calls to
 * time out, so the settle set is raced against the signal. `undefined` means the
 * signal fired first; the losing settle set is left to drain harmlessly.
 */
async function settleOrAbort(
  promises: Array<Promise<SearchResponse>>,
  signal?: AbortSignal
): Promise<Array<PromiseSettledResult<SearchResponse>> | undefined> {
  const settled = Promise.allSettled(promises);
  if (signal === undefined) return settled;
  if (signal.aborted) return undefined;

  const aborted = new Promise<undefined>((resolve) => {
    const onAbort = (): void => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    // Stop listening once the fan-out finishes normally.
    void settled.finally(() => signal.removeEventListener('abort', onAbort));
  });
  return Promise.race([settled, aborted]);
}

/**
 * Normalise one rejected backend call into an `AwkError`.
 *
 * `cause` is deliberately dropped: an axios error carries
 * `config.headers.Authorization` (the backend's API key) and the full request
 * body, and this object is returned to the caller, cached, and logged.
 */
function toBackendFailure(reason: unknown): AwkError {
  const mapped = isAwkError(reason) ? reason : toAwkError(reason, 'BACKEND_ERROR');
  const { cause: _cause, ...rest } = mapped;
  // CONTRACT.md §3.3: an open circuit is reported as `BACKEND_ERROR` with
  // `details.circuitOpen = true`, so a caller can tell it apart from a backend
  // fault. The breaker's own message is local ("Circuit breaker <id> is OPEN") so
  // it is replaced with a stable one rather than echoed.
  if (CIRCUIT_OPEN_MESSAGE.test(String(mapped.message ?? ''))) {
    return {
      ...rest,
      message: 'circuit breaker is open',
      details: { ...(rest.details ?? {}), circuitOpen: true },
    };
  }
  return { ...rest, message: String(mapped.message ?? mapped.code) };
}

/** Matches the circuit breaker's own open/half-open refusals. */
const CIRCUIT_OPEN_MESSAGE = /circuit breaker .*?(?:is )?open|half-open limit/i;

/** Hostname of a URL, or `null` when it cannot be parsed. */
function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Normalise one entry of `includeDomains`/`excludeDomains` to a bare hostname. */
function normalizeDomain(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.includes('://')) {
    const host = hostnameOf(trimmed);
    if (host !== null) return host.replace(/^\.+/, '');
  }
  return trimmed.replace(/^\.+/, '').replace(/:\d+$/, '').replace(/\/+$/, '');
}

/** Whether `host` is `domain` or one of its subdomains. */
function hostMatches(host: string, domain: string): boolean {
  if (domain === '') return false;
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Apply the caller's domain allow/deny lists to fused results (CONTRACT.md §3).
 *
 * Matching is on the hostname with subdomain semantics, case-insensitive, so
 * `example.com` also covers `docs.example.com` but not `notexample.com`. The
 * allow-list runs after the deny-list. A result whose URL cannot be parsed can
 * only stay when no allow-list was requested.
 */
function filterByDomains(
  results: SearchResult[],
  includeDomains: string[] | undefined,
  excludeDomains: string[] | undefined
): SearchResult[] {
  const included = normalizeStringList(includeDomains).map(normalizeDomain);
  const excluded = normalizeStringList(excludeDomains).map(normalizeDomain);
  if (included.length === 0 && excluded.length === 0) return results;

  return results.filter((result) => {
    const host = hostnameOf(result.url);
    if (host === null) return included.length === 0;
    if (excluded.some((domain) => hostMatches(host, domain))) return false;
    if (included.length > 0 && !included.some((domain) => hostMatches(host, domain))) return false;
    return true;
  });
}
