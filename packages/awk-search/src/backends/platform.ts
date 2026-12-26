/**
 * Platform search backends: developer-facing sources with a public API.
 *
 * These are not general web indexes; each answers a question a web index cannot:
 *
 *  - `github`        — repositories (code search needs auth, repo search does not)
 *  - `hackernews`    — community discussion, via the Algolia mirror
 *  - `stackexchange` — Q&A on Stack Overflow and its network
 *  - `crossref`      — scholarly works with DOIs (Crossref REST API)
 *  - `arxiv`         — preprints (arXiv Atom API)
 *
 * Every source is key-less and answers plain JSON over HTTP.
 *
 * Parsers are pure so they are testable without network access.
 *
 * @module @awk/search/backends/platform
 */

import type { SearchRequest, SearchResponse, SearchResult, HealthStatus, BackendConfig, BackendCapabilities, PlatformEngine } from '../types.js';
import type { ISearchBackend } from '../types.js';

/** Platforms this module can drive, in documentation order. */
export const PLATFORM_ENGINES = [
  'github',
  'hackernews',
  'stackexchange',
  'huggingface',
  'npm',
  'openalex',
  'devto',
  'crossref',
  'arxiv',
] as const satisfies readonly PlatformEngine[];

/** Re-export the public union from `types.ts` (single source of truth). */
export type { PlatformEngine } from '../types.js';

/** Friendly input aliases accepted by `options.platform`, normalised below. */
const PLATFORM_ALIASES: Readonly<Record<string, PlatformEngine>> = {
  hn: 'hackernews',
  'hacker-news': 'hackernews',
  stackoverflow: 'stackexchange',
  'stack-overflow': 'stackexchange',
  so: 'stackexchange',
  hf: 'huggingface',
  'hugging-face': 'huggingface',
  npmjs: 'npm',
  'open-alex': 'openalex',
  'dev.to': 'devto',
  'dev-to': 'devto',
};

/** Resolve one caller-provided platform name (case-insensitive, alias-aware). */
export function normalizePlatformEngine(value: string): PlatformEngine | undefined {
  const key = value.trim().toLowerCase();
  if ((PLATFORM_ENGINES as readonly string[]).includes(key)) return key as PlatformEngine;
  return PLATFORM_ALIASES[key];
}

/** One normalised hit before it becomes a `SearchResult`. */
interface PlatformHit {
  title: string;
  url: string;
  snippet: string;
  score?: number;
  publishedDate?: string;
  author?: string;
}

