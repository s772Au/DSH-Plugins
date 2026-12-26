import type { AwkError } from '@awk/core';

/**
 * Core type definitions for awk-search
 * Unified search service with multiple backends, RRF fusion, deduplication, circuit breaker, and multi-level caching
 */

/** Fusion strategy names (CONTRACT.md §3). */
export type FusionStrategyName = 'rrf' | 'weighted' | 'best';

/** Coarse publication-time buckets every backend can express (legacy form). */
export type SearchTimeRangeName = 'day' | 'week' | 'month' | 'year';

/** Publication window as CONTRACT.md §3 declares it. */
export interface SearchTimeRange {
  /** ISO-8601 lower bound, inclusive. */
  from?: string;
  /** ISO-8601 upper bound, inclusive. */
  to?: string;
}

/** Built-in platform sources available through `options.platform`. */
export type PlatformEngine =
  | 'github'
  | 'hackernews'
  | 'stackexchange'
  | 'huggingface'
  | 'npm'
  | 'openalex'
  | 'devto'
  | 'crossref'
  | 'arxiv';

/**
 * Search request options.
 *
 * Mirrors CONTRACT.md §3 and the facade's structural mirror type. `timeRange`
 * accepts both the contract object form and the legacy bucket name; `search()`
 * normalises the object form onto a bucket before scheduling or caching (see
 * `normalizeTimeRange`), so both spellings select the same backends and key.
 */
export interface SearchOptions {
  /** Maximum number of results to return */
  maxResults?: number;
  /** Search depth: 'basic' | 'advanced' */
  depth?: 'basic' | 'advanced';
  /** Include raw content in results */
  includeRawContent?: boolean;
  /** Include images in results */
  includeImages?: boolean;
  /** Include answer/summary in results */
  includeAnswer?: boolean;
  /** Search language/locale */
  language?: string;
  /** Search region/country code */
  region?: string;
  /** Time range filter: `{ from?, to? }` or a bucket name. */
  timeRange?: SearchTimeRange | SearchTimeRangeName;
  /** Custom search parameters */
  customParams?: Record<string, unknown>;
  /** Restrict the call to these backend ids (omitted or empty = every enabled one). */
  backends?: string[];
  /**
   * Search a specific platform instead of the general backend roster.
   *
   * Platform backends are created lazily and need no configured backend row;
   * this is the first-class way to ask "search GitHub for X" without knowing
   * backend ids. Pass an array to query several platforms and fuse the rows.
   * An optional `backends` list further narrows this platform roster.
   */
  platform?: PlatformEngine | PlatformEngine[];
  /** Per-request fusion override. */
  fusion?: FusionStrategyName;
  /** Ask the backend for its safe-search mode where the API can express it. */
  safeSearch?: boolean;
  /** Keep only results whose hostname is (a subdomain of) one of these. */
  includeDomains?: string[];
  /** Drop results whose hostname is (a subdomain of) one of these. */
  excludeDomains?: string[];
  /** Per-request budget in ms, applied as an abort signal for the fan-out. */
  timeoutMs?: number;
  /** `false` bypasses the cache for both read and write (CONTRACT.md §3). */
  cache?: boolean;
  /**
   * The caller's *absolute* publication window, when it supplied one.
   *
   * `timeRange` carries the normalised `day|week|month|year` bucket because most
   * backends only understand relative windows, but a bucket cannot express a
   * window in the past (`{from: '2026-08-01', to: '2026-08-31'}` would collapse to
   * "the last year" and let older pages through). The service therefore keeps the
   * original bounds here for backends that accept absolute dates.
   */
  timeRangeWindow?: { from?: string; to?: string };

  /** Alias for `SearchRequest.signal`; either location is honoured. */
  signal?: AbortSignal;
}

/**
 * Complete search request
 */
export interface SearchRequest {
  /** Search query string */
  query: string;
  /** Optional search options */
  options?: SearchOptions;
  /** Request ID for tracing */
  requestId?: string;
  /** Timestamp of request */
  timestamp?: number;
  /**
   * Cancel the in-flight search (CONTRACT.md §1.4).
   *
   * Every async operation in this package accepts one. A cancelled search
   * resolves to `{ ok: false, error.code: 'CANCELLED' }` rather than throwing or
   * hanging, and backends that have not answered are dropped. `options.signal` is
   * honoured as an alias because the facade forwards it inside the options bag.
   */
  signal?: AbortSignal;
}

/**
 * Individual search result
 */
