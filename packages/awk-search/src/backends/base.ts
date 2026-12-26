import type { BackendCapabilities } from '../types.js';
/**
 * Base search backend implementation
 * Provides common functionality for all search backends
 */

import axios, { AxiosInstance, AxiosRequestConfig, AxiosError } from 'axios';
import { createProxyFetch, type ProxyEndpoint } from '@awk/core';
import {
  ISearchBackend,
  SearchRequest,
  SearchResponse,
  SearchResult,
  SearchOptions,
  HealthStatus,
  BackendConfig,
  ResponseMetadata,
} from '../types.js';

export interface BackendHttpClientConfig {
  baseUrl: string;
  timeoutMs: number;
  headers?: Record<string, string>;
}

/**
 * Abstract base class for search backends
 */

/**
 * An axios adapter that leaves through a proxy.
 *
 * The backend clients were built with `axios.create()` and no transport hook, so
 * they always dialled out directly no matter what the plugin's `proxy` section
 * said — `web_fetch` honoured the exit while `web_search` quietly bypassed it.
 * axios's own `proxy` option only speaks HTTP proxies, so the adapter delegates
 * to `@awk/core`'s `createProxyFetch`, which handles `http://`, `socks5://` and
 * `socks5h://` alike.
 */
function proxiedAdapter(endpoint: ProxyEndpoint) {
  let fetchImpl: typeof globalThis.fetch | undefined;
  return async (config: AxiosRequestConfig & { responseType?: string; signal?: AbortSignal }): Promise<unknown> => {
    fetchImpl ??= createProxyFetch(endpoint);
    const url = axios.getUri(config);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((config.headers ?? {}) as Record<string, unknown>)) {
      if (v !== undefined && v !== null) headers[String(k).toLowerCase()] = String(v);
    }
    // axios's built-in adapters enforce `config.timeout` themselves. A custom
    // adapter does not: without this controller a slow upstream behind a proxy
    // could hang forever (the tunnel timeout only covers CONNECT).
    const controller = new AbortController();
    const timeoutMs = typeof config.timeout === 'number' && config.timeout > 0 ? config.timeout : 0;
    const timeoutId = timeoutMs > 0
      ? setTimeout(() => controller.abort(Object.assign(new Error(`Request timeout of ${timeoutMs}ms exceeded`), { name: 'TimeoutError' })), timeoutMs)
      : undefined;
    const callerSignal = config.signal;
    const onAbort = (): void => controller.abort((callerSignal as AbortSignal | undefined)?.reason);
    if (callerSignal?.aborted) controller.abort((callerSignal as AbortSignal).reason);
    else callerSignal?.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await fetchImpl(url, {
        method: String(config.method ?? 'get').toUpperCase(),
        headers,
        ...(config.data !== undefined ? { body: typeof config.data === 'string' ? config.data : JSON.stringify(config.data) } : {}),
        signal: controller.signal,
      });
      const text = await response.text();
      let data = text;
      if (config.responseType === 'json' || (headers['accept'] ?? '').includes('json')) {
        try { data = JSON.parse(text); } catch { data = text; }
      }
      const axiosResponse = {
        data,
        status: response.status,
        statusText: String(response.status),
        headers: response.headers,
        config,
        request: {},
      };
      // Custom adapters bypass axios's settle(): non-2xx used to resolve as a
      // successful empty response, so 403s were cached and the breaker saw a
      // success. Reproduce axios's validateStatus contract here instead.
      const validateStatus = config.validateStatus ?? ((status: number) => status >= 200 && status < 300);
      if (!validateStatus(response.status)) {
        throw new AxiosError(
          `Request failed with status code ${response.status}`,
          response.status >= 500 ? 'ERR_BAD_RESPONSE' : 'ERR_BAD_REQUEST',
          config as never,
          {},
          axiosResponse as never,
        );
      }
      return axiosResponse;
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      callerSignal?.removeEventListener('abort', onAbort);
    }
  };
}

