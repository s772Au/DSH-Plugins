/**
 * Backend exports and factory
 */

export { BaseSearchBackend } from './base.js';
export type { BackendHttpClientConfig } from './base.js';
export { TavilyBackend, createTavilyBackend } from './tavily.js';
export { SearXNGBackend, createSearXNGBackend } from './searxng.js';
export { SerperBackend, createSerperBackend } from './serper.js';
export {
  FreeBrowserBackend,
  parseBing,
  parseDdgLite,
  parseWikipedia,
  parseMwmbl,
  parseSearchMySite,
  parseBaidu,
  resolveBingRedirect,
} from './free.js';
export type { FreeEngine, FreeBackendOptions } from './free.js';
export type { FreeFetchInit } from './free.js';
export {
  HttpSearchBackend,
  parseStartpage,
  parseRss,
} from './http.js';
export type { HttpEngine, HttpBackendOptions, HttpRequestInit } from './http.js';
export {
  PlatformSearchBackend,
  PLATFORM_ENGINES,
  normalizePlatformEngine,
  parseGithub,
  parseHackerNews,
  parseStackExchange,
  parseHuggingFace,
  parseNpm,
  parseOpenAlex,
  parseDevto,
  parseCrossref,
  parseArxiv,
} from './platform.js';
export type { PlatformEngine, PlatformBackendOptions } from './platform.js';

import { ISearchBackend, BackendConfig, BackendFactory } from '../types.js';
import { createTavilyBackend } from './tavily.js';
import { createSearXNGBackend } from './searxng.js';
import { createSerperBackend } from './serper.js';
import { FreeBrowserBackend, type FreeEngine, type FreeBackendOptions } from './free.js';
import { HttpSearchBackend, type HttpEngine, type HttpBackendOptions } from './http.js';
import {
  PlatformSearchBackend,
  type PlatformEngine,
  type PlatformBackendOptions,
} from './platform.js';

/**
 * Browser transport for the key-less engines.
 *
 * It is installed by the host that owns a renderer (`@awk/extract` supplies one),
 * so `@awk/search` itself stays free of Playwright. Until it is set, the free
 * factories throw a clear error instead of failing obscurely.
 */
let freeTransport: FreeBackendOptions['fetchHtml'] | undefined;

/** Resolver for the redirect wrappers the free engines emit (Baidu `/link?url=`). */
let freeUrlResolver: FreeBackendOptions['resolveUrl'] | undefined;

/**
 * Install (or clear) the resolver that turns a redirect wrapper into its
 * destination. Without it Baidu hits keep a URL only a browser can follow.
 *
 * @param resolver - resolves a wrapper URL, or `undefined` to clear it.
 */
export function setFreeSearchUrlResolver(
  resolver: FreeBackendOptions['resolveUrl'] | undefined,
): void {
  freeUrlResolver = resolver;
}

/**
 * Install (or clear) the browser transport used by every free engine.
 *
 * @param transport - resolves a URL to page HTML, or `undefined` to clear it.
 */
export function setFreeSearchTransport(
  transport: FreeBackendOptions['fetchHtml'] | undefined,
): void {
  freeTransport = transport;
}

/**
 * The plain-HTTP transport used by the JSON platform engines.
 *
 * Mirrors {@link setFreeSearchTransport}: `@awk/search` stays free of a proxy
 * dependency, and the embedder installs whatever transport matches its network
 * setup (a direct fetch, or a proxied one when AWK is told to leave through an
 * exit).
 */
let jsonTransport:
  | ((url: string, signal?: AbortSignal, headers?: Record<string, string>) => Promise<string>)
  | undefined;

/**
 * Install (or clear) the JSON transport used by the platform engines.
 *
 * @param transport - resolves a URL to its response text, or `undefined` to clear it.
 */
export function setSearchJsonTransport(
  transport:
    | ((url: string, signal?: AbortSignal, headers?: Record<string, string>) => Promise<string>)
    | undefined,
): void {
  jsonTransport = transport;
}

/**
 * The plain-HTTP transport used by the key-less HTTP engines (Startpage, news RSS).
 *
 * They are not browser engines: Startpage answers a form POST but challenges a
 * real browser, and RSS is static XML. The embedder installs a proxy-aware
 * fetch when AWK is told to leave through an exit.
 */
let httpTransport: HttpBackendOptions['fetchText'] | undefined;

/**
 * Install (or clear) the text transport used by the HTTP engines.
 *
 * @param transport - resolves a URL (with method, headers and body) to text.
 */
export function setSearchHttpTransport(
  transport: HttpBackendOptions['fetchText'] | undefined,
): void {
  httpTransport = transport;
}

