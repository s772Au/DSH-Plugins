/**
 * @awk/facade — public types.
 *
 * CONTRACT.md §8 defines the facade surface; the option/result shapes it forwards
 * are owned by sibling packages (§3 search, §5 extract, §7 script, §4 security,
 * §6 anticrawl). The facade must typecheck *before* those packages exist or build
 * successfully, so it declares **structural mirrors** of the contract shapes here
 * instead of importing their `.d.ts` files. The mirrors are assignable to the real
 * declarations by structure, so callers passing real `SearchOptions` /
 * `ExtractConfig` values still typecheck.
 *
 * Rule of thumb: if a field is only forwarded verbatim to a sibling package it is
 * typed loosely (`Record<string, unknown>`); if the facade reads it (defaults,
 * tool schemas, result shaping) it is typed precisely.
 */

import type { AwkError, AwkErrorCode, AwkResult } from '@awk/core';

export type { AwkError, AwkErrorCode, AwkResult };

/** JSON Schema object, as used by LLM function-calling APIs (CONTRACT.md §7 `JSONSchema`). */
export type JSONSchema = Record<string, unknown>;

/* ------------------------------------------------------------------ *
 * Tool definitions (CONTRACT.md §8 `toolDefinitions`)
 * ------------------------------------------------------------------ */

export type ToolName = 'web_search' | 'web_fetch' | 'web_script';

export interface ToolDefinition {
  name: ToolName;
  description: string;
  parameters: JSONSchema;
}

/* ------------------------------------------------------------------ *
 * CONTRACT.md §3 — search (mirrored subset)
 * ------------------------------------------------------------------ */

export interface SearchTimeRange {
  from?: string;
  to?: string;
}

export type FusionStrategyName = 'rrf' | 'weighted' | 'best';

export interface SearchOptions {
  maxResults?: number;
  backends?: string[];
  /** Search one specific platform (name or list) instead of the general roster. */
  platform?: string | string[];
  fusion?: FusionStrategyName;
  timeRange?: SearchTimeRange;
  language?: string;
  safeSearch?: boolean;
  includeDomains?: string[];
  excludeDomains?: string[];
  timeoutMs?: number;
  cache?: boolean;
  signal?: AbortSignal;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  score: number;
  rank: number;
  backend: string;
  sources: string[];
  publishedAt?: string;
  author?: string;
  language?: string;
  raw?: Record<string, unknown>;
}

export interface SearchResponse {
  query: string;
  results: SearchResult[];
  backendsUsed: string[];
  backendsFailed: Record<string, AwkError>;
  fromCache: boolean;
  latencyMs: number;
  totalBeforeDedupe: number;
  totalAfterDedupe: number;
}

export interface BackendConfig {
  id: string;
  type:
    | 'tavily'
    | 'searxng'
    | 'serper'
    | 'free-bing'
    | 'free-ddg'
    | 'free-wikipedia'
    | 'free-mwmbl'
    | 'free-searchmysite'
    | 'free-baidu'
    | 'free-startpage'
    | 'free-bing-news'
    | 'free-google-news'
    | 'platform-github'
    | 'platform-hackernews'
    | 'platform-stackexchange'
    | 'platform-huggingface'
    | 'platform-npm'
    | 'platform-openalex'
    | 'platform-devto'
    | 'platform-crossref'
    | 'platform-arxiv';
  enabled: boolean;
  priority: number;
  weight: number;
  timeoutMs: number;
  maxRetries: number;
  apiKey?: string;
  baseUrl?: string;
  options?: Record<string, unknown>;
}

/**
 * Mirror of `SearchServiceConfig` (CONTRACT.md §3). Sub-configs the facade never
 * inspects stay open so a caller can pass the real config object unchanged.
 */
export interface SearchServiceConfig {
  backends: BackendConfig[];
  fusion: { strategy: FusionStrategyName; rrfK: number };
  dedupe: { strategy: string; hammingThreshold: number };
  circuitBreaker: Record<string, unknown>;
  cache: Record<string, unknown>;
  defaults: SearchOptions;
  logLevel: string;
}

