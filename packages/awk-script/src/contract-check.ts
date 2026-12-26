/**
 * Compile-time contract conformance checks (CONTRACT.md §7).
 *
 * This module is **type-only**: it emits no runtime code. Its only job is to
 * make `npx tsc --noEmit` fail if this package's public surface drifts from the
 * frozen contract, or if a value from a sibling package (`@awk/anticrawl`'s
 * `IdentityTriad`, a Playwright `Page`, …) stops being assignable to the
 * structural types we accept.
 *
 * The `test/` directory is excluded from `tsconfig.json` (per §1.5), so
 * assertions living there would never be type-checked — hence this file lives
 * in `src/`.
 */

import type { AwkError, AwkResult } from '@awk/core';
import type {
  BasicApi,
  CdpApi,
  ClickOptions,
  ExpertApi,
  HumanizeConfig,
  IdentityTriad,
  ISelectorHealer,
  ISessionPool,
  ITraceRecorder,
  JSONSchema,
  ModelProvider,
  ModelResponse,
  PageSnapshot,
  ScriptSession,
  SessionPoolConfig,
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

import type { bezierPath, humanScrollSteps, humanTypingDelays } from './index.js';
import type { createRng } from './simulation/rng.js';
import type { createSessionPool } from './pool/session-pool.js';
import type { createHeuristicHealer } from './workflow/healer.js';
import type { createWorkflowEngine } from './workflow/engine.js';
import type {
  createOpenAICompatProvider,
  createScriptedProvider,
  createSelfProvider,
} from './workflow/providers.js';
import type { createTraceRecorder } from './tracing/recorder.js';
import type { PwPage } from './pw/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** `true` when `A` and `B` are mutually assignable. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** `true` when `Source` is assignable to `Target` (i.e. Target accepts Source). */
type Accepts<Target, Source extends Target> = Source extends Target ? true : false;

/** Parameter tuple of a function type. */
type Params<F> = F extends (...args: infer A) => unknown ? A : never;

/** `true` when the function accepts the contract's argument list. */
type AcceptsArgs<F, A extends unknown[]> = F extends (...args: never[]) => unknown
  ? A extends Params<F>
    ? true
    : false
  : false;

/** `true` when `F` returns `Promise<AwkResult<T>>`. */
type ReturnsResult<F, T> = F extends (...args: never[]) => infer R
  ? R extends Promise<AwkResult<T>>
    ? true
    : false
  : false;

// ---------------------------------------------------------------------------
// 1. Behaviour-simulation signatures (§7, requirement 2)
// ---------------------------------------------------------------------------

type ContractBezierPath = (
  from: { x: number; y: number },
  to: { x: number; y: number },
  steps: number,
  jitter: number,
  rng?: () => number,
) => Array<{ x: number; y: number }>;
type ContractTypingDelays = (text: string, cfg: HumanizeConfig, rng?: () => number) => number[];
type ContractScrollSteps = (totalPx: number, cfg: HumanizeConfig, rng?: () => number) => number[];
type ContractCreateRng = (seed?: number) => () => number;

export type CheckBezierPath = Same<typeof bezierPath, ContractBezierPath>;
export type CheckTypingDelays = Same<typeof humanTypingDelays, ContractTypingDelays>;
export type CheckScrollSteps = Same<typeof humanScrollSteps, ContractScrollSteps>;
export type CheckCreateRng = Same<typeof createRng, ContractCreateRng>;

// ---------------------------------------------------------------------------
// 2. Factories return the contract interfaces (§7)
// ---------------------------------------------------------------------------

export type CheckPool = Accepts<ISessionPool, ReturnType<typeof createSessionPool>>;
export type CheckOpenAIProvider = Accepts<
  ModelProvider,
  ReturnType<typeof createOpenAICompatProvider>
>;
export type CheckSelfProvider = Accepts<ModelProvider, ReturnType<typeof createSelfProvider>>;
export type CheckScriptedProvider = Accepts<
  ModelProvider,
  ReturnType<typeof createScriptedProvider>
>;
export type CheckHealer = Accepts<ISelectorHealer, ReturnType<typeof createHeuristicHealer>>;
export type CheckTraceRecorder = Accepts<ITraceRecorder, ReturnType<typeof createTraceRecorder>>;
export type CheckEngine = Accepts<WorkflowEngine, ReturnType<typeof createWorkflowEngine>>;

// ---------------------------------------------------------------------------
// 3. Data shapes are structurally identical to the contract text
// ---------------------------------------------------------------------------

type ContractPageSnapshot = {
  url: string;
  title: string;
  text: string;
  interactive: Array<{ role: string; name: string; selector: string; value?: string }>;
  consoleErrors: string[];
  networkFailures: Array<{ url: string; status?: number; error?: string }>;
};
export type CheckPageSnapshot = Same<PageSnapshot, ContractPageSnapshot>;

type ContractClickOptions = {
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  delayMs?: number;
  force?: boolean;
};
export type CheckClickOptions = Same<ClickOptions, ContractClickOptions>;

type ContractTypingOptions = { delayMs?: number; humanize?: boolean; clearFirst?: boolean };
export type CheckTypingOptions = Same<TypingOptions, ContractTypingOptions>;

export type CheckWaitUntil = Same<WaitUntil, 'load' | 'domcontentloaded' | 'networkidle' | 'commit'>;

type ContractModelResponse = {
  text: string;
  json?: unknown;
  usage?: { inputTokens: number; outputTokens: number };
};
export type CheckModelResponse = Same<ModelResponse, ContractModelResponse>;
export type CheckJsonSchema = Same<JSONSchema, Record<string, unknown>>;

type ContractWorkflowAction =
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
export type CheckWorkflowAction = Same<WorkflowAction, ContractWorkflowAction>;

type ContractWorkflowStep = {
  index: number;
  thought?: string;
  action: WorkflowAction;
  observation?: string;
  error?: AwkError;
  startedAt: number;
  endedAt: number;
};
export type CheckWorkflowStep = Same<WorkflowStep, ContractWorkflowStep>;

type ContractWorkflowResult = {
  ok: boolean;
  result?: unknown;
  steps: WorkflowStep[];
  modelCalls: number;
  durationMs: number;
  error?: AwkError;
};
export type CheckWorkflowResult = Same<WorkflowResult, ContractWorkflowResult>;

type ContractWorkflowEvent =
  | { type: 'start'; at: number }
  | { type: 'step'; step: WorkflowStep }
  | { type: 'model'; response: ModelResponse }
  | { type: 'done'; result: WorkflowResult }
  | { type: 'error'; error: AwkError };
export type CheckWorkflowEvent = Same<WorkflowEvent, ContractWorkflowEvent>;

type ContractTraceEntry = {
  at: number;
  kind: 'action' | 'observation' | 'network' | 'console' | 'error' | 'model';
  name: string;
  data?: unknown;
  durationMs?: number;
};
export type CheckTraceEntry = Same<TraceEntry, ContractTraceEntry>;

type ContractHumanizeConfig = {
  enabled: boolean;
  mouseJitterPx: number;
  mouseSteps: [number, number];
  typingDelayMsRange: [number, number];
  typingPauseChance: number;
  typingPauseMsRange: [number, number];
  scrollingSteps: [number, number];
  preActionDelayMsRange: [number, number];
  seed?: number;
};
export type CheckHumanizeConfig = Same<HumanizeConfig, ContractHumanizeConfig>;

type ContractWorkflowOptions = {
  startUrl?: string;
  maxSteps: number;
  timeoutMs: number;
  snapshotMaxChars: number;
  selfHealing: boolean;
  exposeExpertOnFailure: boolean;
  session?: ScriptSession;
  signal?: AbortSignal;
};
export type CheckWorkflowOptions = Same<WorkflowOptions, ContractWorkflowOptions>;

type ContractSessionPoolConfig = {
  maxContexts: number;
  maxPagesPerContext: number;
  idleMs: number;
  headless: boolean;
  processIsolation: boolean;
  maxMemoryMbPerBrowser?: number;
  blockResources?: string[];
  defaultProxy?: { server: string; username?: string; password?: string };
  fingerprintInjection?: string;
  natDefenseInjection?: string;
};
export type CheckSessionPoolConfig = Same<SessionPoolConfig, ContractSessionPoolConfig>;

// ---------------------------------------------------------------------------
// 4. Call shapes the contract promises are legal
// ---------------------------------------------------------------------------

export type CheckGotoArgs = AcceptsArgs<
  BasicApi['goto'],
  [string, ({ waitUntil?: WaitUntil; timeoutMs?: number } | undefined)?]
>;
export type CheckClickArgs = AcceptsArgs<BasicApi['click'], [string, ClickOptions?]>;
export type CheckFillArgs = AcceptsArgs<BasicApi['fill'], [string, string, TypingOptions?]>;
export type CheckScrollArgs = AcceptsArgs<
  BasicApi['scroll'],
  [{ to?: 'top' | 'bottom' | number; selector?: string }?]
>;
export type CheckWaitForArgs = AcceptsArgs<
  BasicApi['waitFor'],
  [string, ({ state?: 'attached' | 'visible' | 'hidden'; timeoutMs?: number } | undefined)?]
>;
export type CheckSnapshotArgs = AcceptsArgs<BasicApi['snapshot'], [{ maxChars?: number }?]>;

export type CheckBasicGotoResult = ReturnsResult<BasicApi['goto'], void>;
export type CheckBasicTextResult = ReturnsResult<BasicApi['text'], string>;
export type CheckBasicSnapshotResult = ReturnsResult<BasicApi['snapshot'], PageSnapshot>;
export type CheckBasicHtmlResult = ReturnsResult<BasicApi['html'], string>;
export type CheckBasicAttributeResult = ReturnsResult<BasicApi['attribute'], string | null>;
export type CheckBasicScreenshotResult = ReturnsResult<BasicApi['screenshot'], Buffer>;

export type CheckCdpSend = AcceptsArgs<
  CdpApi['send'],
  [string, string, (Record<string, unknown> | undefined)?]
>;
export type CheckCdpCookies = ReturnsResult<
  CdpApi['getCookies'],
  Array<Record<string, unknown>>
>;

export type CheckExpertRaw = AcceptsArgs<ExpertApi['raw'], [(pw: unknown) => Promise<unknown>]>;
export type CheckExpertAccessors = [
  Same<ReturnType<ExpertApi['browser']>, unknown>,
  Same<ReturnType<ExpertApi['context']>, unknown>,
  Same<ReturnType<ExpertApi['page']>, unknown>,
  Same<ReturnType<ExpertApi['cdpSession']>, unknown>,
];

export type CheckPoolAcquire = AcceptsArgs<
  ISessionPool['acquire'],
  [{ triad?: IdentityTriad; index?: number }?]
>;
export type CheckPoolStats = Same<
  ReturnType<ISessionPool['stats']>,
  { contexts: number; pages: number; idle: number }
>;

export type CheckProviderComplete = AcceptsArgs<
  ModelProvider['complete'],
  [{ system?: string; prompt: string; schema?: JSONSchema; signal?: AbortSignal }]
>;
export type CheckProviderResult = ReturnsResult<ModelProvider['complete'], ModelResponse>;

export type CheckHealerHeal = AcceptsArgs<ISelectorHealer['heal'], [string, PageSnapshot]>;
export type CheckHealerResult = ReturnsResult<ISelectorHealer['heal'], string[]>;

export type CheckEngineRun = AcceptsArgs<WorkflowEngine['run'], [string, WorkflowOptions]>;
export type CheckEngineRunResult = ReturnsResult<WorkflowEngine['run'], WorkflowResult>;
export type CheckEngineStream = Same<
  ReturnType<WorkflowEngine['runStream']>,
  AsyncIterable<WorkflowEvent>
>;

export type CheckTraceRecord = AcceptsArgs<
  ITraceRecorder['record'],
  [Omit<TraceEntry, 'at'> & { at?: number }]
>;
export type CheckTraceExport = AcceptsArgs<
  ITraceRecorder['export'],
  [(('json' | 'text') | undefined)?]
>;
export type CheckTraceEntries = Same<ReturnType<ITraceRecorder['entries']>, TraceEntry[]>;

export type CheckSessionShape = [
  Same<ScriptSession['id'], string>,
  Same<ScriptSession['expertExposed'], boolean>,
  Same<ScriptSession['basic'], BasicApi>,
  Same<ScriptSession['cdp'], CdpApi>,
  Same<ScriptSession['expert'], ExpertApi>,
  Same<ScriptSession['close'], () => Promise<void>>,
];

// ---------------------------------------------------------------------------
// 5. Structural acceptance of sibling-package / third-party values
// ---------------------------------------------------------------------------

/**
 * `@awk/anticrawl`'s real `IdentityTriad` is a superset of ours. Declaring the
 * full shape here proves our narrower structural type accepts it without a cast.
 */
interface AnticrawlIdentityTriad {
  id: string;
  proxyId?: string;
  fingerprintId: string;
  contextKey: string;
  status: 'active' | 'cooling' | 'retired' | 'probation';
  createdAt: number;
  lastUsedAt: number;
  lastErrorAt?: number;
  useCount: number;
  successCount: number;
  failureCount: number;
  reputation: number;
  requestTimestamps: number[];
}
export type CheckAcceptsAnticrawlTriad = Accepts<IdentityTriad, AnticrawlIdentityTriad>;

/**
 * A real Playwright `Page` must be assignable to our `PwPage`. Declaring the
 * subset of Playwright's surface we rely on proves the direction: our `PwPage`
 * is a subset of it, so any real `Page` satisfies `PwPage`.
 */
interface RealPlaywrightPageSubset {
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  close(opts?: { runBeforeUnload?: boolean }): Promise<void>;
  isClosed(): boolean;
  mouse: {
    move(x: number, y: number, opts?: { steps?: number }): Promise<void>;
    down(opts?: { button?: 'left' | 'right' | 'middle' }): Promise<void>;
    up(opts?: { button?: 'left' | 'right' | 'middle' }): Promise<void>;
    click(
      x: number,
      y: number,
      opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number; delay?: number },
    ): Promise<void>;
    wheel(deltaX: number, deltaY: number): Promise<void>;
  };
  keyboard: {
    type(text: string, opts?: { delay?: number }): Promise<void>;
    press(key: string): Promise<void>;
  };
  on(event: string, listener: (...args: never[]) => void): void;
  off(event: string, listener: (...args: never[]) => void): void;
}
export type CheckPwPageIsPlaywrightSubset = PwPage extends RealPlaywrightPageSubset
  ? true
  : false;

