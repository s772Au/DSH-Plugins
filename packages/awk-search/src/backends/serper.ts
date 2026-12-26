/**
 * Serper (Google Search API) backend adapter
 * Optional backup search backend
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

interface SerperSearchRequest {
  [key: string]: unknown;
  q: string;
  gl?: string; // country code
  hl?: string; // language code
  num?: number; // number of results
  page?: number;
  type?: 'search' | 'news' | 'images' | 'places' | 'shopping';
  tbs?: string; // time range
  safe?: 'active' | 'off';
}

interface SerperSearchResponse {
  /** Present on most responses, but not guaranteed — treat as optional. */
  searchParameters?: {
    q?: string;
    gl?: string;
    hl?: string;
    type?: string;
  };
  organic?: SerperOrganicResult[];
  news?: SerperNewsResult[];
  images?: SerperImageResult[];
  places?: SerperPlaceResult[];
  shopping?: SerperShoppingResult[];
  knowledgeGraph?: SerperKnowledgeGraph;
  answerBox?: SerperAnswerBox;
  relatedSearches?: SerperRelatedSearch[];
  credits: number;
}

interface SerperOrganicResult {
  [key: string]: unknown;
  title: string;
  link: string;
  snippet: string;
  position: number;
  date?: string;
  sitelinks?: SerperSitelink[];
  richSnippet?: Record<string, unknown>;
}

interface SerperNewsResult {
  [key: string]: unknown;
  title: string;
  link: string;
  snippet: string;
  position: number;
  date: string;
  source: string;
  imageUrl?: string;
}

interface SerperImageResult {
  title: string;
  imageUrl: string;
  imageWidth: number;
  imageHeight: number;
  source: string;
  link: string;
  position: number;
}

interface SerperPlaceResult {
  title: string;
  placeId: string;
  address: string;
  rating: number;
  reviews: number;
  type: string;
  link: string;
  position: number;
}

interface SerperShoppingResult {
  title: string;
  link: string;
  price: string;
  currency: string;
  rating: number;
  reviews: number;
  source: string;
  position: number;
}

interface SerperKnowledgeGraph {
  title: string;
  type: string;
  description: string;
  link: string;
  attributes: Record<string, string>;
}

interface SerperAnswerBox {
  title: string;
  link: string;
  snippet: string;
  type: string;
  answer?: string;
}

interface SerperRelatedSearch {
  query: string;
}

interface SerperSitelink {
  title: string;
  link: string;
}

/**
 * Serper search backend implementation
 */
export class SerperBackend extends BaseSearchBackend {
  /** `hl` languages, `tbs` time buckets, `safe` mode; `num` is capped at 100. */
  override readonly capabilities: BackendCapabilities = {
    maxResultsPerCall: 100,
    supportsTimeRange: true,
    supportsLanguage: true,
    supportsSafeSearch: true,
    supportsDomainFilter: false,
    requiresApiKey: true,
  };

  private readonly apiKey: string;

  constructor(config: BackendConfig) {
    super(config);
    this.apiKey = config.config.apiKey as string;

    if (!this.apiKey) {
      throw new Error('Serper API key is required');
    }
  }

  protected override getBaseUrl(): string {
    return (this.config.config.baseUrl as string) || 'https://google.serper.dev';
  }

  protected override getDefaultHeaders(): Record<string, string> {
    // The base constructor builds the HTTP client (calling this) before this
    // subclass's field initialisers run, so read the key from `config`.
    const key = (this.config.config.apiKey as string | undefined) ?? this.apiKey;
    return key ? { 'X-API-KEY': key } : {};
  }