/**
 * The service `WebSearch.create()` returns: every method wrapped in `AwkResult`.
 *
 * Distinct from `SearchServiceLike` because that one mirrors `@awk/search`'s own
 * surface, where `search` resolves to a bare payload and throws on total failure.
 * This is the shape the facade hands to *callers*, so it normalises both into the
 * contract's envelope.
 */
export interface DeferredSearchService {
  init(): Promise<AwkResult<void>>;
  search(req: { query: string; options?: SearchOptions }): Promise<AwkResult<SearchResponse>>;
  getBackendStatus(): Promise<AwkResult<Record<string, unknown>>>;
  close(): Promise<void>;
}

/** The slice of `SearchService` the facade relies on (CONTRACT.md §3). */
export interface SearchServiceLike {
  init(): Promise<AwkResult<void>>;
  /**
   * Resolves to a **bare** `SearchResponse`.
   *
   * Not an `AwkResult`: `@awk/search`'s `SearchService.search` returns the payload
   * directly and signals total failure by throwing. This interface previously
   * claimed `AwkResult`, which let the facade forward the value unchanged while
   * every reader of `result.ok` saw `undefined` — a search that had succeeded
   * reported as a failure. The facade now wraps this in `ok()`/`err()` itself, so
   * the declaration has to match what actually arrives.
   */
  /**
   * Resolves to `AwkResult` and never throws (CONTRACT.md §1.3). The
   * implementation returns the envelope directly, so the facade forwards it
   * unchanged — wrapping it again hid every failure inside `value` and made a
   * dead backend look like an empty result set.
   */
  search(req: { query: string; options?: SearchOptions }): Promise<AwkResult<SearchResponse>>;
  getBackendStatus(): Promise<AwkResult<Record<string, unknown>>>;
  close(): Promise<void>;
}

/* ------------------------------------------------------------------ *
 * CONTRACT.md §4 — security (mirrored, forwarded verbatim)
 * ------------------------------------------------------------------ */

export interface SecurityGateConfig {
  ssrf?: Record<string, unknown>;
  size?: Record<string, unknown>;
  injection?: Record<string, unknown>;
  audit?: Record<string, unknown>;
}

/* ------------------------------------------------------------------ *
 * CONTRACT.md §5 — extract (mirrored subset)
 * ------------------------------------------------------------------ */

export type RenderStrategy = 'auto' | 'static' | 'spa' | 'none';
export type OutputFormat = 'markdown' | 'text' | 'json' | 'html';
export type WaitUntil = 'load' | 'domcontentloaded' | 'networkidle' | 'commit';

export interface ExtractConfig {
  /** Browser launch overrides used by the extraction pipeline's Playwright fetcher. */
  launchOptions?: Record<string, unknown>;
  /**
   * Proxy every request of this extract through.
   *
   * `@awk/extract` dials `http://`, `socks5://`, and `socks5h://` endpoints
   * itself. The playwright fetcher binds it at browser launch, so a per-request
   * change only affects the static (HTTP) path.
   */
  proxy?: { server: string; username?: string; password?: string };
  render?: RenderStrategy;
  waitUntil?: ExtractConfigWaitUntil;
  waitForSelectors?: string[];
  scrollToBottom?: boolean;
  extractor?: 'readability' | 'linkedom' | 'auto';
  formats?: OutputFormat[];
  maxHtmlBytes?: number;
  timeoutMs?: number;
  generateSummary?: boolean;
  extractMetadata?: boolean;
  includeLinks?: boolean;
  includeImages?: boolean;
  security?: SecurityGateConfig;
  signal?: AbortSignal;
}

/** CONTRACT.md §5 spells this `'load'|'domcontentloaded'|'networkidle'` (no `commit`). */
export type ExtractConfigWaitUntil = 'load' | 'domcontentloaded' | 'networkidle';

export interface ExtractMetadata {
  title?: string;
  byline?: string;
  excerpt?: string;
  siteName?: string;
  language?: string;
  publishedAt?: string;
  author?: string;
  keywords?: string[];
  canonicalUrl?: string;
  wordCount: number;
  extractionScore: number;
  extractorUsed: string;
  og?: Record<string, string>;
  jsonLd?: unknown[];
}

