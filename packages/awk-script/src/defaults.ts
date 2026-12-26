/**
 * Defaults shared across the package (CONTRACT.md §7 defaults).
 */

import type {
  BrowserPoolConfig,
  HumanizeConfig,
  SessionPoolConfig,
  WorkflowOptions,
} from './types.js';

export const DEFAULT_SESSION_POOL_CONFIG: SessionPoolConfig = {
  maxContexts: 4,
  maxPagesPerContext: 5,
  idleMs: 300_000,
  headless: true,
  processIsolation: false,
  blockResources: ['image', 'font', 'media'],
  // Off by default: the CDP auto-attach it relies on destabilises the target in
  // this Playwright/Chrome combination (observed renderer crashes under repeated
  // worker creation). The mechanism works when it works, so it is opt-in.
  realmInjection: false,
};

/**
 * Remote-browser defaults. `local` keeps today's launch path, so an operator who
 * never touches `script.browser` sees exactly the previous behaviour.
 */
export const DEFAULT_BROWSER_CONFIG: BrowserPoolConfig = {
  mode: 'local',
  endpoint: '',
  engine: 'chromium',
  profile: '',
  headers: {},
  timeoutMs: 30_000,
  reuseProfileContext: true,
  allowRemote: false,
  routes: [],
};

export const DEFAULT_HUMANIZE_CONFIG: HumanizeConfig = {  enabled: true,
  mouseJitterPx: 2,
  mouseSteps: [12, 28],
  typingDelayMsRange: [40, 180],
  typingPauseChance: 0.08,
  typingPauseMsRange: [300, 900],
  scrollingSteps: [3, 9],
  preActionDelayMsRange: [80, 320],
};

export const DEFAULT_WORKFLOW_OPTIONS: Omit<WorkflowOptions, 'signal' | 'session'> = {
  maxSteps: 20,
  timeoutMs: 120_000,
  snapshotMaxChars: 4_000,
  selfHealing: true,
  exposeExpertOnFailure: true,
};

/** debug 时允许把内部对象串化；protect 自身循环。 */
export const RESOURCE_TYPE_BLOCK_DEFAULT = ['image', 'font', 'media'] as const;

/** Drop keys explicitly set to `undefined` so they do not override a default. */
function definedFields<T extends object>(value: T | undefined | null): Partial<T> {
  const out: Partial<T> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [key, field] of Object.entries(value)) {
    if (field !== undefined) (out as Record<string, unknown>)[key] = field;
  }
  return out;
}

export function resolveHumanizeConfig(partial?: Partial<HumanizeConfig>): HumanizeConfig {
  const given = definedFields(partial);
  return {
    ...DEFAULT_HUMANIZE_CONFIG,
    ...given,
    // Fresh arrays: a caller mutating the resolved config must not poison the
    // shared DEFAULT_HUMANIZE_CONFIG for every later session.
    mouseSteps: [...(given.mouseSteps ?? DEFAULT_HUMANIZE_CONFIG.mouseSteps)] as [number, number],
    typingDelayMsRange: [
      ...(given.typingDelayMsRange ?? DEFAULT_HUMANIZE_CONFIG.typingDelayMsRange),
    ] as [number, number],
    typingPauseMsRange: [
      ...(given.typingPauseMsRange ?? DEFAULT_HUMANIZE_CONFIG.typingPauseMsRange),
    ] as [number, number],
    scrollingSteps: [...(given.scrollingSteps ?? DEFAULT_HUMANIZE_CONFIG.scrollingSteps)] as [
      number,
      number,
    ],
    preActionDelayMsRange: [
      ...(given.preActionDelayMsRange ?? DEFAULT_HUMANIZE_CONFIG.preActionDelayMsRange),
    ] as [number, number],
  };
}

export function resolveSessionPoolConfig(
  partial?: Partial<SessionPoolConfig>,
): SessionPoolConfig {
  const given = definedFields(partial);
  const givenBrowser = definedFields(partial?.browser);
  return {
    ...DEFAULT_SESSION_POOL_CONFIG,
    ...given,
    blockResources: [
      ...(given.blockResources ?? DEFAULT_SESSION_POOL_CONFIG.blockResources ?? []),
    ],
    // Full defaults for every field; `mode`/`engine` values are validated by the
    // connector at acquire time (a pool factory cannot return a Result).
    browser: {
      ...DEFAULT_BROWSER_CONFIG,
      headers: {},
      routes: [],
      ...givenBrowser,
      ...(givenBrowser.headers ? { headers: { ...givenBrowser.headers } } : {}),
      ...(givenBrowser.routes ? { routes: [...givenBrowser.routes] } : {}),
    },
  };
}

export function resolveWorkflowOptions(partial: Partial<WorkflowOptions>): WorkflowOptions {
  return {
    ...DEFAULT_WORKFLOW_OPTIONS,
    ...definedFields(partial),
  };
}
