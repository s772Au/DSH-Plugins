/**
 * Free, key-less search backends that run through a real browser.
 *
 * ## Why a browser
 *
 * The plain HTTP path is not usable for these engines in every network: some
 * environments route only browser traffic, and DuckDuckGo/Google answer a bare
 * `fetch` with 403 while a real Chrome session gets 200. Driving the page also
 * gives the anti-bot measures (UA, `navigator.webdriver`, TLS fingerprint) for
 * free, because it *is* a browser.
 *
 * ## Engines
 *
 *  - `bing`         — HTML result list, stable markup, no key
 *  - `ddg-lite`     — DuckDuckGo's low-bandwidth endpoint, no key
 *  - `wikipedia`    — MediaWiki search API (an encyclopedia, not a web index)
 *  - `mwmbl`        — independent small index with a public JSON API, no key
 *  - `searchmysite` — independent blogs index, HTML result cards, no key
 *  - `baidu`        — the strongest Chinese index; result links are `/link?url=` wrappers
 *
 * Each parser is a pure function over HTML/JSON so it is testable without a
 * browser; the browser is only the transport.
 *
 * @module @awk/search/backends/free
 */

import type { BackendCapabilities, SearchRequest, SearchResponse, SearchResult, HealthStatus, BackendConfig } from '../types.js';
import type { ISearchBackend } from '../types.js';

/** Engines this adapter can drive. */
export type FreeEngine =
  | 'bing'
  | 'ddg-lite'
  | 'wikipedia'
  | 'mwmbl'
  | 'searchmysite'
  | 'baidu';

export interface FreeBackendOptions {
  engine: FreeEngine;
  /** Maximum results to parse out of one page. */
  maxResults?: number;
  /** Per-request timeout; the row's `timeoutMs` reaches this. */
  timeoutMs?: number;
  /**
   * Fetch a URL as HTML through whatever transport the caller has (normally the
   * Playwright renderer). Injecting it keeps this module browser-free for tests.
   */
  fetchHtml: (url: string, signal?: AbortSignal, init?: FreeFetchInit) => Promise<string>;
  /**
   * Resolve a redirect wrapper (Baidu `/link?url=…`) to its destination.
   * Without it Baidu hits keep the wrapper URL, which only a browser can follow.
   */
  resolveUrl?: (url: string, signal?: AbortSignal) => Promise<string>;
}

/** Per-request hints the transport may honour (the renderer does). */
export interface FreeFetchInit {
  /** CSS selectors to wait for before the DOM is read. */
  waitForSelectors?: string[];
  /** Timeout for that wait alone, so a page without the selector fails fast. */
  waitForSelectorsTimeoutMs?: number;
  /** Navigation completion state the transport should wait for. */
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
  /** Per-request timeout for the transport. */
  timeoutMs?: number;
}

interface ParsedHit {
  title: string;
  url: string;
  snippet: string;
}

const ENGINE_URLS: Record<FreeEngine, (query: string, opts: FreeBackendOptions, limit: number) => string> = {
  bing: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}`,
  'ddg-lite': (q) => `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`,
  wikipedia: (q, _o, limit) =>
    `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&format=json&srlimit=${limit}`,
  mwmbl: (q) => `https://api.mwmbl.org/api/v1/search/?s=${encodeURIComponent(q)}`,
  searchmysite: (q) => `https://searchmysite.net/search/?q=${encodeURIComponent(q)}`,
  baidu: (q) => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}`,
};

/**
 * Engines that render their results after `domcontentloaded`. Without this the
 * DOM is read too early and most hits are missing.
 */
const ENGINE_RENDER: Partial<Record<FreeEngine, FreeFetchInit>> = {
  // Baidu hydrates its result list after `domcontentloaded`, and a challenge
  // page never shows the selector. The wait is capped at 3s so a challenge
  // fails fast instead of sitting out the request timeout.
  baidu: { waitForSelectors: ['#content_left h3'], waitForSelectorsTimeoutMs: 3000 },
};

/** Strip tags and decode the handful of entities search pages actually emit. */
export function textOf(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&hellip;/g, '…')
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    })
    .replace(/&#(\d+);/g, (_match, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

/** Parse JSON, unwrapping the `<pre>` shell Chromium adds to JSON responses. */
function parseJsonBody(body: string): unknown {
  const pre = /<pre[^>]*>([\s\S]*?)<\/pre>/i.exec(body)?.[1];
  const jsonText = pre === undefined
    ? body
    : pre.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  try {
    return JSON.parse(jsonText);
  } catch {
    return undefined;
  }
}

/** Concatenate Mwmbl's `[{value,is_bold}]` text fragments in document order. */
function fragments(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  let out = '';
  for (const part of value) {
    if (typeof part === 'string') out += part;
    else if (typeof part === 'object' && part !== null && typeof (part as Record<string, unknown>)['value'] === 'string') {
      out += (part as Record<string, unknown>)['value'] as string;
    }
  }
  return out;
}

/** Read one HTML attribute value from an attribute string (quoted or bare). */
export function attribute(attrs: string, name: string): string | undefined {
  const match = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`,
    'i',
  ).exec(attrs);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