export interface SearchResult {
  /** Unique result identifier */
  id: string;
  /** Result title */
  title: string;
  /** Result URL */
  url: string;
  /** Result snippet/summary */
  snippet: string;
  /** Full raw content (if requested) */
  rawContent?: string;
  /** Result score/relevance (0-1) */
  score?: number;
  /** Source backend name */
  source: string;
  /**
   * Every backend that returned this result.
   *
   * Filled when duplicate rows are merged (CONTRACT.md §3: `sources` takes the
   * union). Before a merge it is `[source]`. A result seen by three backends is
   * stronger evidence than one seen by one, so the model should see all three.
   */
  sources: string[];
  /** Result position in source */
  position?: number;
  /** Published date if available */
  publishedDate?: string;
  /** Author, maintainer, organisation or first writer when the source exposes one. */
  author?: string;
  /** Images associated with result */
  images?: string[];
  /** Metadata specific to this result */
  metadata?: Record<string, unknown>;
}

/**
 * Response metadata
 */
export interface ResponseMetadata {
  /** Total results available */
  totalResults?: number;
  /** Search query used */
  query: string;
  /** Search time in milliseconds */
  searchTimeMs?: number;
  /** Whether results are from cache */
  fromCache: boolean;
  /** Backend-specific metadata */
  backendMetadata?: Record<string, unknown>;
}

/**
 * Complete search response
 */
export interface SearchResponse {
  /** Array of search results */
  results: SearchResult[];
  /** Response metadata */
  metadata: ResponseMetadata;
  /** Source backend identifier */
  source: string;
  /** Latency in milliseconds */
  latencyMs: number;
  /** Whether response came from cache */
  fromCache: boolean;
  /** Request ID for tracing */
  requestId?: string;
  /**
   * Failures per backend, keyed by backend id.
   *
   * A plain `string[]` loses which backend failed and why, so a circuit breaker
   * opening on `serper` was indistinguishable from a parse error on `tavily`.
   * Structured errors let a caller decide to retry just the failed backend.
   */
  backendsFailed?: Record<string, AwkError>;
}

/**
 * Health status of a backend
 */
