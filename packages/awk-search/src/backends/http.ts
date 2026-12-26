/**
 * Key-less engines that answer plain HTTP, so no browser is involved.
 *
 * ## Why these are not browser engines
 *
 * Startpage answers a form POST with the full result HTML but puts a
 * proof-of-work challenge in front of a real browser, and the news RSS
 * endpoints are static XML. Driving them through the browser transport would
 * only add a challenge page or an XML viewer wrapper, so they use the plain
 * HTTP transport the host installs (proxy-aware when one is configured).
 *
 * ## Engines
 *
 *  - `startpage`    — Google-backed web results, POST form, no key
 *  - `bing-news`    — Bing News RSS, no key
 *  - `google-news`  — Google News RSS, no key (unreachable without a proxy in CN)
 *
 * Parsers are pure functions over HTML/XML so they are testable offline.
 *
 * @module @awk/search/backends/http
 */

import type { BackendCapabilities, SearchRequest, SearchResponse, SearchResult, HealthStatus, BackendConfig } from '../types.js';
import type { ISearchBackend } from '../types.js';
import { attribute, scanAnchors, textOf } from './free.js';

/** Engines this adapter can drive. */
export type HttpEngine = 'startpage' | 'bing-news' | 'google-news';

/** Request shape handed to the injected text transport. */
export interface HttpRequestInit {
  signal?: AbortSignal;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
}

export interface HttpBackendOptions {
  /** Maximum results to parse out of one response. */
  maxResults?: number;
  /** Per-request timeout; the row's `timeoutMs` reaches this. */
  timeoutMs?: number;
  /** Injected for tests and for a proxied exit; defaults to global fetch. */
  fetchText?: (url: string, init?: HttpRequestInit) => Promise<string>;
}

interface ParsedHit {
  title: string;
  url: string;
  snippet: string;
}

const DEFAULT_TIMEOUT_MS = 20_000;

/** A current Chrome UA: these endpoints reject a library-shaped client. */
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36';

const HTML_HEADERS: Record<string, string> = {
  'user-agent': BROWSER_UA,
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
};

const RSS_HEADERS: Record<string, string> = {
  'user-agent': BROWSER_UA,
  accept: 'application/rss+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
};

/** CJK ideographs decide the Google News edition: the CN edition indexes Chinese sources. */
function hasCjk(query: string): boolean {
  return /[\u3400-\u9fff\uf900-\ufaff]/.test(query);
}

const REQUESTS: Record<HttpEngine, (query: string) => { url: string; init: HttpRequestInit }> = {
  startpage: (query) => ({
    url: 'https://www.startpage.com/sp/search',
    init: {
      method: 'POST',
      headers: { ...HTML_HEADERS, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ query, language: 'english', lui: 'english' }).toString(),
    },
  }),
  'bing-news': (query) => ({
    url: `https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=RSS`,
    init: { headers: RSS_HEADERS },
  }),
  'google-news': (query) => {
    const edition = hasCjk(query) ? { hl: 'zh-CN', gl: 'CN', ceid: 'CN:zh-Hans' } : { hl: 'en-US', gl: 'US', ceid: 'US:en' };
    return {
      url: `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=${edition.hl}&gl=${edition.gl}&ceid=${encodeURIComponent(edition.ceid)}`,
      init: { headers: RSS_HEADERS },
    };
  },
};

/**
 * Startpage: `<a class="result-title">` headings followed by `<p class="description">`.
 *
 * Some headings link to Startpage's own `/clev?…` click tracker instead of the
 * destination. The destination is then the breadcrumb rendered just before the
 * heading (`https://host › path › page`), which is rebuilt here.
 *
 * @param html - result page HTML.
 * @param limit - maximum hits.
 * @returns parsed hits.
 */
/** Drop the space tag stripping leaves before punctuation. */
function tidy(value: string): string {
  return value.replace(/\s+([.,;:!?])/g, '$1');
}