  protected buildSearchPayload(req: SearchRequest): Record<string, unknown> {
    const options = req.options || {};

    const payload: SerperSearchRequest = {
      q: req.query,
      gl: options.region || 'us',
      hl: options.language || 'en',
      num: options.maxResults || 10,
      page: 1,
      type: 'search',
      // Serper's `safe` is the only safe-search control it exposes; the default
      // stays 'active' (unchanged behaviour), `false` opts out.
      safe: options.safeSearch === false ? 'off' : 'active',
    };

    // Normalised to a bucket by `SearchService`; the raw `{from,to}` form has no
    // expressible value here, so it is left unset rather than guessed.
    if (typeof options.timeRange === 'string') {
      const tbsMap: Record<string, string> = {
        day: 'qdr:d',
        week: 'qdr:w',
        month: 'qdr:m',
        year: 'qdr:y',
      };
      payload.tbs = tbsMap[options.timeRange];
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
      throw new Error('serper: malformed search response (not an object)');
    }
    const response = data as SerperSearchResponse;
    const results: SearchResult[] = [];
    if (response.organic !== undefined && !Array.isArray(response.organic)) {
      throw new Error('serper: malformed search response (organic is not an array)');
    }
    if (response.news !== undefined && !Array.isArray(response.news)) {
      throw new Error('serper: malformed search response (news is not an array)');
    }

    // Parse organic results
    if (response.organic) {
      response.organic.forEach((item, index) => {
        results.push(this.createSearchResult(item, this.id, item.position));
      });
    }

    // Parse news results if available
    if (response.news) {
      response.news.forEach((item) => {
        results.push(this.createSearchResult(item, this.id, item.position));
      });
    }

    // Parse knowledge graph
    let answer: string | undefined;
    if (response.answerBox) {
      answer = response.answerBox.answer || response.answerBox.snippet;
    }

    const metadata: ResponseMetadata = {
      // Serper omits `searchParameters` on some responses; a missing echo of
      // the query must not fail the whole search.
      query: response.searchParameters?.q ?? request.query,
      fromCache: false,
      backendMetadata: {
        answerBox: response.answerBox,
        knowledgeGraph: response.knowledgeGraph,
        relatedSearches: response.relatedSearches,
        credits: response.credits,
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

  protected override extractTitle(item: Record<string, unknown>): string {
    return (item.title as string) || 'Untitled';
  }

  protected override extractUrl(item: Record<string, unknown>): string {
    return (item.link as string) || (item.url as string) || '';
  }

  protected override extractSnippet(item: Record<string, unknown>): string {
    return (item.snippet as string) || (item.description as string) || '';
  }

  protected override extractPublishedDate(item: Record<string, unknown>): string | undefined {
    return item.date as string || undefined;
  }

  protected override extractImages(item: Record<string, unknown>): string[] | undefined {
    const images: string[] = [];
    if (item.imageUrl) images.push(item.imageUrl as string);
    if (item.thumbnail) images.push(item.thumbnail as string);
    if (item.img_src) images.push(item.img_src as string);
    return images.length > 0 ? images : undefined;
  }

  override async search(req: SearchRequest, signal?: AbortSignal): Promise<SearchResponse> {
    const startTime = Date.now();

    const response = await this.executeWithRetries(async () => {
      const payload = this.buildSearchPayload(req);
      return this.httpClient.post<SearchResponse>(
        '/search',
        payload,
        signal === undefined ? undefined : { signal }
      );
    }, req, signal);
    // Parse after the retry loop: a malformed 200 is fail-fast, not a reason to
    // resend a paid query up to maxRetries more times.
    return this.parseSearchResponse(response.data, req, Date.now() - startTime);
  }

  override async healthCheck(): Promise<HealthStatus> {
    const startTime = Date.now();

    try {
      // Simple search to check health
      const response = await this.httpClient.post('/search', {
        q: 'health check',
        num: 1,
      });

      return {
        backendId: this.id,
        healthy: response.status === 200,
        latencyMs: Date.now() - startTime,
        checkedAt: Date.now(),
        metadata: {
          credits: response.data.credits,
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
 * Factory function for creating Serper backend
 */
export function createSerperBackend(config: BackendConfig): SerperBackend {
  return new SerperBackend(config);
}