/** Linear-time anchor scan: no regex backtracking on unclosed `<a ` runs. */
export function scanAnchors(html: string): Array<{ attrs: string; body: string; start: number; end: number }> {
  const anchors: Array<{ attrs: string; body: string; start: number; end: number }> = [];
  let cursor = 0;
  while (cursor < html.length) {
    const start = html.indexOf('<a', cursor);
    if (start === -1) break;
    const next = html.charAt(start + 2);
    if (next !== '' && !/[\s>/]/i.test(next)) {
      cursor = start + 2;
      continue;
    }
    const openEnd = html.indexOf('>', start + 2);
    if (openEnd === -1) break;
    const attrs = html.slice(start + 2, openEnd);
    if (attrs.length > 8192) {
      cursor = openEnd + 1;
      continue;
    }
    const closeStart = html.indexOf('</a', openEnd + 1);
    if (closeStart === -1) break;
    const closeEnd = html.indexOf('>', closeStart + 2);
    if (closeEnd === -1) break;
    anchors.push({ attrs, body: html.slice(openEnd + 1, closeStart), start, end: closeEnd + 1 });
    cursor = closeEnd + 1;
  }
  return anchors;
}

/** Decode a redirecting wrapper (`/l/?uddg=…`, `?u=…`) into its target. */
function unwrapUrl(href: string): string {
  const cleaned = href.replace(/&amp;/g, '&');
  try {
    const parsed = new URL(cleaned, 'https://example.invalid');
    for (const key of ['uddg', 'u', 'url', 'q']) {
      const value = parsed.searchParams.get(key);
      // `searchParams.get` has already percent-decoded the value once. Calling
      // decodeURIComponent again corrupted destinations that legitimately
      // contain `%20` (it turned a space back into a path character).
      if (value !== null && /^https?:\/\//i.test(value)) return value;
    }
    if (/^https?:\/\//i.test(cleaned)) return cleaned;
  } catch {
    /* not a URL */
  }
  return '';
}

// ---------------------------------------------------------------------------
// Parsers (pure)
// ---------------------------------------------------------------------------

/**
 * Bing: each organic result is an `<li class="b_algo">` with an `<h2><a href>`.
 *
 * @param html - result page HTML.
 * @param limit - maximum hits.
 * @returns parsed hits.
 */
export function parseBing(html: string, limit = 10): ParsedHit[] {
  const hits: ParsedHit[] = [];
  const blockRe = /<li class="b_algo"[\s\S]*?<\/li>/gi;
  for (const block of html.match(blockRe) ?? []) {
    const anchor = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!anchor) continue;
    const url = resolveBingRedirect(unwrapUrl(anchor[1] ?? ''));
    if (!url) continue;
    const title = textOf(anchor[2] ?? '');
    if (!title) continue;
    const snippet = textOf(/<p[^>]*>([\s\S]*?)<\/p>/i.exec(block)?.[1] ?? '');
    hits.push({ title, url, snippet });
    if (hits.length >= limit) break;
  }
  return hits;
}

/**
 * DuckDuckGo lite: a table of `<a class="result-link">` rows.
 *
 * @param html - result page HTML.
 * @param limit - maximum hits.
 * @returns parsed hits.
 */
export function parseDdgLite(html: string, limit = 10): ParsedHit[] {
  const hits: ParsedHit[] = [];
  // Attribute order and quoting vary in lite pages; inspect each anchor instead
  // of requiring one exact ordering.
  const snippetRe = /<td[^>]+class="result-snippet"[^>]*>([\s\S]*?)<\/td>/gi;
  const snippets: string[] = [];
  for (const match of html.matchAll(snippetRe)) snippets.push(textOf(match[1] ?? ''));
  let index = 0;
  for (const { attrs, body } of scanAnchors(html)) {
    const className = attribute(attrs, 'class') ?? '';
    if (!className.split(/\s+/).includes('result-link')) continue;
    const href = attribute(attrs, 'href');
    if (href === undefined) continue;
    const url = unwrapUrl(href);
    const title = textOf(body);
    if (!url || !title) continue;
    hits.push({ title, url, snippet: snippets[index] ?? '' });
    index += 1;
    if (hits.length >= limit) break;
  }
  return hits;
}

/**
 * MediaWiki search API: `query.search[]` with `title` and an HTML `snippet`.
 *
 * @param body - JSON response body.
 * @param limit - maximum hits.
 * @returns parsed hits.
 */
export function parseWikipedia(body: string, limit = 10): ParsedHit[] {
  // A browser renders a JSON API response inside a <pre> element, so unwrap that
  // before parsing. A plain fetch gives the bare JSON.
  const data = parseJsonBody(body);
  const query = typeof data === 'object' && data !== null && !Array.isArray(data)
    ? (data as Record<string, unknown>)['query']
    : undefined;
  const search = typeof query === 'object' && query !== null && !Array.isArray(query)
    ? (query as Record<string, unknown>)['search']
    : undefined;
  if (!Array.isArray(search)) return [];
  const hits: ParsedHit[] = [];
  for (const item of search) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const title = typeof record['title'] === 'string' ? record['title'] : '';
    if (!title) continue;
    hits.push({
      title,
      url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
      snippet: textOf(typeof record['snippet'] === 'string' ? record['snippet'] : ''),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

/** Mwmbl's public JSON API: a top-level array of fragment-array hits. */
export function parseMwmbl(body: string, limit = 10): ParsedHit[] {
  const data = parseJsonBody(body);
  if (!Array.isArray(data)) return [];
  const hits: ParsedHit[] = [];
  for (const item of data) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const url = typeof record['url'] === 'string' ? record['url'].trim() : '';
    if (!/^https?:\/\//i.test(url)) continue;
    const rawTitle = fragments(record['title']);
    const title = textOf(rawTitle) || url;
    hits.push({ title, url, snippet: textOf(fragments(record['extract'])) });
    if (hits.length >= limit) break;
  }
  return hits;
}

/** SearchMySite result cards (`div.search-result`); ignores sms-subresult rows. */
export function parseSearchMySite(html: string, limit = 10): ParsedHit[] {
  const hits: ParsedHit[] = [];
  const marker = /<div\b[^>]*\bclass\s*=\s*(?:"[^"]*\bsearch-result\b[^"]*"|'[^']*\bsearch-result\b[^']*')[^>]*>/gi;
  const starts: Array<{ index: number; end: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = marker.exec(html)) !== null) starts.push({ index: match.index, end: marker.lastIndex });
  for (let i = 0; i < starts.length && hits.length < limit; i++) {
    const start = starts[i];
    if (!start) continue;
    const chunk = html.slice(start.end, starts[i + 1]?.index ?? html.length);
    const anchor = /<h2\b[^>]*>[\s\S]*?<a\b([^>]*)>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/i.exec(chunk);
    if (!anchor) continue;
    const url = attribute(anchor[1] ?? '', 'href') ?? '';
    if (!/^https?:\/\//i.test(url)) continue;
    const title = textOf(anchor[2] ?? '');
    if (!title) continue;
    const paragraph = /<p\b[^>]*\bid\s*=\s*["']result-hightlight["'][^>]*>([\s\S]*?)<\/p>/i.exec(chunk)
      ?? /<p\b[^>]*class\s*=\s*["'][^"']*\bsms-p1\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/i.exec(chunk);
    hits.push({ title, url, snippet: textOf(paragraph?.[1] ?? '') });
  }
  return hits;
}

/** Drop the spaces tag stripping leaves inside CJK text and before punctuation. */
function cjkTidy(value: string): string {
  return value
    .replace(/(?<=[\u3400-\u9fff\uf900-\ufaff])\s+(?=[\u3400-\u9fff\uf900-\ufaff])/g, '')
    .replace(/\s+([,.;:!?，。；：！？、）)])/g, '$1')
    .replace(/([（(])\s+/g, '$1');
}

/**
 * Baidu: every result heading is an `<h3>` wrapping one `<a href>`, and the
 * markup around it changes often (classic `h3.t`, AI cards, `cosc-title`).
 * Anchoring on the heading keeps the parser working across those variants.
 *
 * The real destination is the container's `mu` attribute when it is present;
 * otherwise the hit keeps the `baidu.com/link?url=` wrapper for `resolveUrl`.
 * Snippets live either in `<!--s-data:{…"text":"…"}-->` comments (cards) or in
 * plain markup after the heading.
 *
 * @param html - result page HTML.
 * @param limit - maximum hits.
 * @returns parsed hits.
 */
export function parseBaidu(html: string, limit = 10): ParsedHit[] {
  const hits: ParsedHit[] = [];
  const seen = new Set<string>();
  const headings: Array<{ start: number; end: number; inner: string }> = [];
  for (const match of html.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi)) {
    headings.push({ start: match.index, end: match.index + match[0].length, inner: match[1] ?? '' });
  }
  for (let i = 0; i < headings.length && hits.length < limit; i++) {
    const heading = headings[i];
    if (heading === undefined) continue;
    const anchor = /<a\b([^>]*)>/i.exec(heading.inner);
    if (!anchor) continue;
    const href = attribute(anchor[1] ?? '', 'href');
    if (href === undefined || !/^https?:\/\//i.test(href) || seen.has(href)) continue;
    const title = cjkTidy(textOf(heading.inner));
    if (title.length < 4) continue;
    seen.add(href);
    // Only a `mu` opened after the previous heading belongs to this result;
    // looking further back picks up the previous container's destination.
    const before = html.slice(headings[i - 1]?.end ?? 0, heading.start);
    const mus = [...before.matchAll(/\bmu="(https?:\/\/[^"]+)"/g)];
    const mu = mus.length > 0 ? mus[mus.length - 1]?.[1] : undefined;
    const nextStart = headings[i + 1]?.start ?? html.length;
    const after = html.slice(heading.end, Math.min(nextStart, heading.end + 3500));
    let snippet = textOf(
      [...after.matchAll(/"text":"((?:[^"\\]|\\.)*)"/g)]
        .map((match) => (match[1] ?? '').replace(/\\"/g, '"').replace(/\\n/g, ' '))
        .join(' '),
    );
    if (snippet.length < 6) snippet = textOf(after.replace(/<!--[\s\S]*?-->/g, ' '));
    hits.push({ title, url: mu ?? href, snippet: cjkTidy(snippet).slice(0, 220) });
  }
  return hits;
}

const PARSERS: Record<FreeEngine, (body: string, limit: number) => ParsedHit[]> = {
  bing: parseBing,
  'ddg-lite': parseDdgLite,
  wikipedia: parseWikipedia,
  mwmbl: parseMwmbl,
  searchmysite: parseSearchMySite,
  baidu: parseBaidu,
};

/** Whether an empty hit list is a valid zero-result response (not a challenge). */
function isEmptyValidResponse(engine: FreeEngine, body: string): boolean {
  if (engine === 'mwmbl') return Array.isArray(parseJsonBody(body));
  if (engine === 'wikipedia') {
    const data = parseJsonBody(body);
    const query = typeof data === 'object' && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>)['query']
      : undefined;
    return typeof query === 'object' && query !== null && Array.isArray((query as Record<string, unknown>)['search']);
  }
  // HTML engines: only an explicit "no results" marker counts as a legitimate
  // empty page. A challenge/layout-change page still throws and feeds the
  // breaker, while real zero-result pages no longer open the circuit.
  const sample = body.length > 2_000_000 ? body.slice(0, 2_000_000) : body;
  return /\bno[-_\s]+results?\b|did not match any|didn't match any|could not find any|没有找到|未找到|无结果/i.test(sample);
}

/**
 * A search backend that scrapes a key-less engine through an injected browser
 * transport.
 *
 * It implements the same `ISearchBackend` surface as the API-backed adapters, so
 * fusion, dedupe, circuit breaking and caching apply unchanged.
 */
export class FreeBrowserBackend implements ISearchBackend {
  readonly id: string;
  readonly name: string;
  readonly priority: number;
  readonly costPerRequest = 0;
  /** Free engines are keyless and always on; the orchestrator may still skip them. */
  readonly enabled = true;
  /**
   * Honest shape of a scraped results page.
   *
   * The adapters drive a fixed engine URL built from the *constructor* options
   * (`ENGINE_URLS`) and never encode the request's `timeRange`, `language` or
   * domain list, so a backend that claimed support here would silently return
   * unfiltered results (a contract violation, not a feature). `search()` caps the
   * page at 30 hits, which is the real ceiling.
   */
  readonly capabilities: BackendCapabilities = {
    maxResultsPerCall: 30,
    supportsTimeRange: false,
    supportsLanguage: false,
    supportsSafeSearch: false,
    supportsDomainFilter: false,
    requiresApiKey: false,
  };

  constructor(
    private readonly engine: FreeEngine,
    private readonly options: FreeBackendOptions,
    meta?: { id?: string; priority?: number },
  ) {
    this.id = meta?.id ?? `free-${engine}`;
    this.name = `Free ${engine}`;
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

  /** Free engines are always "available": they need no credential. */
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
    const url = ENGINE_URLS[this.engine](req.query, this.options, limit);
    // `ISearchBackend.search` reports failure by throwing: the orchestrator
    // catches it, records the backend in `backendsFailed`, and moves on.
    const timeoutMs = this.options.timeoutMs;
    const rawBody = await this.options.fetchHtml(url, signal, {
      ...ENGINE_RENDER[this.engine],
      ...(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
    });
    // A parser must never let a hostile/oversized page freeze the host event
    // loop. Real search result pages are far below this ceiling.
    const body = rawBody.length > 4_000_000 ? rawBody.slice(0, 4_000_000) : rawBody;
    const hits = PARSERS[this.engine](body, limit);
    if (hits.length === 0 && !isEmptyValidResponse(this.engine, body)) {
      throw new Error(
        `${this.engine}: no results parsed (the page may be a challenge or a layout change)`,
      );
    }
    const resolved = this.engine === 'baidu' && this.options.resolveUrl !== undefined
      ? await Promise.all(hits.map(async (hit) => {
        if (!/^https?:\/\/(?:www\.)?baidu\.com\/link\?/i.test(hit.url)) return hit;
        try {
          const target = await this.options.resolveUrl?.(hit.url, signal);
          return target !== undefined && target !== hit.url && /^https?:\/\//i.test(target)
            ? { ...hit, url: target }
            : hit;
        } catch {
          return hit;
        }
      }))
      : hits;
    const results: SearchResult[] = resolved.map((hit, index) => ({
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
}

/**
 * Resolve a Bing redirect wrapper (`/ck/a?…&u=a1aHR0cHM6…`) to its target.
 *
 * Bing base64url-encodes the destination after a `u=a1` marker. Returning the
 * wrapper is useless to a caller, so decode it; when the payload is not
 * decodable the wrapper is kept rather than dropped.
 *
 * @param href - the href as it appears in the result list.
 * @returns the destination URL, or the input when it is not a Bing wrapper.
 */
export function resolveBingRedirect(href: string): string {
  const cleaned = href.replace(/&amp;/g, '&');
  if (!/\/ck\/a\?/.test(cleaned)) return href;
  // Bing's token is usually base64url, but standard base64 (`+`, `/`) appears
  // too — the old character class silently truncated those payloads.
  const match = /[?&]u=a1([^&#]+)/.exec(cleaned);
  if (!match?.[1]) return cleaned;
  try {
    const token = decodeURIComponent(match[1]);
    const padded = token.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    if (/^https?:\/\//i.test(decoded)) return decoded;
  } catch {
    /* not decodable */
  }
  return cleaned;
}