export interface ContentBlock {
  type: 'heading' | 'paragraph' | 'code' | 'table' | 'list' | 'quote' | 'image' | 'hr';
  level?: number;
  content: string;
  language?: string;
  listType?: 'ordered' | 'unordered' | 'task';
  tableData?: { headers: string[]; rows: string[][] };
  imageData?: { src: string; alt?: string };
}

export interface ExtractResult {
  url: string;
  title: string;
  content: string;
  markdown?: string;
  text?: string;
  html?: string;
  metadata: ExtractMetadata;
  structure?: ContentBlock[];
  timing: { fetchMs: number; renderMs: number; extractMs: number; totalMs: number };
  diagnostics: {
    htmlBytes: number;
    truncated: boolean;
    renderStrategyUsed: RenderStrategy;
    warnings: string[];
    injection?: unknown;
  };
}

/** The slice of `IExtractionPipeline` the facade relies on (CONTRACT.md §5). */
export interface ExtractionPipelineLike {
  run(url: string, config?: Partial<ExtractConfig>): Promise<AwkResult<ExtractResult>>;
  runFromHtml(html: string, url: string, config?: Partial<ExtractConfig>): Promise<AwkResult<ExtractResult>>;
  close(): Promise<void>;
}

/** The slice of `IHtmlFetcher` used by `WebFetch.raw` (CONTRACT.md §5). */
export interface HtmlFetcherLike {
  fetch(
    url: string,
    config: ExtractConfig,
  ): Promise<AwkResult<{ html: string; status: number; headers: Record<string, string> }>>;
  readonly name: string;
}

export interface RawFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
}

export interface RawFetchResult {
  html: string;
  status: number;
  headers: Record<string, string>;
}

/* ------------------------------------------------------------------ *
 * CONTRACT.md §6 — anticrawl (mirrored, forwarded verbatim)
 * ------------------------------------------------------------------ */

export interface TriadManagerConfig {
  poolSize?: number;
  maxRequestsPerWindow?: number;
  windowMs?: number;
  coolingBaseMs?: number;
  coolingMaxMs?: number;
  retireBelowReputation?: number;
  fingerprintSeed?: number;
}

/* ------------------------------------------------------------------ *
 * CONTRACT.md §7 — script (mirrored subset)
 * ------------------------------------------------------------------ */

export interface SessionPoolConfig {
  maxContexts?: number;
  maxPagesPerContext?: number;
  idleMs?: number;
  headless?: boolean;
  processIsolation?: boolean;
  maxMemoryMbPerBrowser?: number;
  blockResources?: string[];
  defaultProxy?: { server: string; username?: string; password?: string };
  fingerprintInjection?: string;
  natDefenseInjection?: string;
  /**
   * Remote-browser seam (`script.browser` in the plugin config).
   *
   * `local` launches and owns the browser (historic behaviour); `cdp` and
   * `playwright-ws` attach to a browser AWK did not start — a fingerprint
   * console, or Camoufox in WSL2 over Playwright's websocket protocol. AWK only
   * disconnects from those; it never terminates the remote browser process.
   */
  browser?: Partial<BrowserPoolConfig>;
  /**
   * Cover worker / shared-worker / service-worker realms with the fingerprint
   * and NAT scripts via CDP `Target.setAutoAttach`. Default on: without it a
   * detector that spawns `new Worker(blobURL)` reads the raw headless UA, the
   * real timezone and `navigator.webdriver` out of an unpatched realm.
   *
   * Turning it off disables the CDP path entirely — no session is opened, no
   * command is sent.
   */
  realmInjection?: boolean;
  /**
   * Fingerprint templates a triad's `fingerprintId` may name. The matching one
   * supplies the browser-level identity (User-Agent, locale, timezone, viewport),
   * which a JS-layer injection cannot reach.
   */
  fingerprintTemplates?: FingerprintTemplate[];
}

/** How AWK obtains a browser (`script.browser.mode`). */
export type BrowserMode = 'local' | 'cdp' | 'playwright-ws';

/** Browser family a remote endpoint serves (`script.browser.engine`). */
export type BrowserEngine = 'chromium' | 'firefox';

/**
 * Fully-resolved remote-browser configuration (`script.browser`).
 *
 * Defaults: `mode:'local'`, `engine:'chromium'`, `timeoutMs:30000`,
 * `reuseProfileContext:true`, `allowRemote:false`; endpoint/profile/headers empty.
 */
