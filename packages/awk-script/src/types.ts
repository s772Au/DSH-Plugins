/**
 * @awk/script — public types.
 *
 * These mirror CONTRACT.md §7 exactly. Types that belong to sibling packages
 * (`IdentityTriad`, injected fingerprint/proxy helpers, …) are declared here as
 * *structural subsets* so this package stays self-contained and can be built
 * before `@awk/security` / `@awk/anticrawl` / `@awk/extract` exist.
 */

import type { AwkError, AwkResult } from '@awk/core';

// ---------------------------------------------------------------------------
// Tier 1 — basic API
// ---------------------------------------------------------------------------

export type WaitUntil = 'load' | 'domcontentloaded' | 'networkidle' | 'commit';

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

export interface InteractiveElement {
  role: string;
  name: string;
  selector: string;
  value?: string;
}

export interface PageSnapshot {
  url: string;
  title: string;
  text: string;
  interactive: InteractiveElement[];
  consoleErrors: string[];
  networkFailures: Array<{ url: string; status?: number; error?: string }>;
}

/** 基础层：高层语义动作，自动抖动 + 真实轨迹。 */
export interface BasicApi {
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
  /** Page title (`document.title`). */
  title(): Promise<AwkResult<string>>;
  /** Current page URL. */
  url(): Promise<AwkResult<string>>;
  /** Visible text of the body, capped. */
  bodyText(opts?: { maxChars?: number }): Promise<AwkResult<string>>;
  text(selector: string): Promise<AwkResult<string>>;
  html(selector?: string): Promise<AwkResult<string>>;
  attribute(selector: string, name: string): Promise<AwkResult<string | null>>;
  evaluate<T>(script: string, arg?: unknown): Promise<AwkResult<T>>;
  screenshot(opts?: { path?: string; fullPage?: boolean }): Promise<AwkResult<Buffer>>;
  /** 当前页面快照：URL/标题/可见文本/DOM 摘要/可交互元素。 */
  snapshot(opts?: { maxChars?: number }): Promise<AwkResult<PageSnapshot>>;
  /** 底层 Playwright Page (高级用户)。 */
  readonly page: unknown;
}

// ---------------------------------------------------------------------------
// Tier 2 — CDP
// ---------------------------------------------------------------------------

export interface CdpRequestInfo {
  url: string;
  method: string;
  headers: Record<string, string>;
}

export type CdpInterceptDecision = {
  action: 'continue' | 'abort' | 'fulfill';
  body?: string;
  status?: number;
};