/**
 * The error an aborted call reports.
 *
 * `axios` rejects a cancelled request with `CanceledError` (an axios error), and
 * callers only need to know the search was cancelled, so backends use this
 * uniform abort instead. The service maps it to `CANCELLED`/`TIMEOUT` from its own
 * signal bookkeeping rather than from the error text.
 */
function abortError(signal: AbortSignal): Error {
  const reason = (signal as AbortSignal & { reason?: unknown }).reason;
  if (reason instanceof Error) return reason;
  const error = new Error('search aborted');
  error.name = 'AbortError';
  return error;
}

/** Numeric seconds or an HTTP-date from a 429/503 `Retry-After` header. */
function retryAfterMs(error: unknown): number | undefined {
  if (!axios.isAxiosError(error)) return undefined;
  const headers = error.response?.headers as Record<string, unknown> | undefined;
  if (headers === undefined) return undefined;
  const raw = headers['retry-after'] ?? headers['Retry-After'];
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, raw * 1000);
  if (typeof raw === 'string') {
    const seconds = Number(raw.trim());
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(raw);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return undefined;
}

/** Backoff that stops immediately on cancellation instead of holding the call. */
function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(signal as AbortSignal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export abstract class BaseSearchBackend implements ISearchBackend {
  public readonly id: string;
  public readonly name: string;
  public readonly priority: number;
  public readonly costPerRequest: number;
  public readonly enabled: boolean;
  public readonly timeoutMs: number;
  public readonly maxRetries: number;
  public readonly rateLimit: number;

  protected readonly httpClient: AxiosInstance;
  protected readonly config: BackendConfig;
  protected requestCount = 0;
  protected errorCount = 0;
  protected lastRequestAt = 0;
  /**
   * Tail of the dispatch queue. Each request waits for the previous one *and*
   * its cooling interval before it is allowed to start, so concurrent callers
   * (the service fans out to every backend with `Promise.allSettled`) are spaced
   * exactly `minInterval` apart. Comparing `Date.now() - lastRequestAt` instead
   * let the whole concurrent batch through at once, because the first arrival
   * refreshed the timestamp the rest were about to compare against.
   */
  private rateLimitChain: Promise<void> = Promise.resolve();

  constructor(config: BackendConfig) {
    this.id = config.id;
    this.name = config.name;
    this.priority = config.priority;
    this.costPerRequest = config.costPerRequest;
    this.enabled = config.enabled;
    this.timeoutMs = config.timeoutMs ?? 10000;
    this.maxRetries = config.maxRetries ?? 3;
    this.rateLimit = config.rateLimit ?? 60;
    this.config = config;

    this.httpClient = this.createHttpClient();
  }

  /**
   * Create HTTP client with common configuration
   */
  protected createHttpClient(): AxiosInstance {
    // A configured exit applies to search backends too, not just fetches. Without
    // this the plugin had two behaviours: `web_fetch` routed through the proxy and
    // `web_search` went out directly, which is invisible until an IP is checked.
    const exit = (this.config.config as { proxy?: ProxyEndpoint } | undefined)?.proxy;
    const client = axios.create({
      baseURL: this.getBaseUrl(),
      timeout: this.timeoutMs,
      // Cast: axios's `AxiosAdapter` is structurally compatible at runtime,
      // but its declared parameter type is narrower than the object we build.
      ...(exit ? { adapter: proxiedAdapter(exit) as never } : {}),
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'awk-search/1.0',
        ...this.getDefaultHeaders(),
      },
    });

    // Request interceptor for rate limiting
    client.interceptors.request.use(async (config) => {
      await this.enforceRateLimit();
      this.requestCount++;
      this.lastRequestAt = Date.now();
      return config;
    });

    // Response interceptor for error handling
    client.interceptors.response.use(
      (response) => response,
      (error: AxiosError) => {
        this.errorCount++;
        return Promise.reject(error);
      }
    );

    return client;
  }

  /**
   * Get base URL for the backend
   */
  protected abstract getBaseUrl(): string;

  /**
   * Get default headers for requests
   */
  protected getDefaultHeaders(): Record<string, string> {
    return {};
  }

  /**
   * Enforce rate limiting.
   *
   * Serialized through a promise chain so concurrency is honoured. A request that
   * never reaches the network still consumes its slot (the clock advances when
   * the request is dispatched, not when it succeeds), which keeps the outbound
   * rate bounded — the property the target actually cares about.
   */
  protected async enforceRateLimit(): Promise<void> {
    if (this.rateLimit <= 0) return;

    const minInterval = 60000 / this.rateLimit;
    // Chain onto whatever is already waiting, then wait for this request's turn.
    const turn = this.rateLimitChain.then(async () => {
      const elapsed = Date.now() - this.lastRequestAt;
      if (elapsed < minInterval) {
        await new Promise((resolve) => setTimeout(resolve, minInterval - elapsed));
      }
      // Stamp *this* departure so the next chained request measures from here.
      // Without it a fast server let request N+1 and N+2 measure against the
      // same first arrival and go out together.
      this.lastRequestAt = Date.now();
    });
    // The next caller must wait for *this* caller's turn to finish, so swap the
    // tail before awaiting.
    this.rateLimitChain = turn;
    await turn;
  }

  /**
   * Execute search - must be implemented by subclasses
   */
  abstract search(req: SearchRequest, signal?: AbortSignal): Promise<SearchResponse>;

  /**
   * Health check - must be implemented by subclasses
   */
  abstract healthCheck(): Promise<HealthStatus>;

  /**
   * Get backend configuration
   */
  getConfig(): BackendConfig {
    return { ...this.config };
  }

  /**
   * Build search request payload - must be implemented by subclasses
   */
  protected abstract buildSearchPayload(req: SearchRequest): Record<string, unknown>;

  /**
   * Parse search response - must be implemented by subclasses
   */
  protected abstract parseSearchResponse(
    data: unknown,
    request: SearchRequest,
    latencyMs: number
  ): SearchResponse;

  /**
   * Execute search with retries.
   *
   * `signal` is the caller's abort signal (CONTRACT.md §1.4). A cancelled call is
   * never retried — retrying would spend `maxRetries` more backend calls for a
   * result nobody is waiting for — so an abort is rethrown at once and the loop
   * also refuses to start another attempt after it fires.
   */
  protected async executeWithRetries<T>(
    operation: () => Promise<T>,
    request: SearchRequest,
    signal?: AbortSignal
  ): Promise<T> {
    let lastError: Error | undefined;
    const maxRetries = this.maxRetries;
    // A retry loop with only a per-attempt timeout multiplies the wait by
    // (maxRetries + 1) and adds backoff on top: 4 x 10s + 7s by default. Cap
    // the whole call at 30s (while never making it shorter than one attempt),
    // and only begin a retry when a full attempt still fits in the budget.
    const totalBudgetMs = Math.max(this.timeoutMs, Math.min(this.timeoutMs * (maxRetries + 1), 30_000));
    const deadline = Date.now() + totalBudgetMs;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal?.aborted) throw abortError(signal);

      try {
        return await operation();
      } catch (error) {
        lastError = error as Error;

        // A caller cancel is final: no retry, no backoff.
        if (signal?.aborted) throw error;

        // Don't retry on certain errors
        if (axios.isAxiosError(error)) {
          const status = error.response?.status;
          // Don't retry client errors (4xx) except 429 (rate limit)
          if (status && status >= 400 && status < 500 && status !== 429) {
            throw error;
          }
        }

        // Last attempt
        if (attempt === maxRetries) {
          break;
        }

        // Exponential backoff with jitter, bounded by the remaining budget.
        const baseDelay = Math.min(1000 * Math.pow(2, attempt), 10000);
        const jitter = Math.random() * 500;
        const remainingAfter = deadline - Date.now();
        if (remainingAfter < this.timeoutMs) break;
        const maxDelay = remainingAfter - this.timeoutMs;
        const serverDelay = retryAfterMs(error);
        // A Retry-After longer than our whole remaining budget means "don't
        // retry now", not "retry early".
        if (serverDelay !== undefined && serverDelay > maxDelay) break;
        const delay = Math.min(Math.max(baseDelay + jitter, serverDelay ?? 0), maxDelay);
        await sleepWithSignal(delay, signal);
      }
    }

    throw lastError;
  }

  /**
   * Create a standardized search result
   */
  /**
   * What this backend supports. Subclasses narrow it; the default is the
   * least-capable shape so a backend that does not declare support is never
   * scheduled for a request it cannot honour.
   */
  readonly capabilities: BackendCapabilities = {
    maxResultsPerCall: 10,
    supportsTimeRange: false,
    supportsLanguage: false,
    supportsSafeSearch: false,
    supportsDomainFilter: false,
    requiresApiKey: false,
  };

  protected createSearchResult(
    item: Record<string, unknown>,
    source: string,
    position: number
  ): SearchResult {
    return {
      id: this.generateResultId(item, source),
      title: this.extractTitle(item),
      url: this.extractUrl(item),
      snippet: this.extractSnippet(item),
      rawContent: this.extractRawContent(item),
      score: this.extractScore(item),
      source,
      sources: [source],
      position,
      publishedDate: this.extractPublishedDate(item),
      images: this.extractImages(item),
      metadata: this.extractMetadata(item),
    };
  }

  /**
   * Generate unique result ID
   */
  protected generateResultId(item: Record<string, unknown>, source: string): string {
    const url = this.extractUrl(item);
    const title = this.extractTitle(item);
    const hash = this.simpleHash(`${source}:${url}:${title}`);
    return `${source}_${hash}`;
  }

  /**
   * Simple hash function
   */
  protected simpleHash(str: string): string {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash;
    }
    return Math.abs(hash).toString(36);
  }

  // Extraction methods - can be overridden by subclasses
  protected extractTitle(item: Record<string, unknown>): string {
    return (item.title as string) || (item.name as string) || 'Untitled';
  }

  protected extractUrl(item: Record<string, unknown>): string {
    return (item.url as string) || (item.link as string) || '';
  }

  protected extractSnippet(item: Record<string, unknown>): string {
    return (item.snippet as string) ||
           (item.description as string) ||
           (item.content as string) ||
           (item.abstract as string) ||
           '';
  }

  protected extractRawContent(item: Record<string, unknown>): string | undefined {
    return item.raw_content as string || item.content as string || undefined;
  }

  protected extractScore(item: Record<string, unknown>): number | undefined {
    const score = item.score as number || item.relevance as number || item.rank as number;
    return typeof score === 'number' ? Math.max(0, Math.min(1, score)) : undefined;
  }

  protected extractPublishedDate(item: Record<string, unknown>): string | undefined {
    return item.published_date as string ||
           item.publishedDate as string ||
           item.date as string ||
           item.pubDate as string ||
           undefined;
  }

  protected extractImages(item: Record<string, unknown>): string[] | undefined {
    const images = item.images as string[] || item.image_url as string || item.thumbnail as string;
    if (Array.isArray(images)) return images;
    if (typeof images === 'string') return [images];
    return undefined;
  }

  protected extractMetadata(item: Record<string, unknown>): Record<string, unknown> | undefined {
    const { title, url, link, snippet, description, content, abstract, raw_content, score, relevance, rank,
            published_date, publishedDate, date, pubDate, images, image_url, thumbnail, ...rest } = item;
    return Object.keys(rest).length > 0 ? rest : undefined;
  }

  /**
   * Get backend stats
   */
  getStats() {
    return {
      id: this.id,
      name: this.name,
      requestCount: this.requestCount,
      errorCount: this.errorCount,
      errorRate: this.requestCount > 0 ? this.errorCount / this.requestCount : 0,
      lastRequestAt: this.lastRequestAt,
    };
  }
}
