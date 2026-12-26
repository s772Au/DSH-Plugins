/**
 * @awk/script — Web_Script public API.
 *
 * Three-tier browser automation for AI agents:
 * - Tier 1 `BasicApi`  — semantic actions with human-like trajectories
 * - Tier 2 `CdpApi`    — raw protocol access for headers/interception
 * - Tier 3 `ExpertApi` — full Playwright, exposed lazily after healing fails
 *
 * Plus: a model-driven `WorkflowEngine`, deterministic behaviour simulation,
 * selector self-healing, and a trace recorder.
 */

// --- types (CONTRACT.md §7) -------------------------------------------------
export type {
  BasicApi,
  BrowserEngine,
  BrowserMode,
  BrowserPoolConfig,
  CdpApi,
  CdpInterceptDecision,
  CdpRequestInfo,
  ClickOptions,
  ExpertApi,
  HumanizeConfig,
  IdentityTriad,
  InteractiveElement,
  ISelectorHealer,
  ISessionPool,
  ITraceRecorder,
  JSONSchema,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  PageSnapshot,
  ScriptSession,
  SessionPoolConfig,
  SessionPoolStats,
  TraceEntry,
  TypingOptions,
  WaitUntil,
  WorkflowAction,
  WorkflowEngine,
  WorkflowEvent,
  WorkflowOptions,
  WorkflowResult,
  WorkflowStep,
} from './types.js';

// --- defaults ---------------------------------------------------------------
export {
  DEFAULT_BROWSER_CONFIG,
  DEFAULT_HUMANIZE_CONFIG,
  DEFAULT_SESSION_POOL_CONFIG,
  DEFAULT_WORKFLOW_OPTIONS,
  resolveHumanizeConfig,
  resolveSessionPoolConfig,
  resolveWorkflowOptions,
} from './defaults.js';

// --- errors -----------------------------------------------------------------
export {
  abortedError,
  browserDisconnected,
  fail,
  failFrom,
  guard,
  isAbortError,
  isSelectorMiss,
  notImplementedError,
  selectorNotFound,
  throwIfAborted,
  timeoutError,
  toScriptError,
} from './errors.js';

// --- behaviour simulation ---------------------------------------------------
export { createRng, uniform, uniformInt, gaussian, logNormal, weibull, clamp } from './simulation/rng.js';
export type { Point, BezierPathOptions } from './simulation/mouse.js';
export { bezierPath, hoverDelays, clampPoint } from './simulation/mouse.js';
export { humanTypingDelays, preActionDelay, interClickDelay, normalizeRange } from './simulation/keyboard.js';
export { humanScrollSteps, scrollPauseDelays, scrollDurationMs } from './simulation/scroll.js';
export type {
  Humanizer,
  HumanizerOptions,
  MousePlan,
  ScrollPlan,
  TypingPlan,
} from './simulation/middleware.js';
export { createHumanizer, createPassthroughHumanizer, clampToViewport } from './simulation/middleware.js';

// --- tracing ----------------------------------------------------------------
export type { TraceRecorder, TraceRecorderOptions } from './tracing/recorder.js';
export { createTraceRecorder } from './tracing/recorder.js';

// --- workflow ---------------------------------------------------------------
export type {
  FetchLike,
  OpenAICompatOptions,
  ScriptedProvider,
  ScriptedProviderOptions,
  ScriptedStep,
} from './workflow/providers.js';
export {
  createOpenAICompatProvider,
  createScriptedProvider,
  createSelfProvider,
} from './workflow/providers.js';

export type { HeuristicHealerOptions } from './workflow/healer.js';
export { createHeuristicHealer, parseSelector, scoreElement, similarity } from './workflow/healer.js';

export type { WorkflowEngineOptions } from './workflow/engine.js';
export { createWorkflowEngine } from './workflow/engine.js';

export type { WorkflowDecision, ParseDecisionResult } from './workflow/action-schema.js';
export {
  WORKFLOW_ACTION_JSON_SCHEMA,
  extractJson,
  parseDecision,
  toWorkflowAction,
  workflowActionSchema,
  workflowDecisionSchema,
} from './workflow/action-schema.js';

export {
  WORKFLOW_SYSTEM_PROMPT,
  buildWorkflowPrompt,
  renderAction,
  renderHistory,
  renderSnapshot,
} from './workflow/prompt.js';

export type { ExecuteOptions, ExecuteOutcome } from './workflow/executor.js';
export { executeAction, safeSnapshot } from './workflow/executor.js';

// --- pool / sessions / APIs --------------------------------------------------
export type { HumanizeAwarePool, SessionPoolOptions } from './pool/session-pool.js';
export {
  acquirePage,
  createSessionPool,
  isHumanizeAwarePool,
} from './pool/session-pool.js';

// --- browser connector (local / CDP console / Camoufox over Playwright ws) ----
export type {
  BrowserConnector,
  BrowserConnectorDiagnostics,
  BrowserConnectorOptions,
  BrowserHandle,
  BrowserSlotContext,
} from './pw/connector.js';
export {
  BROWSER_ENGINES,
  BROWSER_MODES,
  browserKey,
  createBrowserConnector,
  redactEndpoint,
  resolveBrowserConfig,
} from './pw/connector.js';

export type { PlaywrightSessionDeps, ScriptSessionWithExpert } from './api/session.js';
export { createPlaywrightSession, isExpertExposable } from './api/session.js';

export type { BasicApiOptions } from './api/basic.js';
export { createBasicApi, SNAPSHOT_SCRIPT } from './api/basic.js';

export type { CdpApiOptions } from './api/cdp.js';
export { createCdpApi } from './api/cdp.js';

export type { ExpertApiOptions, ExpertController } from './api/expert.js';
export { createExpertApi, isExpertNotExposed } from './api/expert.js';

// --- playwright surface (for advanced embedding / typing) ---------------------
export type {
  PwBrowser,
  PwBrowserContext,
  PwBrowserType,
  PwCdpSession,
  PwElementHandle,
  PwModule,
  PwPage,
  PwRequest,
  PwResponse,
  PwRoute,
} from './pw/types.js';
export { isPwModule } from './pw/types.js';
export { lastPlaywrightLoad, loadPlaywright, resetPlaywrightCache } from './pw/loader.js';
export type { PlaywrightLoadResult } from './pw/loader.js';
export { createDiagnostics } from './pw/diagnostics.js';
export type { DiagnosticsCollector, DiagnosticsOptions } from './pw/diagnostics.js';

// --- offline testing helpers --------------------------------------------------
export type {
  MockCdpSession,
  MockPageOptions,
  MockSession,
  MockSessionOptions,
} from './testing/mock-session.js';
export { createMockCdpSession, createMockPool, createMockSession } from './testing/mock-session.js';