export interface BrowserPoolConfig {
  mode: BrowserMode;
  /** CDP URL or Playwright server websocket URL. Required for remote modes. */
  endpoint: string;
  engine: BrowserEngine;
  /** Remote profile / identity id (pool key + log label; never sent as a header). */
  profile: string;
  /** Extra headers for the connect handshake (e.g. `Authorization`). */
  headers: Record<string, string>;
  /** Connect/handshake budget in ms, independent of the script budget. */
  timeoutMs: number;
  /** cdp only: reuse the remote default context so logins/cookies apply. */
  reuseProfileContext: boolean;
  /**
   * Permit a literal public-IP endpoint. Off by default: a remote browser speaks
   * a debugging protocol, so attaching to an arbitrary internet host is an
   * exfiltration path. Loopback/private/link-local literals always pass.
   */
  allowRemote: boolean;
  /** Per-identity overrides matched by `triad.fingerprintId` (first wins). */
  routes: BrowserRoute[];
}

/** One per-identity override of `script.browser` (see `BrowserPoolConfig.routes`). */
export interface BrowserRoute {
  fingerprintId: string;
  mode?: BrowserMode;
  endpoint?: string;
  engine?: BrowserEngine;
  profile?: string;
  allowRemote?: boolean;
}

/** Structural subset of `@awk/anticrawl`'s FingerprintTemplate. */
export interface FingerprintTemplate {
  id: string;
  userAgent: string;
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  timezone: string;
  locale: string;
  platform: string;
  mobile: boolean;
}

export interface ClickOptions {
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  delayMs?: number;
  force?: boolean;
}

export interface TypingOptions {
  delayMs?: number;
  humanize?: boolean;
  clearFirst?: boolean;
}

export interface PageSnapshot {
  url: string;
  title: string;
  text: string;
  interactive: Array<{ role: string; name: string; selector: string; value?: string }>;
  consoleErrors: string[];
  networkFailures: Array<{ url: string; status?: number; error?: string }>;
}

/** Mirror of `BasicApi` (CONTRACT.md §7) — what the sandbox exposes as `page`. */
export interface BasicApiLike {
  goto(url: string, opts?: { waitUntil?: WaitUntil; timeoutMs?: number }): Promise<AwkResult<void>>;
  click(selector: string, opts?: ClickOptions): Promise<AwkResult<void>>;
  fill(selector: string, value: string, opts?: TypingOptions): Promise<AwkResult<void>>;
  type(selector: string, value: string, opts?: TypingOptions): Promise<AwkResult<void>>;
  press(key: string, opts?: { selector?: string }): Promise<AwkResult<void>>;
  hover(selector: string): Promise<AwkResult<void>>;
  scroll(opts?: { to?: 'top' | 'bottom' | number; selector?: string }): Promise<AwkResult<void>>;
  waitFor(
    selector: string,
    opts?: { state?: 'attached' | 'visible' | 'hidden'; timeoutMs?: number },
  ): Promise<AwkResult<void>>;
  text(selector: string): Promise<AwkResult<string>>;
  html(selector?: string): Promise<AwkResult<string>>;
  attribute(selector: string, name: string): Promise<AwkResult<string | null>>;
  evaluate<T>(script: string, arg?: unknown): Promise<AwkResult<T>>;
  screenshot(opts?: { path?: string; fullPage?: boolean }): Promise<AwkResult<Buffer>>;
  snapshot(opts?: { maxChars?: number }): Promise<AwkResult<PageSnapshot>>;
}

/** Mirror of `CdpApi` (CONTRACT.md §7) — what the sandbox exposes as `cdp`. */
export interface CdpApiLike {
  send<T = unknown>(domain: string, method: string, params?: Record<string, unknown>): Promise<AwkResult<T>>;
  setExtraHeaders(headers: Record<string, string>): Promise<AwkResult<void>>;
  blockUrls(patterns: string[]): Promise<AwkResult<void>>;
  getResponseBody(requestId: string): Promise<AwkResult<string>>;
  setCookies(cookies: Array<Record<string, unknown>>): Promise<AwkResult<void>>;
  getCookies(urls?: string[]): Promise<AwkResult<Array<Record<string, unknown>>>>;
}