export interface CdpApi {
  send<T = unknown>(
    domain: string,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<AwkResult<T>>;
  setExtraHeaders(headers: Record<string, string>): Promise<AwkResult<void>>;
  blockUrls(patterns: string[]): Promise<AwkResult<void>>;
  interceptRequests(
    handler: (req: CdpRequestInfo) => Promise<CdpInterceptDecision>,
  ): Promise<AwkResult<void>>;
  getResponseBody(requestId: string): Promise<AwkResult<string>>;
  setCookies(cookies: Array<Record<string, unknown>>): Promise<AwkResult<void>>;
  getCookies(urls?: string[]): Promise<AwkResult<Array<Record<string, unknown>>>>;
}

// ---------------------------------------------------------------------------
// Tier 3 — expert
// ---------------------------------------------------------------------------

/** 专家层：完整 Playwright/CDP (仅在 Agent 要求或自愈失败时暴露)。 */
export interface ExpertApi {
  browser(): unknown;
  context(): unknown;
  page(): unknown;
  cdpSession(): unknown;
  raw<T>(fn: (pw: unknown) => Promise<T>): Promise<AwkResult<T>>;
}

export interface ScriptSession {
  readonly id: string;
  readonly basic: BasicApi;
  readonly cdp: CdpApi;
  readonly expert: ExpertApi;
  /** 是否已暴露专家层。 */
  readonly expertExposed: boolean;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Session pool
// ---------------------------------------------------------------------------

/**
 * Structural subset of `@awk/anticrawl`'s IdentityTriad.
 *
 * Declared as an interface (not a type alias with an index signature) so a full
 * anticrawl triad — which carries extra fields such as `reputation` or
 * `requestTimestamps` — is assignable to it without a cast. Only `id` and
 * `contextKey` are actually used by the pool.
 */
export interface IdentityTriad {
  id: string;
  contextKey: string;
  proxyId?: string;
  fingerprintId?: string;
  status?: string;
}

/**
 * Structural subset of `@awk/anticrawl`'s FingerprintTemplate.
 *
 * Only the fields the browser context needs are declared, so a full anticrawl
 * template is assignable without a cast.
 */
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

export interface SessionPoolConfig {
  maxContexts: number;
  maxPagesPerContext: number;
  idleMs: number;
  headless: boolean;
  /**
   * Browser launch overrides (`executablePath`, `channel`, `args`).
   *
   * The facade's `configure({ script })` carries these nested under the script
   * config section; keeping them in the type makes the nested option bag path
   * (`createSessionPool({ config })`) able to forward them explicitly.
   */
  launchOptions?: Record<string, unknown>;
  /** 单进程多 Context (false) vs 多进程多 Browser (true)。 */
  processIsolation: boolean;
  /**
   * Remote-browser seam.
   *
   * `local` (default) keeps the historic behaviour: AWK launches and owns the
   * browser. `cdp` and `playwright-ws` attach to a browser AWK did not start —
   * a fingerprint console over CDP, or Camoufox in WSL2 over Playwright's
   * websocket protocol. AWK only disconnects from those; it never terminates
   * the remote browser process.
   */
  browser?: Partial<BrowserPoolConfig>;
  maxMemoryMbPerBrowser?: number;
  blockResources?: string[];
  defaultProxy?: { server: string; username?: string; password?: string };
  fingerprintInjection?: string;
  natDefenseInjection?: string;
  /**
   * Cover worker / shared-worker / service-worker realms with the fingerprint
   * and NAT scripts via CDP `Target.setAutoAttach`.
   *
   * OFF by default. The gap it closes is real — without it a detector that spawns
   * `new Worker(blobURL)` reads the raw headless UA, the real timezone and
   * `navigator.webdriver` straight out of an unpatched realm and compares them
   * against the main frame's claimed identity — but the auto-attach it relies on
   * destabilises the renderer in this Playwright/Chrome combination (observed
   * target crashes under repeated worker creation). The fingerprint script is
   * realm-safe either way: it resolves `Navigator` through
   * `Object.getPrototypeOf(navigator)`, so it runs in a worker without throwing.
   *
   * Turning it on opens one CDP session per armed page and sends
   * `Target.setAutoAttach`; leaving it off opens nothing.
   */
  realmInjection?: boolean;
  /**
   * Fingerprint templates triads draw from. The one matching a triad's
   * `fingerprintId` supplies the browser-level identity (UA / locale / timezone /
   * viewport), which a JS-layer injection cannot reach.
   */
  fingerprintTemplates?: FingerprintTemplate[];
}

export interface SessionPoolStats {
  contexts: number;
  pages: number;
  idle: number;
  /**
   * Which browser seam the pool is using. Exposed for tool result logs; the
   * field is non-enumerable on the returned object so `stats()` keeps comparing
   * equal to the frozen `{ contexts, pages, idle }` contract shape.
   */
  browserMode?: BrowserMode;
}

// ---------------------------------------------------------------------------
// Remote browser (BrowserConnector)
// ---------------------------------------------------------------------------

/**
 * How AWK obtains a browser.
 *
 * - `local`        — `pw[engine].launch(...)`; AWK owns and closes it.
 * - `cdp`          — `pw.chromium.connectOverCDP(endpoint)`; Chromium only. The
 *                    remote console owns the profile (logins/cookies) and the
 *                    browser lifecycle.
 * - `playwright-ws`— `pw[engine].connect(endpoint)` against a Playwright server
 *                    (Camoufox in WSL2 is Firefox: `pw.firefox.connect`). No CDP
 *                    for Firefox, so the CDP tier is unavailable in that mode.
 */
export type BrowserMode = 'local' | 'cdp' | 'playwright-ws';

/** Browser family a remote endpoint serves. */
export type BrowserEngine = 'chromium' | 'firefox';

/**
 * One per-identity override of `script.browser`, keyed by
 * `triad.fingerprintId`.
 *
 * A fingerprint console usually exposes one debugging endpoint per profile, so
 * "the triad picks the identity" has to reach the *endpoint*, not just a log
 * label. The first route whose `fingerprintId` matches wins; a triad with no
 * route keeps the base configuration. Fields left out inherit `script.browser`.
 */
export interface BrowserRoute {
  fingerprintId: string;
  mode?: BrowserMode;
  endpoint?: string;
  engine?: BrowserEngine;
  profile?: string;
  allowRemote?: boolean;
}

/**
 * Fully-resolved remote-browser configuration (`script.browser` in the plugin).
 *
 * Defaults: `mode:'local'`, `engine:'chromium'`, `timeoutMs:30000`,
 * `reuseProfileContext:true`, `allowRemote:false`, `routes:[]`.
 */
export interface BrowserPoolConfig {
  mode: BrowserMode;
  /** CDP websocket/http URL or Playwright server websocket URL. Required for remote modes. */
  endpoint: string;
  engine: BrowserEngine;
  /**
   * Remote profile / identity id. It never reaches the page as a header; it is
   * a pool key (two profiles must not share a context) and a log label.
   */
  profile: string;
  /** Extra headers for the connect handshake (e.g. `Authorization`). */
  headers: Record<string, string>;
  /** Connect/handshake budget in ms, independent of the script budget. */
  timeoutMs: number;
  /**
   * cdp only: create pages in the remote browser's existing default context so
   * the console's logins/cookies apply. Ignored by `playwright-ws` (Camoufox
   * carries its identity at browser level, so a fresh isolated context is right).
   */
  reuseProfileContext: boolean;
  /**
   * Permit an endpoint whose literal IP is public.
   *
   * Off by default, mirroring the SSRF posture of the fetch seam: attaching to
   * an arbitrary internet host is an exfiltration path (cookies, page content,
   * a debugging protocol). Loopback and private/ULA/link-local literals are
   * always accepted; hostnames are accepted too because config-time validation
   * cannot resolve them — set this to `true` deliberately when the browser
   * really lives on a public address.
   */
  allowRemote: boolean;
  /** Per-identity overrides, matched by `triad.fingerprintId` (first wins). */
  routes: BrowserRoute[];
}

/**
 * One browser connector as seen by an operator: which seam it uses, whether it is
 * currently connected, and how many attempts it has made.
 *
 * Deliberately a plain structural copy of `BrowserConnectorDiagnostics` rather
 * than an import: `types.ts` is the base module (`pw/connector.ts` imports it), so
 * importing the connector type here would close a cycle for the sake of one name.
 */
export interface SessionPoolBrowserDiagnostics {
  mode: BrowserMode;
  engine: BrowserEngine;
  /** `mode|endpoint|profile` — the pool's cache key, i.e. the endpoint actually used. */
  key: string;
  remote: boolean;
  connected: boolean;
  connects: number;
  launches: number;
  reconnects: number;
  lastError?: string;
}

export interface ISessionPool {
  acquire(opts?: { triad?: IdentityTriad; index?: number }): Promise<AwkResult<ScriptSession>>;
  release(sessionId: string): Promise<void>;
  stats(): SessionPoolStats;
  /**
   * Per-connector snapshot for diagnostics (`AWK_DEBUG_BROWSER` stays the trace
   * channel; this is the pollable one). Empty for a pool that never ran and after
   * `close()`.
   *
   * Optional on purpose: it is a diagnostic addition, and making it required
   * would break every pool implementation and test fake that predates it. The
   * pool `createSessionPool()` builds does provide it.
   */
  browserDiagnostics?(): SessionPoolBrowserDiagnostics[];
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Behaviour simulation
// ---------------------------------------------------------------------------

export interface HumanizeConfig {
  enabled: boolean;
  mouseJitterPx: number;
  mouseSteps: [number, number];
  typingDelayMsRange: [number, number];
  typingPauseChance: number;
  typingPauseMsRange: [number, number];
  scrollingSteps: [number, number];
  preActionDelayMsRange: [number, number];
  seed?: number;
}

// ---------------------------------------------------------------------------
// Workflow / model
// ---------------------------------------------------------------------------

export type JSONSchema = Record<string, unknown>;

export interface ModelResponse {
  text: string;
  json?: unknown;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface ModelRequest {
  system?: string;
  prompt: string;
  schema?: JSONSchema;
  signal?: AbortSignal;
}

export interface ModelProvider {
  readonly name: string;
  complete(req: ModelRequest): Promise<AwkResult<ModelResponse>>;
}

export interface WorkflowStep {
  index: number;
  thought?: string;
  action: WorkflowAction;
  observation?: string;
  error?: AwkError;
  startedAt: number;
  endedAt: number;
}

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

export interface WorkflowResult {
  ok: boolean;
  /** finish action 的结果。 */
  result?: unknown;
  steps: WorkflowStep[];
  /** 模型调用次数。 */
  modelCalls: number;
  durationMs: number;
  error?: AwkError;
}

export interface WorkflowOptions {
  startUrl?: string;
  /** default 20 */
  maxSteps: number;
  /** default 120000 */
  timeoutMs: number;
  /** default 4000 */
  snapshotMaxChars: number;
  /** default true */
  selfHealing: boolean;
  /** default true */
  exposeExpertOnFailure: boolean;
  session?: ScriptSession;
  signal?: AbortSignal;
}

export interface WorkflowEngine {
  /**
   * `opts` may be partial: the engine applies the documented defaults itself
   * (see `resolveWorkflowOptions`), so a caller only names what it cares about.
   */
  run(instruction: string, opts?: Partial<WorkflowOptions>): Promise<AwkResult<WorkflowResult>>;
  /** 流式：每步产出事件，便于 Agent 观察。 */
  runStream(instruction: string, opts?: Partial<WorkflowOptions>): AsyncIterable<WorkflowEvent>;
}

export type WorkflowEvent =
  | { type: 'start'; at: number }
  | { type: 'step'; step: WorkflowStep }
  | { type: 'model'; response: ModelResponse }
  | { type: 'done'; result: WorkflowResult }
  | { type: 'error'; error: AwkError };

// ---------------------------------------------------------------------------
// Self-healing
// ---------------------------------------------------------------------------

export interface ISelectorHealer {
  /** 为失败 selector 提供候选替代。 */
  heal(selector: string, snapshot: PageSnapshot): Promise<AwkResult<string[]>>;
}

// ---------------------------------------------------------------------------
// Tracing
// ---------------------------------------------------------------------------

export interface TraceEntry {
  at: number;
  kind: 'action' | 'observation' | 'network' | 'console' | 'error' | 'model';
  name: string;
  data?: unknown;
  durationMs?: number;
}

export interface ITraceRecorder {
  record(e: Omit<TraceEntry, 'at'> & { at?: number }): void;
  entries(): TraceEntry[];
  /** 导出为 JSON / 紧凑文本。 */
  export(format?: 'json' | 'text'): string;
  clear(): void;
}
