/**
 * Tavily search backend adapter
 * Primary search backend with high-quality results
 */

import { BaseSearchBackend } from './base.js';
import {
  SearchRequest,
  SearchResponse,
  SearchResult,
  HealthStatus,
  BackendConfig,
  BackendCapabilities,
  ResponseMetadata,
} from '../types.js';

interface TavilySearchRequest {
  [key: string]: unknown;
  query: string;
  search_depth?: 'basic' | 'advanced';
  topic?: 'general' | 'news';
  max_results?: number;
  include_domains?: string[];
  exclude_domains?: string[];
  include_answer?: boolean;
  include_raw_content?: boolean;
  include_images?: boolean;
  /** Server-side recency window. Sent together with `filter_by_published_date`. */
  time_range?: 'day' | 'week' | 'month' | 'year';
  /** Makes `time_range` actually filter and return `published_date`. */
  filter_by_published_date?: boolean;
  /** Absolute publication window (`YYYY-MM-DD`), exact where a bucket is not. */
  start_date?: string;
  end_date?: string;
}

interface TavilySearchResponse {
  query: string;
  answer?: string;
  results: TavilyResult[];
  response_time: number;
  images?: TavilyImage[];
}

interface TavilyResult {
  [key: string]: unknown;
  title: string;
  url: string;
  content: string;
  raw_content?: string;
  score: number;
  published_date?: string;
}

interface TavilyImage {
  url: string;
  description?: string;
}

interface TavilyHealthResponse {
  status: string;
  version?: string;
}

/**
 * Tavily search backend implementation
 */
export class TavilyBackend extends BaseSearchBackend {
  /**
   * Tavily's API takes `time_range` (day|week|month|year) for recency, but no
   * language or safe-search parameter; domain lists exist upstream
   * (`include_domains`/`exclude_domains`) yet are applied by the service-level
   * domain filter for every backend, so the capability stays false here.
   * `max_results` is capped at 20 by the service.
   */
  override readonly capabilities: BackendCapabilities = {
    maxResultsPerCall: 20,
    supportsTimeRange: true,
    supportsLanguage: false,
    supportsSafeSearch: false,
    supportsDomainFilter: false,
    requiresApiKey: true,
  };

  private readonly apiKey: string;

  constructor(config: BackendConfig) {
    super(config);
    this.apiKey = config.config.apiKey as string;

    if (!this.apiKey) {
      throw new Error('Tavily API key is required');
    }
  }

  protected override getBaseUrl(): string {
    return (this.config.config.baseUrl as string) || 'https://api.tavily.com';
  }

  protected override getDefaultHeaders(): Record<string, string> {
    // Read the key from `config`, not `this.apiKey`: the base constructor builds
    // the HTTP client (and therefore calls this method) before this subclass's
    // field initialisers run, so `this.apiKey` is still undefined here.
    const key = (this.config.config.apiKey as string | undefined) ?? this.apiKey;
    return key ? { 'Authorization': `Bearer ${key}` } : {};
  }

