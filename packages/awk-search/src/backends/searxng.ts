/**
 * SearXNG search backend adapter
 * Self-hosted fallback search backend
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

interface SearXNGSearchRequest {
  [key: string]: unknown;
  q: string;
  categories?: string[];
  engines?: string[];
  language?: string;
  pageno?: number;
  time_range?: string;
  safesearch?: number;
  format?: 'json' | 'html';
}

interface SearXNGSearchResponse {
  query: string;
  number_of_results: number;
  results: SearXNGResult[];
  answers?: SearXNGAnswer[];
  corrections?: string[];
  infoboxes?: unknown[];
  suggestions?: string[];
  unresponsive_engines?: string[];
}

interface SearXNGResult {
  [key: string]: unknown;
  url: string;
  title: string;
  content: string;
  engine: string;
  score?: number;
  publishedDate?: string;
  engines?: string[];
  positions?: number[];
  img_src?: string;
  thumbnail?: string;
}

interface SearXNGAnswer {
  text: string;
  type: string;
}

/**
 * SearXNG search backend implementation
 */
export class SearXNGBackend extends BaseSearchBackend {
  /**
   * `language` / `time_range` / `safesearch` are real SearXNG parameters. The
   * adapter asks for one page and does not send a page size, so the ceiling is
   * the instance's own `results_per_page` (10 by default).
   */
  override readonly capabilities: BackendCapabilities = {
    maxResultsPerCall: 10,
    supportsTimeRange: true,
    supportsLanguage: true,
    supportsSafeSearch: true,
    supportsDomainFilter: false,
    requiresApiKey: false,
  };

  private readonly instanceName: string;

  constructor(config: BackendConfig) {
    super(config);
    this.instanceName = (config.config.instanceName as string) || 'searxng';
  }

  protected getBaseUrl(): string {
    return (this.config.config.baseUrl as string) || 'http://localhost:8080';
  }

  protected buildSearchPayload(req: SearchRequest): Record<string, unknown> {
    const options = req.options || {};

    const payload: SearXNGSearchRequest = {
      q: req.query,
      format: 'json',
      pageno: 1,
      language: options.language || 'en',
      // SearXNG's `safesearch`: 0 off, 1 moderate, 2 strict. The default stays
      // moderate (unchanged behaviour); `false` turns it off.
      safesearch: options.safeSearch === false ? 0 : 1,
    };

    // Normalised to a bucket by `SearchService`; the raw `{from,to}` form has no
    // expressible value here, so it is left unset rather than guessed.
    if (typeof options.timeRange === 'string') {
      const timeRangeMap: Record<string, string> = {
        day: 'day',
        week: 'week',
        month: 'month',
        year: 'year',
      };
      payload.time_range = timeRangeMap[options.timeRange];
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
      throw new Error('searxng: malformed search response (not an object)');
    }
    const response = data as SearXNGSearchResponse;
    if (!Array.isArray(response.results)) {
      throw new Error('searxng: malformed search response (results missing)');
    }
    const results: SearchResult[] = response.results.map((item, index) =>
      this.createSearchResult(item, this.id, index + 1)
    );

    const metadata: ResponseMetadata = {
      query: response.query,
      totalResults: response.number_of_results,
      fromCache: false,
      backendMetadata: {
        answers: response.answers,
        corrections: response.corrections,
        suggestions: response.suggestions,
        unresponsiveEngines: response.unresponsive_engines,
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

  protected override extractScore(item: Record<string, unknown>): number | undefined {
    // SearXNG doesn't always provide scores, use position-based scoring
    const score = item.score as number;
    if (typeof score === 'number') {
      return Math.max(0, Math.min(1, score));
    }
    // Fallback: position-based score (higher position = higher score)
    const positions = item.positions as number[] | undefined;
    const position = positions?.[0];
    if (position) {
      return Math.max(0.1, 1 - (position - 1) * 0.1);
    }
    return undefined;
  }

  protected override extractImages(item: Record<string, unknown>): string[] | undefined {
    const images: string[] = [];
    if (item.img_src) images.push(item.img_src as string);
    if (item.thumbnail) images.push(item.thumbnail as string);
    return images.length > 0 ? images : undefined;
  }

  override async search(req: SearchRequest, signal?: AbortSignal): Promise<SearchResponse> {
    const startTime = Date.now();

    const response = await this.executeWithRetries(async () => {
      const payload = this.buildSearchPayload(req);
      return this.httpClient.get<SearchResponse>('/search', {
        params: payload,
        ...(signal === undefined ? {} : { signal }),
      });
    }, req, signal);
    return this.parseSearchResponse(response.data, req, Date.now() - startTime);
  }

  override async healthCheck(): Promise<HealthStatus> {
    const startTime = Date.now();

    try {
      // Check SearXNG instance health via stats endpoint or simple search
      const response = await this.httpClient.get('/stats', { timeout: 5000 });

      return {
        backendId: this.id,
        healthy: response.status === 200,
        latencyMs: Date.now() - startTime,
        checkedAt: Date.now(),
        metadata: {
          instanceName: this.instanceName,
          stats: response.data,
        },
      };
    } catch (error) {
      // Fallback: try a simple search
      try {
        await this.httpClient.get('/search', {
          params: { q: 'health check', format: 'json', pageno: 1 },
          timeout: 5000,
        });
        return {
          backendId: this.id,
          healthy: true,
          latencyMs: Date.now() - startTime,
          checkedAt: Date.now(),
        };
      } catch {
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
}

/**
 * Factory function for creating SearXNG backend
 */
export function createSearXNGBackend(config: BackendConfig): SearXNGBackend {
  return new SearXNGBackend(config);
}