/** Mirror of `ScriptSession` (CONTRACT.md §7). */
export interface ScriptSessionLike {
  readonly id: string;
  readonly basic: BasicApiLike;
  readonly cdp: CdpApiLike;
  readonly expert: {
    browser(): unknown;
    context(): unknown;
    page(): unknown;
    cdpSession(): unknown;
    raw<T>(fn: (pw: unknown) => Promise<T>): Promise<AwkResult<T>>;
  };
  readonly expertExposed: boolean;
  close(): Promise<void>;
}

/**
 * One browser connector as reported to the host (mirrors
 * `SessionPoolBrowserDiagnostics` from `@awk/script`). Structural on purpose: the
 * facade only depends on the contract, not on the implementation package.
 */
export interface SessionPoolConnectorDiagnostics {
  mode: string;
  engine: string;
  /** `mode|endpoint|profile` — the endpoint the pool actually used. */
  key: string;
  remote: boolean;
  connected: boolean;
  connects: number;
  launches: number;
  reconnects: number;
  lastError?: string;
}

export interface ISessionPoolLike {
  acquire(opts?: Record<string, unknown>): Promise<AwkResult<ScriptSessionLike>>;
  release(sessionId: string): Promise<void>;
  stats(): { contexts: number; pages: number; idle: number; browserMode?: BrowserMode };
  /** Optional so an older `@awk/script` still satisfies the contract. */
  browserDiagnostics?(): SessionPoolConnectorDiagnostics[];
  close(): Promise<void>;
}

/** Mirror of `ModelProvider` (CONTRACT.md §7). */
export interface ModelProvider {
  readonly name: string;
  complete(req: {
    system?: string;
    prompt: string;
    schema?: JSONSchema;
    signal?: AbortSignal;
  }): Promise<AwkResult<ModelResponse>>;
}

export interface ModelResponse {
  text: string;
  json?: unknown;
  usage?: { inputTokens: number; outputTokens: number };
}

/** Mirror of `WorkflowAction` (CONTRACT.md §7). */
export type WorkflowAction =
  | { type: 'goto'; url: string }
  | { type: 'click'; selector: string }
  | { type: 'fill'; selector: string; value: string }
  | { type: 'press'; key: string }
  | { type: 'scroll'; to?: 'top' | 'bottom' | number }
  | { type: 'wait'; selector?: string; ms?: number }
  | { type: 'extract'; selector?: string }
  | { type: 'evaluate'; script: string }
  | { type: 'cdp'; domain: string; method: string; params?: Record<string, unknown> }
  | { type: 'finish'; result?: unknown; reason: string }
  | { type: 'fail'; reason: string };

export interface WorkflowStep {
  index: number;
  thought?: string;
  action: WorkflowAction;
  observation?: string;
  error?: AwkError;
  startedAt: number;
  endedAt: number;
}

export interface WorkflowResult {
  ok: boolean;
  result?: unknown;
  steps: WorkflowStep[];
  modelCalls: number;
  durationMs: number;
  error?: AwkError;
}

export interface WorkflowOptions {
  startUrl?: string;
  maxSteps?: number;
  timeoutMs?: number;
  snapshotMaxChars?: number;
  selfHealing?: boolean;
  exposeExpertOnFailure?: boolean;
  session?: ScriptSessionLike;
  signal?: AbortSignal;
}

/** CONTRACT.md §8 — options accepted by `WebScript.workflow`. */
export type WorkflowCallOptions = WorkflowOptions & { provider: ModelProvider };

/** CONTRACT.md §8 `ScriptRunResult`. */
export interface ScriptRunResult {
  ok: boolean;
  output?: unknown;
  logs: string[];
  error?: AwkError;
  durationMs: number;
}

export interface ScriptRunOptions {
  timeoutMs?: number;
  startUrl?: string;
  triad?: boolean;
  /** CONTRACT.md §1.4 — every async operation accepts an AbortSignal. */
  signal?: AbortSignal;
}

/* ------------------------------------------------------------------ *
 * CONTRACT.md §8 — global configuration
 * ------------------------------------------------------------------ */