  protected buildSearchPayload(req: SearchRequest): Record<string, unknown> {
    const options = req.options || {};

    const payload: TavilySearchRequest = {
      query: req.query,
      search_depth: options.depth || 'basic',
      max_results: options.maxResults || 10,
      include_answer: options.includeAnswer ?? false,
      include_raw_content: options.includeRawContent ?? false,
      include_images: options.includeImages ?? false,
    };

    // `SearchService` normalises the contract's `{from,to}` window onto one of
    // these buckets before scheduling; a direct caller passing the object form has
    // no expressible value here, so it is left unset rather than guessed.
    //
    // Tavily's current `/search` contract takes `time_range` for recency and only
    // filters (and returns `published_date`) when `filter_by_published_date` is
    // true. The old `days` parameter is legacy/`topic: news` only: live probing
    // on 2026-10-26 showed `days: 7` does not filter at all, while
    // `time_range: "week" + filter_by_published_date: true` returns dated results
    // from the last week. Sending both is therefore required, not optional.
    // Prefer the caller's absolute window: a bucket is relative to *now*, so
    // `{from:'2026-08-01', to:'2026-08-31'}` mapped to `year` let pages from
    // outside the requested month through. Tavily accepts `start_date`/`end_date`
    // (YYYY-MM-DD) and filters on them when `filter_by_published_date` is set.
    const window = options.timeRangeWindow;
    const isoDay = (value: string | undefined): string | undefined => {
      if (value === undefined) return undefined;
      const parsed = Date.parse(value);
      if (!Number.isFinite(parsed)) return undefined;
      return new Date(parsed).toISOString().slice(0, 10);
    };
    const startDate = isoDay(window?.from);
    const endDate = isoDay(window?.to);
    if (startDate !== undefined || endDate !== undefined) {
      if (startDate !== undefined) payload.start_date = startDate;
      if (endDate !== undefined) payload.end_date = endDate;
      payload.filter_by_published_date = true;
    } else if (typeof options.timeRange === 'string') {
      payload.time_range = options.timeRange;
      payload.filter_by_published_date = true;
    }

    if (options.customParams) {
      Object.assign(payload, options.customParams);
    }

    return payload;
  }

  protected parseSearchResponse(
    data: unknown,
    request: SearchRequest,
    latencyMs: number
  ): SearchResponse {
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('tavily: malformed search response (not an object)');
    }
    const response = data as TavilySearchResponse;
    if (!Array.isArray(response.results)) {
      throw new Error('tavily: malformed search response (results missing)');
    }
    const results: SearchResult[] = response.results.map((item, index) =>
      this.createSearchResult(item, this.id, index + 1)
    );

    // Add images to results if available
    const images = response.images;
    if (images && images.length > 0) {
      results.forEach((result, index) => {
        const image = images[index];
        if (image) {
          result.images = [image.url];
        }
      });
    }

    const metadata: ResponseMetadata = {
      query: response.query,
      searchTimeMs: response.response_time * 1000, // Convert to ms
      fromCache: false,
      backendMetadata: {
        answer: response.answer,
        responseTime: response.response_time,
      },
    };

    return {
      results,
      metadata,
      source: this.id,
      latencyMs,
      fromCache: false,
      requestId: request.requestId,
    };
  }

  override async search(req: SearchRequest, signal?: AbortSignal): Promise<SearchResponse> {
    const startTime = Date.now();

    const response = await this.executeWithRetries(async () => {
      const payload = this.buildSearchPayload(req);
      // axios cancels the in-flight request when the caller's signal fires.
      return this.httpClient.post<SearchResponse>(
        '/search',
        payload,
        signal === undefined ? undefined : { signal }
      );
    }, req, signal);
    // Parsing is not a transport failure: a 200 with a changed payload must not
    // trigger another billable POST.
    return this.parseSearchResponse(response.data, req, Date.now() - startTime);
  }

  override async healthCheck(): Promise<HealthStatus> {
    const startTime = Date.now();

    try {
      // Use a simple search to check health
      const response = await this.httpClient.post<TavilyHealthResponse>('/search', {
        query: 'health check',
        max_results: 1,
        search_depth: 'basic',
      });

      return {
        backendId: this.id,
        healthy: response.data.status === 'ok' || response.data.status === 'success',
        latencyMs: Date.now() - startTime,
        checkedAt: Date.now(),
        metadata: {
          version: response.data.version,
        },
      };
    } catch (error) {
      return {
        backendId: this.id,
        healthy: false,
        latencyMs: Date.now() - startTime,
        error: error instanceof Error ? error.message : 'Unknown error',
        checkedAt: Date.now(),
      };
    }
  }
}

/**
 * Factory function for creating Tavily backend
 */
export function createTavilyBackend(config: BackendConfig): TavilyBackend {
  return new TavilyBackend(config);
}