/** Build a platform-engine factory bound to the installed transport. */
function platformFactory(engine: PlatformEngine): BackendFactory {
  return (config: BackendConfig): ISearchBackend =>
    new PlatformSearchBackend(
      engine,
      {
        ...(jsonTransport !== undefined ? { fetchJson: jsonTransport } : {}),
        ...(typeof config.config['apiKey'] === 'string' && config.config['apiKey'] !== ''
          ? { apiKey: config.config['apiKey'] as string }
          : {}),
        ...(typeof config.config['site'] === 'string' && config.config['site'] !== ''
          ? { site: config.config['site'] as string }
          : {}),
        ...(typeof config.config['maxResults'] === 'number'
          ? { maxResults: config.config['maxResults'] as number }
          : {}),
        ...(typeof config.config['sort'] === 'string' && config.config['sort'] !== ''
          ? { sort: config.config['sort'] as string }
          : {}),
        ...(typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs)
          ? { timeoutMs: config.timeoutMs }
          : {}),
      },
      { id: config.id, priority: config.priority },
    );
}

/** Build a free-engine factory bound to the installed transport. */
function freeFactory(engine: FreeEngine): BackendFactory {
  return (config: BackendConfig): ISearchBackend => {
    if (freeTransport === undefined) {
      throw new Error(
        `free backend "${engine}" needs a browser transport; call setFreeSearchTransport() first`,
      );
    }
    return new FreeBrowserBackend(
      engine,
      {
        engine,
        fetchHtml: freeTransport,
        ...(freeUrlResolver !== undefined ? { resolveUrl: freeUrlResolver } : {}),
        ...(typeof config.config['maxResults'] === 'number'
          ? { maxResults: config.config['maxResults'] as number }
          : {}),
        ...(typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs)
          ? { timeoutMs: config.timeoutMs }
          : {}),
      },
      { id: config.id, priority: config.priority },
    );
  };
}

/** Build an HTTP-engine factory bound to the installed transport. */
function httpFactory(engine: HttpEngine): BackendFactory {
  return (config: BackendConfig): ISearchBackend =>
    new HttpSearchBackend(
      engine,
      {
        ...(httpTransport !== undefined ? { fetchText: httpTransport } : {}),
        ...(typeof config.config['maxResults'] === 'number'
          ? { maxResults: config.config['maxResults'] as number }
          : {}),
        ...(typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs)
          ? { timeoutMs: config.timeoutMs }
          : {}),
      },
      { id: config.id, priority: config.priority },
    );
}

/**
 * Registry of backend factories
 */
const backendFactories: Record<string, BackendFactory> = {
  tavily: createTavilyBackend,
  searxng: createSearXNGBackend,
  serper: createSerperBackend,
  // Key-less engines driven through a browser.
  'free-bing': freeFactory('bing'),
  'free-ddg': freeFactory('ddg-lite'),
  'free-wikipedia': freeFactory('wikipedia'),
  'free-mwmbl': freeFactory('mwmbl'),
  'free-searchmysite': freeFactory('searchmysite'),
  'free-baidu': freeFactory('baidu'),
  // Key-less engines answered over plain HTTP.
  'free-startpage': httpFactory('startpage'),
  'free-bing-news': httpFactory('bing-news'),
  'free-google-news': httpFactory('google-news'),
  // Platform APIs: developer-facing sources, no key required.
  'platform-github': platformFactory('github'),
  'platform-hackernews': platformFactory('hackernews'),
  'platform-stackexchange': platformFactory('stackexchange'),
  'platform-huggingface': platformFactory('huggingface'),
  'platform-npm': platformFactory('npm'),
  'platform-openalex': platformFactory('openalex'),
  'platform-devto': platformFactory('devto'),
  'platform-crossref': platformFactory('crossref'),
  'platform-arxiv': platformFactory('arxiv'),
};

/**
 * Create backend instance from configuration
 */
export function createBackend(config: BackendConfig): ISearchBackend {
  // The adapter is chosen by `type`, not by the row `id`: `id` is documented as
  // "identifier shown in logs" and may legitimately differ (`id: my-tavily,
  // type: tavily`). Looking the factory up by `id` silently dropped such a row —
  // no request was ever made and the search reported ALL_BACKENDS_FAILED.
  const kind =
    typeof (config.config as { type?: unknown } | undefined)?.type === 'string'
      ? ((config.config as { type: string }).type)
      : config.id;
  const factory = backendFactories[kind];
  if (!factory) {
    throw new Error(`Unknown backend type: ${kind}. Available: ${Object.keys(backendFactories).join(', ')}`);
  }
  return factory(config);
}

/**
 * Register a custom backend factory
 */
export function registerBackendFactory(id: string, factory: BackendFactory): void {
  backendFactories[id] = factory;
}

/**
 * Get available backend types
 */
export function getAvailableBackendTypes(): string[] {
  return Object.keys(backendFactories);
}