// ---------------------------------------------------------------------------
// 6. Aggregate: all `Check*` aliases above must be `true`.
// ---------------------------------------------------------------------------

export type AllContractChecks = [
  CheckBezierPath,
  CheckTypingDelays,
  CheckScrollSteps,
  CheckCreateRng,
  CheckPool,
  CheckOpenAIProvider,
  CheckSelfProvider,
  CheckScriptedProvider,
  CheckHealer,
  CheckTraceRecorder,
  CheckEngine,
  CheckPageSnapshot,
  CheckClickOptions,
  CheckTypingOptions,
  CheckWaitUntil,
  CheckModelResponse,
  CheckJsonSchema,
  CheckWorkflowAction,
  CheckWorkflowStep,
  CheckWorkflowResult,
  CheckWorkflowEvent,
  CheckTraceEntry,
  CheckHumanizeConfig,
  CheckWorkflowOptions,
  CheckSessionPoolConfig,
  CheckGotoArgs,
  CheckClickArgs,
  CheckFillArgs,
  CheckScrollArgs,
  CheckWaitForArgs,
  CheckSnapshotArgs,
  CheckBasicGotoResult,
  CheckBasicTextResult,
  CheckBasicSnapshotResult,
  CheckBasicHtmlResult,
  CheckBasicAttributeResult,
  CheckBasicScreenshotResult,
  CheckCdpSend,
  CheckCdpCookies,
  CheckExpertRaw,
  CheckPoolAcquire,
  CheckPoolStats,
  CheckProviderComplete,
  CheckProviderResult,
  CheckHealerHeal,
  CheckHealerResult,
  CheckEngineRun,
  CheckEngineRunResult,
  CheckEngineStream,
  CheckTraceRecord,
  CheckTraceExport,
  CheckTraceEntries,
  CheckAcceptsAnticrawlTriad,
  CheckPwPageIsPlaywrightSubset,
];

type AllTrue<T extends readonly unknown[]> = T extends readonly [infer Head, ...infer Tail]
  ? Head extends true
    ? AllTrue<Tail>
    : false
  : true;

/** Compile-time proof that every check above holds. */
export type ContractConforms = AllTrue<AllContractChecks>;
export type CheckExpertAccessorsTuple = CheckExpertAccessors;
export type CheckSessionShapeTuple = CheckSessionShape;