export interface HealthStatus {
  /** Backend identifier */
  backendId: string;
  /** Whether backend is healthy */
  healthy: boolean;
  /** Latency in milliseconds */
  latencyMs?: number;
  /** Error message if unhealthy */
  error?: string;
  /** Last check timestamp */
  checkedAt: number;
  /** Additional metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Backend configuration
 */
export interface BackendConfig {
  /** Backend unique identifier */
  id: string;
  /** Human-readable name */
  name: string;
  /** Priority (higher = more preferred) */
  priority: number;
  /** Cost per request (for budgeting) */
  costPerRequest: number;
  /** Whether backend is enabled */
  enabled: boolean;
  /** Backend-specific configuration */
  config: Record<string, unknown>;
  /** Timeout in milliseconds */
  timeoutMs?: number;
  /** Maximum retries */
  maxRetries?: number;
  /** Rate limit (requests per minute) */
  rateLimit?: number;
  /**
   * Fusion weight (CONTRACT.md §3 `BackendConfig.weight`). Hosts emit it on the
   * row itself, so `getConfig()` exposes it at the top level.
   */
  weight?: number;
}

/**
 * Circuit breaker states
 */
export type CircuitBreakerState = 'closed' | 'open' | 'half-open';

/**
 * Circuit breaker configuration
 */
export interface CircuitBreakerConfig {
  /** Failure threshold to open circuit */
  failureThreshold: number;
  /** Success threshold to close circuit (half-open) */
  successThreshold: number;
  /** Timeout in milliseconds before trying half-open */
  timeoutMs: number;
  /** Minimum requests before evaluating */
  minRequests: number;
}

/**
 * Cache configuration
 */
export interface CacheConfig {
  /** Enable memory cache */
  memory: {
    enabled: boolean;
    maxSize: number;
    ttlMs: number;
  };
  /** Redis cache configuration (optional — a memory-only cache omits it) */
  redis?: {
    enabled: boolean;
    host: string;
    port: number;
    password?: string;
    db?: number;
    keyPrefix: string;
    ttlMs: number;
    connectionTimeoutMs?: number;
    maxRetriesPerRequest?: number;
  };
}

/**
 * Fusion strategy configuration
 */
export interface FusionConfig {
  /** Strategy: 'rrf' | 'weighted' | 'best' */
  strategy: FusionStrategyName;
  /** RRF k parameter */
  rrfK?: number;
  /** Weighted strategy weights per backend */
  weights?: Record<string, number>;
  /** Maximum results after fusion */
  maxResults?: number;
}

/**
 * Deduplication configuration
 */
export interface DedupeConfig {
  /** Enable URL normalization */
  normalizeUrl: boolean;
  /** Enable SimHash content deduplication */
  simHash: {
    enabled: boolean;
    threshold: number; // Hamming distance threshold
    shingleSize: number;
  };
  /** Keep first or best score */
  keepStrategy: 'first' | 'best-score';
}

/**
 * Complete search service configuration
 */
export interface SearchServiceConfig {
  /** Backends configuration */
  backends: BackendConfig[];
  /** Circuit breaker configuration */
  circuitBreaker: CircuitBreakerConfig;
  /** Cache configuration */
  cache: CacheConfig;
  /** Fusion configuration */
  fusion: FusionConfig;
  /** Deduplication configuration */
  dedupe: DedupeConfig;
  /** Default search options */
  defaults: SearchOptions;
  /** Logging level */
  logLevel: 'trace' | 'debug' | 'info' | 'warn' | 'error';
}

/**
 * Search backend interface
 */
/**
 * What a backend supports, and what it costs (CONTRACT.md §3).
 *
 * Declared rather than probed: a scheduler that has to discover capability by
 * failing a request has already spent the money the capability was meant to
 * save.
 */
export interface BackendCapabilities {
  /** Most results one call may return. */
  maxResultsPerCall: number;
  supportsTimeRange: boolean;
  supportsLanguage: boolean;
  supportsSafeSearch: boolean;
  supportsDomainFilter: boolean;
  /** True when the backend spends a paid credit per request. */
  requiresApiKey: boolean;
}

export interface ISearchBackend {
  /** Backend unique identifier */
  readonly id: string;
  /** Human-readable name */
  readonly name: string;
  /** Priority (higher = more preferred) */
  readonly priority: number;
  /** Cost per request */
  readonly costPerRequest: number;
  /** Whether backend is enabled */
  readonly enabled: boolean;
  /** Platform engine identity for platform-backed adapters (e.g. `github`). */
  readonly platform?: PlatformEngine;
  /**
   * What this backend can actually do (CONTRACT.md §3).
   *
   * The scheduler uses it both ways: it skips a backend that cannot serve the
   * requested options (a time-range query past a backend with
   * `supportsTimeRange: false` would silently return unfiltered results), and it
   * spends the cheaper backends first so a broad query does not burn a paid
   * quota on results a free engine would have found anyway.
   */
  readonly capabilities: BackendCapabilities;
  /** Execute search */
  search(req: SearchRequest, signal?: AbortSignal): Promise<SearchResponse>;
  /** Health check */
  healthCheck(): Promise<HealthStatus>;
  /** Get backend configuration */
  getConfig(): BackendConfig;
}

/**
 * Fusion strategy interface
 */
export interface IFusionStrategy {
  /** Strategy name */
  readonly name: string;
  /** Fuse results from multiple backends */
  fuse(responses: SearchResponse[], config: FusionConfig): SearchResult[];
}

/**
 * Deduplication strategy interface
 */
export interface IDedupeStrategy {
  /** Deduplicate results */
  deduplicate(results: SearchResult[], config: DedupeConfig): SearchResult[];
}

/**
 * Cache interface
 */
export interface ICache {
  /** Get value by key */
  get(key: string): Promise<unknown | null>;
  /** Set value with TTL */
  set(key: string, value: unknown, ttlMs?: number): Promise<void>;
  /** Delete key */
  delete(key: string): Promise<void>;
  /** Clear all cache */
  clear(): Promise<void>;
  /** Get cache stats */
  getStats(): Promise<CacheStats>;
}

/**
 * Cache statistics
 */
export interface CacheStats {
  /** Memory cache size */
  memorySize: number;
  /** Redis cache size (approximate) */
  redisSize?: number;
  /** Hit count */
  hits: number;
  /** Miss count */
  misses: number;
  /** Hit rate */
  hitRate: number;
}

/**
 * Circuit breaker interface
 */
export interface ICircuitBreaker {
  /** Circuit breaker name */
  readonly name: string;
  /** Current state */
  readonly state: CircuitBreakerState;
  /** Execute operation with circuit breaker */
  execute<T>(operation: () => Promise<T>, options?: { signal?: AbortSignal }): Promise<T>;
  /** Get current stats */
  getStats(): CircuitBreakerStats;
  /** Reset circuit breaker */
  reset(): void;
  /** Force open */
  forceOpen(): void;
  /** Force close */
  forceClose(): void;
}

/**
 * Circuit breaker statistics
 */
export interface CircuitBreakerStats {
  /** Current state */
  state: CircuitBreakerState;
  /** Total requests */
  totalRequests: number;
  /** Successful requests */
  successes: number;
  /** Failed requests */
  failures: number;
  /** Consecutive failures */
  consecutiveFailures: number;
  /** Consecutive successes */
  consecutiveSuccesses: number;
  /** Last failure timestamp */
  lastFailureAt?: number;
  /** Last success timestamp */
  lastSuccessAt?: number;
  /** Next attempt timestamp (when half-open) */
  nextAttemptAt?: number;
}

/**
 * Backend factory function type
 */
export type BackendFactory = (config: BackendConfig) => ISearchBackend;

/**
 * Fusion strategy factory function type
 */
export type FusionStrategyFactory = (config: FusionConfig) => IFusionStrategy;

/**
 * Deduplication strategy factory function type
 */
export type DedupeStrategyFactory = (config: DedupeConfig) => IDedupeStrategy;