export interface PlatformBackendOptions {
  /** Injected for tests; defaults to global fetch. */
  fetchJson?: (url: string, signal?: AbortSignal, headers?: Record<string, string>) => Promise<string>;
  /** Maximum hits to return. */
  maxResults?: number;
  /** GitHub token raises the rate limit from 10 to 30 requests/minute. */
  apiKey?: string;
  /** Stack Exchange site, e.g. `stackoverflow` (default). */
  site?: string;
  /** Result ordering hint the platform supports. */
  sort?: string;
  /** Per-request timeout for the default JSON transport (default 20s). */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 20_000;

// ---------------------------------------------------------------------------
// URL builders
// ---------------------------------------------------------------------------

const PLATFORM_URLS: Record<PlatformEngine, (q: string, o: PlatformBackendOptions, limit: number) => string> = {
  github: (q, _o, limit) =>
    `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&per_page=${limit}&sort=stars&order=desc`,
  hackernews: (q, _o, limit) =>
    `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}&hitsPerPage=${limit}`,
  stackexchange: (q, o, limit) => {
    // `intitle` requires EVERY word in the title, so a multi-word query like
    // "playwright browser fingerprint" returns nothing. Full-text search handles
    // both cases; a single term lands on `search` too.
    const base = /^[A-Za-z0-9.+-]+$/.test(q)
      ? 'https://api.stackexchange.com/2.3/search'
      : 'https://api.stackexchange.com/2.3/search/advanced';
    const termParam = /^[A-Za-z0-9.+-]+$/.test(q) ? 'intitle' : 'q';
    return `${base}?order=desc&sort=${encodeURIComponent(o.sort ?? 'relevance')}` +
      `&${termParam}=${encodeURIComponent(q)}` +
      `&site=${encodeURIComponent(o.site ?? 'stackoverflow')}&pagesize=${limit}` +
      (o.apiKey ? `&key=${encodeURIComponent(o.apiKey)}` : '');
  },
  huggingface: (q, o, limit) =>
    `https://huggingface.co/api/models?search=${encodeURIComponent(q)}&limit=${limit}&sort=${encodeURIComponent(o.sort ?? 'downloads')}`,
  npm: (q, _o, limit) =>
    `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(q)}&size=${limit}`,
  openalex: (q, o, limit) => {
    const params = new URLSearchParams({
      search: q,
      'per-page': String(limit),
      select: 'id,doi,display_name,publication_date,authorships,primary_location,cited_by_count,type,abstract_inverted_index',
    });
    if (o.apiKey) params.set('api_key', o.apiKey);
    if (o.sort) params.set('sort', o.sort);
    return `https://api.openalex.org/works?${params.toString()}`;
  },
  devto: (q, _o, limit) =>
    `https://dev.to/api/articles/search?q=${encodeURIComponent(q)}&per_page=${limit}&page=1`,
  crossref: (q, _o, limit) =>
    `https://api.crossref.org/works?query=${encodeURIComponent(q)}&rows=${limit}&select=${encodeURIComponent('title,URL,DOI,abstract,author,issued')}`,
  arxiv: (q, _o, limit) =>
    `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(`all:${q}`)}&start=0&max_results=${limit}`,
};

// ---------------------------------------------------------------------------
// Parsers (pure)
// ---------------------------------------------------------------------------

/** Strip HTML tags and decode the entities these APIs emit. */
function text(value: string): string {
  return value
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&hellip;/g, '…')
    .replace(/&nbsp;/g, ' ')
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

/** Parse a JSON object payload; `null`, arrays, primitives and junk give undefined. */
function parseJsonRecord(body: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Parse a top-level JSON array payload (Hugging Face / DEV.to searches). */
function parseJsonArray(body: string): unknown[] | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Only absolute http(s) URLs are allowed into result rows. */
function httpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : undefined;
}

/**
 * GitHub repository search: `items[]` with `full_name` / `html_url` / `description`.
 *
 * @param body - JSON response.
 * @param limit - maximum hits.
 * @returns parsed hits.
 */
export function parseGithub(body: string, limit = 10): PlatformHit[] {
  const data = parseJsonRecord(body);
  if (!data) return [];
  const items = data['items'];
  if (!Array.isArray(items)) return [];
  const hits: PlatformHit[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const url = typeof record['html_url'] === 'string' ? record['html_url'] : '';
    const name = typeof record['full_name'] === 'string' ? record['full_name'] : '';
    if (!url || !name) continue;
    const stars = typeof record['stargazers_count'] === 'number' ? record['stargazers_count'] : undefined;
    const description = typeof record['description'] === 'string' ? record['description'] : '';
    const language = typeof record['language'] === 'string' ? record['language'] : '';
    const owner = record['owner'];
    const ownerLogin = typeof owner === 'object' && owner !== null && typeof (owner as Record<string, unknown>)['login'] === 'string'
      ? ((owner as Record<string, unknown>)['login'] as string)
      : undefined;
    const author = ownerLogin ?? (name.includes('/') ? name.slice(0, name.indexOf('/')) : undefined);
    hits.push({
      title: name,
      url,
      snippet: [description, language, stars === undefined ? '' : `★${stars}`].filter(Boolean).join(' · '),
      ...(typeof record['pushed_at'] === 'string' ? { publishedDate: record['pushed_at'] } : {}),
      ...(author ? { author } : {}),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

/**
 * Hacker News (Algolia): `hits[]` with `title` / `url` / `story_text`.
 *
 * A "Ask HN" post has no external URL, so it links to the HN item instead.
 *
 * @param body - JSON response.
 * @param limit - maximum hits.
 * @returns parsed hits.
 */
export function parseHackerNews(body: string, limit = 10): PlatformHit[] {
  const data = parseJsonRecord(body);
  if (!data) return [];
  const items = data['hits'];
  if (!Array.isArray(items)) return [];
  const hits: PlatformHit[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const objectId = typeof record['objectID'] === 'string' ? record['objectID'] : '';
    const title = typeof record['title'] === 'string'
      ? record['title']
      : typeof record['story_title'] === 'string'
        ? record['story_title']
        : '';
    if (!title) continue;
    const external = typeof record['url'] === 'string' ? record['url'] : '';
    const url = external !== '' ? external : `https://news.ycombinator.com/item?id=${objectId}`;
    const points = typeof record['points'] === 'number' ? record['points'] : undefined;
    const comments = typeof record['num_comments'] === 'number' ? record['num_comments'] : undefined;
    const storyText = typeof record['story_text'] === 'string' ? record['story_text'] : '';
    const commentText = typeof record['comment_text'] === 'string' ? record['comment_text'] : '';
    const rawText = storyText !== '' ? storyText : commentText;
    hits.push({
      title,
      url,
      snippet: [rawText === '' ? '' : text(rawText), points === undefined ? '' : `${points} points`, comments === undefined ? '' : `${comments} comments`]
        .filter(Boolean)
        .join(' · '),
      ...(typeof record['created_at'] === 'string' ? { publishedDate: record['created_at'] } : {}),
      ...(typeof record['author'] === 'string' ? { author: record['author'] } : {}),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

/**
 * Stack Exchange: `items[]` with `title` / `link` / `tags`.
 *
 * @param body - JSON response.
 * @param limit - maximum hits.
 * @returns parsed hits.
 */
export function parseStackExchange(body: string, limit = 10): PlatformHit[] {
  const data = parseJsonRecord(body);
  if (!data) return [];
  const items = data['items'];
  if (!Array.isArray(items)) return [];
  const hits: PlatformHit[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const url = typeof record['link'] === 'string' ? record['link'] : '';
    const title = typeof record['title'] === 'string' ? text(record['title']) : '';
    if (!url || !title) continue;
    const tags = Array.isArray(record['tags'])
      ? (record['tags'] as unknown[]).filter((t): t is string => typeof t === 'string')
      : [];
    const score = typeof record['score'] === 'number' ? record['score'] : undefined;
    const answers = typeof record['answer_count'] === 'number' ? record['answer_count'] : undefined;
    const owner = record['owner'];
    const ownerName = typeof owner === 'object' && owner !== null && typeof (owner as Record<string, unknown>)['display_name'] === 'string'
      ? ((owner as Record<string, unknown>)['display_name'] as string)
      : undefined;
    hits.push({
      title,
      url,
      snippet: [tags.join(', '), score === undefined ? '' : `score ${score}`, answers === undefined ? '' : `${answers} answers`]
        .filter(Boolean)
        .join(' · '),
      ...(isUnixSeconds(record['creation_date'])
        ? { publishedDate: new Date(record['creation_date'] * 1000).toISOString() }
        : {}),
      ...(ownerName ? { author: ownerName } : {}),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

/**
 * A plausible Unix timestamp in seconds.
 *
 * Stack Exchange reports epoch seconds, but a hostile or corrupt payload can
 * carry a negative or absurd value. `new Date(-1 * 1000)` is a perfectly valid
 * Date, so it produced "1969-12-31T…" and propagated into the result.
 *
 * @param value - candidate value.
 * @returns true when it is a finite number inside a sane date range.
 */
function isUnixSeconds(value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return false;
  // Bounded to 1970..2100 so a garbage magnitude cannot become a date.
  return value <= 4_102_444_800;
}

/** Reconstruct an OpenAlex abstract from its inverted-index representation. */
function openAlexAbstract(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const slots: Array<string | undefined> = [];
  for (const [word, positions] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(positions)) continue;
    for (const position of positions) {
      if (typeof position !== 'number' || !Number.isInteger(position) || position < 0 || position > 1500) continue;
      slots[position] = word;
    }
  }
  const text = slots.filter((word): word is string => typeof word === 'string').join(' ').replace(/\s+/g, ' ').trim();
  return text === '' ? undefined : text.slice(0, 300);
}

/** Hugging Face Hub models, keyed by model id and sorted by downloads. */
export function parseHuggingFace(body: string, limit = 10): PlatformHit[] {
  const items = parseJsonArray(body);
  if (!items) return [];
  const hits: PlatformHit[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const id = typeof record['id'] === 'string'
      ? record['id']
      : typeof record['modelId'] === 'string'
        ? record['modelId']
        : '';
    if (!id) continue;
    const tags = Array.isArray(record['tags'])
      ? record['tags'].filter((tag): tag is string => typeof tag === 'string')
      : [];
    const snippet = [
      typeof record['pipeline_tag'] === 'string' ? record['pipeline_tag'] : '',
      typeof record['library_name'] === 'string' ? record['library_name'] : '',
      typeof record['downloads'] === 'number' ? `${record['downloads']} downloads` : '',
      typeof record['likes'] === 'number' ? `${record['likes']} likes` : '',
      ...tags.slice(0, 3),
    ].filter(Boolean).join(' · ');
    const slash = id.indexOf('/');
    hits.push({
      title: id,
      url: `https://huggingface.co/${id.split('/').map(encodeURIComponent).join('/')}`,
      snippet,
      ...(typeof record['createdAt'] === 'string' ? { publishedDate: record['createdAt'] } : {}),
      ...(slash > 0 ? { author: id.slice(0, slash) } : {}),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

/** npm registry package search: `objects[].package`. */
export function parseNpm(body: string, limit = 10): PlatformHit[] {
  const data = parseJsonRecord(body);
  if (!data) return [];
  const objects = data['objects'];
  if (!Array.isArray(objects)) return [];
  const hits: PlatformHit[] = [];
  for (const object of objects) {
    if (typeof object !== 'object' || object === null || Array.isArray(object)) continue;
    const record = object as Record<string, unknown>;
    const pkg = record['package'];
    if (typeof pkg !== 'object' || pkg === null || Array.isArray(pkg)) continue;
    const fields = pkg as Record<string, unknown>;
    const name = typeof fields['name'] === 'string' ? fields['name'] : '';
    if (!name) continue;
    const links = fields['links'];
    const npmLink = typeof links === 'object' && links !== null && !Array.isArray(links)
      ? httpUrl((links as Record<string, unknown>)['npm'])
      : undefined;
    const url = npmLink ?? `https://www.npmjs.com/package/${name.split('/').map(encodeURIComponent).join('/')}`;
    const downloads = record['downloads'];
    const monthly = typeof downloads === 'object' && downloads !== null && !Array.isArray(downloads)
      && typeof (downloads as Record<string, unknown>)['monthly'] === 'number'
      ? ((downloads as Record<string, unknown>)['monthly'] as number)
      : undefined;
    const publisher = fields['publisher'];
    let author = typeof publisher === 'object' && publisher !== null && !Array.isArray(publisher)
      && typeof (publisher as Record<string, unknown>)['username'] === 'string'
      ? ((publisher as Record<string, unknown>)['username'] as string)
      : undefined;
    if (author === undefined && Array.isArray(fields['maintainers'])) {
      const first = fields['maintainers'][0];
      if (typeof first === 'object' && first !== null && typeof (first as Record<string, unknown>)['username'] === 'string') {
        author = (first as Record<string, unknown>)['username'] as string;
      }
    }
    hits.push({
      title: name,
      url,
      snippet: [
        typeof fields['description'] === 'string' ? fields['description'] : '',
        typeof fields['version'] === 'string' ? `v${fields['version']}` : '',
        monthly === undefined ? '' : `${monthly} downloads/mo`,
      ].filter(Boolean).join(' · '),
      ...(typeof fields['date'] === 'string' ? { publishedDate: fields['date'] } : {}),
      ...(author ? { author } : {}),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

/** OpenAlex works: abstract, citation count and authors are optional. */
export function parseOpenAlex(body: string, limit = 10): PlatformHit[] {
  const data = parseJsonRecord(body);
  if (!data) return [];
  const results = data['results'];
  if (!Array.isArray(results)) return [];
  const hits: PlatformHit[] = [];
  for (const item of results) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const title = typeof record['display_name'] === 'string'
      ? record['display_name']
      : typeof record['title'] === 'string'
        ? record['title']
        : '';
    if (!title) continue;
    const primary = record['primary_location'];
    let url: string | undefined;
    if (typeof primary === 'object' && primary !== null && !Array.isArray(primary)) {
      const location = primary as Record<string, unknown>;
      url = httpUrl(location['landing_page_url']) ?? httpUrl(location['pdf_url']);
    }
    url ??= httpUrl(record['doi']) ?? httpUrl(record['id']);
    if (!url) continue;
    const names: string[] = [];
    if (Array.isArray(record['authorships'])) {
      for (const authorship of record['authorships']) {
        if (typeof authorship !== 'object' || authorship === null) continue;
        const author = (authorship as Record<string, unknown>)['author'];
        if (typeof author === 'object' && author !== null && typeof (author as Record<string, unknown>)['display_name'] === 'string') {
          names.push((author as Record<string, unknown>)['display_name'] as string);
        }
        if (names.length >= 5) break;
      }
    }
    hits.push({
      title,
      url,
      snippet: [
        openAlexAbstract(record['abstract_inverted_index']) ?? '',
        typeof record['cited_by_count'] === 'number' ? `${record['cited_by_count']} citations` : '',
        typeof record['type'] === 'string' ? record['type'] : '',
      ].filter(Boolean).join(' · '),
      ...(typeof record['publication_date'] === 'string' ? { publishedDate: record['publication_date'] } : {}),
      ...(names.length > 0 ? { author: names.join(', ') + (Array.isArray(record['authorships']) && record['authorships'].length > names.length ? ' et al.' : '') } : {}),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

/** DEV.to article search: a top-level JSON array. */
export function parseDevto(body: string, limit = 10): PlatformHit[] {
  const items = parseJsonArray(body);
  if (!items) return [];
  const hits: PlatformHit[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const title = typeof record['title'] === 'string' ? record['title'].trim() : '';
    const path = typeof record['path'] === 'string' && record['path'].startsWith('/') ? record['path'] : '';
    const url = httpUrl(record['url']) ?? (path !== '' ? httpUrl(`https://dev.to${path}`) : undefined);
    if (!title || !url) continue;
    const tags = Array.isArray(record['tag_list'])
      ? record['tag_list'].filter((tag): tag is string => typeof tag === 'string')
      : typeof record['tags'] === 'string'
        ? record['tags'].split(',').map((tag) => tag.trim()).filter(Boolean)
        : [];
    const description = typeof record['description'] === 'string' ? text(record['description']) : '';
    const user = record['user'];
    const userFields = typeof user === 'object' && user !== null && !Array.isArray(user)
      ? (user as Record<string, unknown>)
      : undefined;
    const author = userFields && typeof userFields['name'] === 'string'
      ? userFields['name']
      : userFields && typeof userFields['username'] === 'string'
        ? userFields['username']
        : undefined;
    const published = record['published_at'] ?? record['published_timestamp'] ?? record['created_at'];
    hits.push({
      title,
      url,
      snippet: [
        description.slice(0, 240),
        tags.slice(0, 3).join(', '),
        typeof record['reading_time_minutes'] === 'number' ? `${record['reading_time_minutes']} min read` : '',
      ].filter(Boolean).join(' · '),
      ...(typeof published === 'string' ? { publishedDate: published } : {}),
      ...(author ? { author } : {}),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

/**
 * Crossref works: `message.items[]` with `title[]`, `URL` / `DOI`, `abstract`, `author[]`.
 *
 * Items without a title (figures, components) are skipped; the DOI is the
 * fallback landing page.
 *
 * @param body - JSON response.
 * @param limit - maximum hits.
 * @returns parsed hits.
 */
export function parseCrossref(body: string, limit = 10): PlatformHit[] {
  const data = parseJsonRecord(body);
  const message = data?.['message'];
  if (typeof message !== 'object' || message === null) return [];
  const items = (message as Record<string, unknown>)['items'];
  if (!Array.isArray(items)) return [];
  const hits: PlatformHit[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const rawTitle = record['title'];
    const title = (Array.isArray(rawTitle) ? String(rawTitle[0] ?? '') : String(rawTitle ?? ''))
      .replace(/\s+/g, ' ')
      .trim();
    const url = httpUrl(record['URL'])
      ?? (typeof record['DOI'] === 'string' && record['DOI'] !== '' ? `https://doi.org/${record['DOI']}` : undefined);
    if (!title || url === undefined) continue;
    const authors = Array.isArray(record['author'])
      ? record['author']
        .map((entry) => {
          const person = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
          return [person['given'], person['family']]
            .filter((part): part is string => typeof part === 'string' && part !== '')
            .join(' ');
        })
        .filter((name) => name !== '')
        .slice(0, 3)
        .join(', ')
      : '';
    const issued = record['issued'];
    const dateParts = typeof issued === 'object' && issued !== null
      ? (issued as Record<string, unknown>)['date-parts']
      : undefined;
    const firstPart = Array.isArray(dateParts) && Array.isArray(dateParts[0]) ? dateParts[0] : undefined;
    const year = firstPart !== undefined && typeof firstPart[0] === 'number' ? firstPart[0] : undefined;
    const abstract = typeof record['abstract'] === 'string'
      ? text(record['abstract'].replace(/<[^>]+>/g, ' ')).replace(/\s+([.,;:!?])/g, '$1')
      : '';
    hits.push({
      title,
      url,
      snippet: (abstract !== '' ? abstract : [authors, year].filter(Boolean).join(' · ')).slice(0, 220),
      ...(authors !== '' ? { author: authors } : {}),
      ...(year !== undefined ? { publishedDate: String(year) } : {}),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

/**
 * arXiv Atom feed: `<entry>` with `id`, `title`, `summary`, `published`, `author`.
 *
 * @param body - Atom response.
 * @param limit - maximum hits.
 * @returns parsed hits.
 */
export function parseArxiv(body: string, limit = 10): PlatformHit[] {
  const hits: PlatformHit[] = [];
  for (const match of body.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const entry = match[1] ?? '';
    const tag = (name: string): string => new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(entry)?.[1] ?? '';
    const title = text(tag('title')).replace(/\s+/g, ' ').trim();
    // The feed still advertises `http://arxiv.org/abs/…`; the https form is canonical.
    const url = tag('id').trim().replace(/^http:\/\//i, 'https://');
    if (!title || !/^https?:\/\//i.test(url)) continue;
    const summary = text(tag('summary')).replace(/\s+/g, ' ').trim();
    const published = tag('published').trim();
    const author = text(/<author\b[^>]*>\s*<name>([\s\S]*?)<\/name>/i.exec(entry)?.[1] ?? '').trim();
    hits.push({
      title,
      url,
      snippet: summary.slice(0, 220),
      ...(author !== '' ? { author } : {}),
      ...(published !== '' ? { publishedDate: published } : {}),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

const PARSERS: Record<PlatformEngine, (body: string, limit: number) => PlatformHit[]> = {
  github: parseGithub,
  hackernews: parseHackerNews,
  stackexchange: parseStackExchange,
  huggingface: parseHuggingFace,
  npm: parseNpm,
  openalex: parseOpenAlex,
  devto: parseDevto,
  crossref: parseCrossref,
  arxiv: parseArxiv,
};

/** Whether a payload has the shape the engine promises (even with zero hits). */
function recognizablePayload(engine: PlatformEngine, body: string): boolean {
  const record = parseJsonRecord(body);
  switch (engine) {
    case 'github':
    case 'stackexchange':
      return record !== undefined && Array.isArray(record['items']);
    case 'hackernews':
      return record !== undefined && Array.isArray(record['hits']);
    case 'huggingface':
    case 'devto':
      return parseJsonArray(body) !== undefined;
    case 'npm':
      return record !== undefined && Array.isArray(record['objects']);
    case 'openalex':
      return record !== undefined && Array.isArray(record['results']);
    case 'crossref': {
      const message = record?.['message'];
      return typeof message === 'object' && message !== null
        && Array.isArray((message as Record<string, unknown>)['items']);
    }
    case 'arxiv':
      return /<feed\b/i.test(body) && (/<entry\b/i.test(body) || /<opensearch:totalResults\b/i.test(body));
  }
}

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

/**
 * A search backend over one platform's public API.
 *
 * Implements `ISearchBackend`, so fusion, dedupe, circuit breaking and caching
 * apply exactly as for a web index.
 */
export class PlatformSearchBackend implements ISearchBackend {
  readonly id: string;
  readonly name: string;
  readonly priority: number;
  readonly costPerRequest = 0;
  readonly enabled = true;
  /** Which platform this instance answers for; used by `options.platform`. */
  readonly platform: PlatformEngine;
  /**
   * Honest shape of the platform JSON APIs. They accept a page-size parameter
   * (now driven by the request) but no language, safe-search or domain filter.
   * A token only raises a rate limit here, so no credential is required.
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
    private readonly engine: PlatformEngine,
    private readonly options: PlatformBackendOptions,
    meta?: { id?: string; priority?: number },
  ) {
    this.id = meta?.id ?? `platform-${engine}`;
    this.name = `Platform ${engine}`;
    this.priority = meta?.priority ?? 30;
    this.platform = engine;
  }

  /** Public APIs are always reachable; a health probe would just burn quota. */
  async healthCheck(): Promise<HealthStatus> {
    return { backendId: this.id, healthy: true, checkedAt: Date.now() };
  }

  getConfig(): BackendConfig {
    return {
      id: this.id,
      name: this.name,
      priority: this.priority,
      costPerRequest: this.costPerRequest,
      enabled: this.enabled,
      config: { engine: this.engine, ...(this.options.site ? { site: this.options.site } : {}) },
    };
  }

  /**
   * Run one query against the platform.
   *
   * @param req - query and options.
   * @param signal - cancellation.
   * @returns a normalised response.
   * @throws when the platform is unreachable or returns an unrecognisable
   *   payload. A well-formed empty hit list is a successful zero-result search.
   */
  async search(req: SearchRequest, signal?: AbortSignal): Promise<SearchResponse> {
    const startedAt = Date.now();
    const requested = req.options?.maxResults ?? this.options.maxResults ?? 10;
    const limit = Math.max(1, Math.min(Number.isFinite(requested) ? Math.trunc(requested) : 10, 30));
    const url = PLATFORM_URLS[this.engine](req.query, this.options, limit);

    const body = await this.load(url, signal);
    const hits = PARSERS[this.engine](body, limit);
    if (hits.length === 0 && !recognizablePayload(this.engine, body)) {
      throw new Error(`${this.engine}: unexpected response (quota, auth, or payload change)`);
    }

    const results: SearchResult[] = hits.map((hit, index) => ({
      id: `${this.id}-${index + 1}`,
      title: hit.title,
      url: hit.url,
      snippet: hit.snippet,
      score: 1 / (index + 1),
      source: this.id,
      sources: [this.id],
      ...(hit.publishedDate !== undefined ? { publishedDate: hit.publishedDate } : {}),
      ...(hit.author !== undefined ? { author: hit.author } : {}),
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

  /** Fetch the payload over the JSON transport. */
  private async load(url: string, signal?: AbortSignal): Promise<string> {
    const json = this.options.fetchJson ?? defaultFetchJson;
    const headers = this.requestHeaders();
    return this.options.fetchJson !== undefined
      ? await json(url, signal, headers)
      : await defaultFetchJson(url, signal, headers, this.options.timeoutMs);
  }

  /** Headers for both the built-in fetch and an injected proxy transport. */
  private requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      accept: this.engine === 'devto'
        ? 'application/vnd.forem.api-v1+json'
        : this.engine === 'arxiv' ? 'application/atom+xml' : 'application/json',
      'user-agent': 'AWK/0.1 (+https://github.com/agents-webkit)',
    };
    if (!this.options.apiKey) return headers;
    if (this.engine === 'github') {
      headers['authorization'] = `Bearer ${this.options.apiKey}`;
      headers['x-github-api-version'] = '2022-11-28';
    } else if (this.engine === 'huggingface') {
      headers['authorization'] = `Bearer ${this.options.apiKey}`;
    } else if (this.engine === 'devto') {
      headers['api-key'] = this.options.apiKey;
    }
    return headers;
  }
}

/** Plain fetch with a JSON-ish accept header and a hard timeout. */
async function defaultFetchJson(
  url: string,
  signal?: AbortSignal,
  extraHeaders?: Record<string, string>,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<string> {
  const controller = new AbortController();
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), limit);
  const onAbort = (): void => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await fetch(url, {
      headers: {
        accept: 'application/json',
        'user-agent': 'AWK/0.1 (+https://github.com/agents-webkit)',
        ...(extraHeaders ?? {}),
      },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${this_origin(url)}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Host of a URL, for error messages. */
function this_origin(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