/**
 * CONTRACT.md §8 — the argument of `configure()`.
 * One initialisation, shared by all three tools.
 */
export interface GlobalConfig {
  search?: Partial<SearchServiceConfig>;
  security?: SecurityGateConfig;
  extract?: Partial<ExtractConfig>;
  anticrawl?: Partial<TriadManagerConfig>;
  script?: Partial<SessionPoolConfig>;
  /**
   * Human-like input simulation for browser sessions.
   *
   * Separate from `script` because it is not part of `SessionPoolConfig`:
   * `@awk/script` takes it as a sibling option (`SessionPoolOptions.humanize`).
   * Folding it into `script` would make the setting look applied while the pool
   * silently ignored it.
   */
  humanize?: { enabled?: boolean };
  /**
   * Default exit for every tool: fetches, search backends, and browser sessions.
   *
   * Mirrored onto `extract.proxy` so a caller that only knows about extraction
   * still sees it. Kept top level because `@awk/script` takes its proxy as a
   * sibling of `SessionPoolConfig`, not inside it.
   */
  proxy?: { server: string; username?: string; password?: string };
  model?: { baseUrl: string; apiKey?: string; model: string };
}

/** Internal, resolved view of {@link GlobalConfig}. */
export interface ResolvedGlobalConfig extends GlobalConfig {
  configuredAt?: number;
  version: 1;
}

/* ------------------------------------------------------------------ *
 * Sandbox (src/sandbox.ts)
 * ------------------------------------------------------------------ */

/** Sandbox-facing `page`: same shape as `BasicApiLike`, results are plain data. */
export type SandboxPage = BasicApiLike;

/** Sandbox-facing `cdp`: same shape as `CdpApiLike`, results are plain data. */
export type SandboxCdp = CdpApiLike;

export interface SandboxLogEntry {
  level: 'log' | 'info' | 'warn' | 'error' | 'debug';
  at: number;
  message: string;
}

export interface SandboxOptions {
  /** Hard wall-clock budget for the script. Default 30_000. */
  timeoutMs?: number;
  /** Filename shown in stack traces. Default 'awk-user-script.js'. */
  filename?: string;
  /** Cap on captured log lines (oldest dropped). Default 1_000. */
  maxLogs?: number;
  /** Cap on serialised output size in bytes. Default 1 MiB. */
  maxOutputBytes?: number;
  /**
   * Cap on *live* sandbox timers (`setTimeout`/`setInterval` not yet fired or
   * cleared). Default 1_000. Exceeding it throws inside the script
   * (`SCRIPT_ERROR`) instead of letting a loop allocate unbounded host timers.
   */
  maxTimers?: number;
  /** Cancels the run; maps to `CANCELLED`. */
  signal?: AbortSignal;
}

export interface SandboxContext {
  /** Browser page API. Absent → calls reject with `NOT_IMPLEMENTED`. */
  page?: SandboxPage;
  /** CDP API. Absent → calls reject with `NOT_IMPLEMENTED`. */
  cdp?: SandboxCdp;
  /** Extra read-only values injected as globals (must be JSON-serialisable). */
  globals?: Record<string, unknown>;
}

export interface SandboxResult {
  ok: boolean;
  output?: unknown;
  logs: string[];
  error?: AwkError;
  durationMs: number;
}

/* ------------------------------------------------------------------ *
 * Tool callables (CONTRACT.md §8)
 * ------------------------------------------------------------------ */

export interface WebSearchTool {
  (query: string, opts?: SearchOptions): Promise<AwkResult<SearchResponse>>;
  create(config?: Partial<SearchServiceConfig>): DeferredSearchService;
}

export interface WebFetchTool {
  (url: string, opts?: Partial<ExtractConfig>): Promise<AwkResult<ExtractResult>>;
  raw(url: string, opts?: RawFetchOptions): Promise<AwkResult<RawFetchResult>>;
}

export interface WebScriptTool {
  run(script: string, opts?: ScriptRunOptions): Promise<AwkResult<ScriptRunResult>>;
  session(opts?: Partial<SessionPoolConfig>): Promise<AwkResult<ScriptSessionLike>>;
  workflow(instruction: string, opts: WorkflowCallOptions): Promise<AwkResult<WorkflowResult>>;
}