export function parseStartpage(html: string, limit = 10): ParsedHit[] {
  const hits: ParsedHit[] = [];
  for (const { attrs, body, start, end } of scanAnchors(html)) {
    const className = attribute(attrs, 'class') ?? '';
    if (!className.split(/\s+/).includes('result-title')) continue;
    const title = tidy(textOf(body));
    if (!title) continue;
    let url = attribute(attrs, 'href') ?? '';
    if (!/^https?:\/\//i.test(url)) {
      const before = html.slice(Math.max(0, start - 3000), start);
      const crumbs = [...before.matchAll(/<span class="link-text[^"]*">([\s\S]*?)<\/span>\s*<\/a>/g)];
      const crumb = crumbs.length > 0 ? crumbs[crumbs.length - 1]?.[1] : undefined;
      if (crumb !== undefined) {
        const parts = textOf(crumb).split('›').map((part) => part.trim()).filter(Boolean);
        const origin = parts[0];
        if (origin !== undefined && /^https?:\/\//i.test(origin)) {
          // A responsive page renders the breadcrumb twice; the repeat starts
          // with another origin, possibly inside the same segment.
          const path: string[] = [];
          for (const part of parts.slice(1)) {
            const repeat = part.search(/\shttps?:\/\//i);
            if (repeat >= 0) {
              const head = part.slice(0, repeat).trim();
              if (head !== '') path.push(head);
              break;
            }
            if (/^https?:\/\//i.test(part)) break;
            path.push(part);
          }
          url = origin.replace(/\/+$/, '') + (path.length > 0 ? `/${path.join('/')}` : '');
        }
      }
    }
    if (!/^https?:\/\//i.test(url)) continue;
    const after = html.slice(end, end + 3000);
    const description = /<p class="description[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(after);
    hits.push({ title, url, snippet: description ? tidy(textOf(description[1] ?? '')) : '' });
    if (hits.length >= limit) break;
  }
  return hits;
}

/** Decode the entities and CDATA an RSS item carries. */
function decodeXml(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

/** Read one element's text from an RSS item (namespace prefixes allowed). */
function xmlTag(item: string, name: string): string {
  const match = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(item);
  return match?.[1] ?? '';
}

/**
 * RSS 2.0 news items.
 *
 * Bing wraps the publisher URL in an `apiclick.aspx?…&url=` redirect, which is
 * decoded here. Google News links are opaque `news.google.com/rss/articles/…`
 * redirects that only a browser can follow, so they are kept as they are.
 *
 * @param body - RSS response body.
 * @param limit - maximum hits.
 * @param engine - which feed this is, deciding link and snippet handling.
 * @returns parsed hits.
 */
export function parseRss(body: string, limit = 10, engine: 'bing-news' | 'google-news' = 'bing-news'): ParsedHit[] {
  const hits: ParsedHit[] = [];
  for (const match of body.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const item = match[1] ?? '';
    const title = decodeXml(xmlTag(item, 'title')).replace(/\s+/g, ' ').trim();
    let url = decodeXml(xmlTag(item, 'link')).trim();
    if (!title || !/^https?:\/\//i.test(url)) continue;
    if (engine === 'bing-news') {
      try {
        const target = new URL(url).searchParams.get('url');
        if (target !== null && /^https?:\/\//i.test(target)) url = target;
      } catch {
        /* keep the wrapper */
      }
    }
    const description = decodeXml(xmlTag(item, 'description'));
    const pubDate = decodeXml(xmlTag(item, 'pubDate')).trim();
    const source = decodeXml(xmlTag(item, 'News:Source') || xmlTag(item, 'source')).replace(/\s+/g, ' ').trim();
    const snippet = engine === 'google-news'
      ? [source, pubDate].filter(Boolean).join(' · ')
      : textOf(description);
    hits.push({ title, url, snippet: snippet.slice(0, 220) });
    if (hits.length >= limit) break;
  }
  return hits;
}

const PARSERS: Record<HttpEngine, (body: string, limit: number) => ParsedHit[]> = {
  startpage: parseStartpage,
  'bing-news': (body, limit) => parseRss(body, limit, 'bing-news'),
  'google-news': (body, limit) => parseRss(body, limit, 'google-news'),
};

/** Whether an empty hit list is a legitimate zero-result response. */
function isEmptyValidResponse(engine: HttpEngine, body: string): boolean {
  if (engine === 'startpage') {
    const sample = body.length > 2_000_000 ? body.slice(0, 2_000_000) : body;
    return /\bno[-_\s]+results?\b|did not match any|didn't match any|could not find any|没有找到|未找到|无结果/i.test(sample);
  }
  // A well-formed feed with no `<item>` is an honest "nothing in the news".
  return /<rss\b|<feed\b/i.test(body);
}

/** Host of a URL, for error messages. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'the engine';
  }
}

/** Plain fetch with the caller's method, headers and body. */
async function defaultFetchText(url: string, init: HttpRequestInit = {}): Promise<string> {
  const response = await fetch(url, {
    method: init.method ?? 'GET',
    ...(init.headers !== undefined ? { headers: init.headers } : {}),
    ...(init.body !== undefined ? { body: init.body } : {}),
    ...(init.signal !== undefined ? { signal: init.signal } : {}),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${hostOf(url)}`);
  return await response.text();
}

/**
 * A search backend over one key-less HTTP engine.
 *
 * It implements the same `ISearchBackend` surface as the other adapters, so
 * fusion, dedupe, circuit breaking and caching apply unchanged.
 */
export class HttpSearchBackend implements ISearchBackend {
  readonly id: string;
  readonly name: string;
  readonly priority: number;
  readonly costPerRequest = 0;
  /** Key-less and always on; the orchestrator may still skip it. */
  readonly enabled = true;
  /** No time, language, safe-search or domain filter is sent to these engines. */
  readonly capabilities: BackendCapabilities = {
    maxResultsPerCall: 30,
    supportsTimeRange: false,
    supportsLanguage: false,
    supportsSafeSearch: false,
    supportsDomainFilter: false,
    requiresApiKey: false,
  };

  constructor(
    private readonly engine: HttpEngine,
    private readonly options: HttpBackendOptions,
    meta?: { id?: string; priority?: number },
  ) {
    this.id = meta?.id ?? `free-${engine}`;
    this.name = `HTTP ${engine}`;
    this.priority = meta?.priority ?? 40;
  }

  /** The row-shaped config the orchestrator echoes back for diagnostics. */
  getConfig(): BackendConfig {
    return {
      id: this.id,
      name: this.name,
      priority: this.priority,
      costPerRequest: this.costPerRequest,
      enabled: this.enabled,
      config: { engine: this.engine },
    };
  }

  /** These engines need no credential, so they are always "available". */
  async healthCheck(): Promise<HealthStatus> {
    return { backendId: this.id, healthy: true, checkedAt: Date.now() };
  }

  /**
   * Run one query.
   *
   * @param req - query and options.
   * @param signal - cancellation.
   * @returns a normalised response, or an error the orchestrator can route around.
   */
  async search(req: SearchRequest, signal?: AbortSignal): Promise<SearchResponse> {
    const startedAt = Date.now();
    const requested = req.options?.maxResults ?? this.options.maxResults ?? 10;
    const limit = Math.max(1, Math.min(Number.isFinite(requested) ? Math.trunc(requested) : 10, 30));
    const { url, init } = REQUESTS[this.engine](req.query);
    const rawBody = await this.load(url, init, signal);
    const body = rawBody.length > 4_000_000 ? rawBody.slice(0, 4_000_000) : rawBody;
    const hits = PARSERS[this.engine](body, limit);
    if (hits.length === 0 && !isEmptyValidResponse(this.engine, body)) {
      throw new Error(
        `${this.engine}: no results parsed (the page may be a challenge or a layout change)`,
      );
    }
    const results: SearchResult[] = hits.map((hit, index) => ({
      id: `${this.id}-${index + 1}`,
      title: hit.title,
      url: hit.url,
      snippet: hit.snippet,
      score: 1 / (index + 1),
      source: this.id,
      sources: [this.id],
    }));
    return {
      results,
      metadata: {
        query: req.query,
        totalResults: results.length,
        fromCache: false,
        backendMetadata: { backendsUsed: [this.id], backendCount: 1 },
      },
      source: this.id,
      latencyMs: Date.now() - startedAt,
      fromCache: false,
    };
  }

  /** Fetch the body under the row timeout and the caller's cancellation. */
  private async load(url: string, init: HttpRequestInit, signal?: AbortSignal): Promise<string> {
    const fetchText = this.options.fetchText ?? defaultFetchText;
    const timeoutMs = typeof this.options.timeoutMs === 'number' && Number.isFinite(this.options.timeoutMs) && this.options.timeoutMs > 0
      ? this.options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = (): void => controller.abort();
    if (signal?.aborted === true) controller.abort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await fetchText(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}
