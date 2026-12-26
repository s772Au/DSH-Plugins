/**
 * @awk/extract — 内部: 配置归一化。
 */

import {
  DEFAULT_EXTRACT_CONFIG,
  type ExtractConfig,
  type OutputFormat,
  type RenderStrategy,
  type SecurityGateLike,
  type WaitUntilState,
} from '../types.js';

const RENDER_STRATEGIES: readonly RenderStrategy[] = ['auto', 'static', 'spa', 'none'];
const WAIT_UNTIL: readonly WaitUntilState[] = ['load', 'domcontentloaded', 'networkidle'];
const FORMATS: readonly OutputFormat[] = ['markdown', 'text', 'json', 'html'];
const EXTRACTORS = ['readability', 'linkedom', 'auto'] as const;

/** 已解析并补齐默认值的配置 */
export interface ResolvedConfig {
  render: RenderStrategy;
  waitUntil: WaitUntilState;
  waitForSelectors: string[];
  scrollToBottom: boolean;
  extractor: (typeof EXTRACTORS)[number];
  formats: OutputFormat[];
  maxHtmlBytes: number;
  timeoutMs: number;
  generateSummary: boolean;
  extractMetadata: boolean;
  includeLinks: boolean;
  includeImages: boolean;
  signal?: AbortSignal;
  securityGate?: SecurityGateLike;
}

function pick<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T
): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/** 归一化配置；未知字段被忽略，非法字段回落到默认值。 */
export function resolveConfig(config?: Partial<ExtractConfig>): ResolvedConfig {
  const c = config ?? {};
  const selectors = Array.isArray(c.waitForSelectors)
    ? c.waitForSelectors.filter((s): s is string => typeof s === 'string' && s.length > 0)
    : [];
  const formats = Array.isArray(c.formats)
    ? (c.formats.filter(
        (f): f is OutputFormat => (FORMATS as readonly string[]).includes(String(f))
      ) as OutputFormat[])
    : [];
  return {
    render: pick(c.render, RENDER_STRATEGIES, DEFAULT_EXTRACT_CONFIG.render),
    waitUntil: pick(c.waitUntil, WAIT_UNTIL, DEFAULT_EXTRACT_CONFIG.waitUntil),
    waitForSelectors: selectors,
    scrollToBottom: c.scrollToBottom === true,
    extractor: pick(c.extractor, EXTRACTORS, DEFAULT_EXTRACT_CONFIG.extractor),
    formats: formats.length > 0 ? formats : [...DEFAULT_EXTRACT_CONFIG.formats],
    maxHtmlBytes: positiveInt(c.maxHtmlBytes, DEFAULT_EXTRACT_CONFIG.maxHtmlBytes),
    timeoutMs: positiveInt(c.timeoutMs, DEFAULT_EXTRACT_CONFIG.timeoutMs),
    generateSummary: c.generateSummary === true,
    extractMetadata: c.extractMetadata !== false,
    includeLinks: c.includeLinks === true,
    includeImages: c.includeImages !== false,
    ...(c.signal ? { signal: c.signal } : {}),
    ...(c.securityGate ? { securityGate: c.securityGate } : {}),
  };
}

/** 组合父级取消信号与超时，返回 { signal, dispose, timedOut }。 */
export function linkSignals(
  parent: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; dispose: () => void; timedOut: () => boolean } {
  const controller = new AbortController();
  let didTimeout = false;
  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort(new Error(`timeout after ${timeoutMs}ms`));
  }, timeoutMs);
  // Node 定时器不应阻止进程退出 (单测/CLI 友好)
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    (timer as { unref: () => void }).unref();
  }
  const onAbort = (): void => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) controller.abort(parent.reason);
    else parent.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onAbort);
    },
    timedOut: () => didTimeout,
  };
}

/** 超时优先的错误码解析 */
export function abortErrorCode(
  signal: AbortSignal | undefined,
  timedOut: boolean
): 'TIMEOUT' | 'CANCELLED' {
  if (timedOut) return 'TIMEOUT';
  if (signal?.aborted) return 'CANCELLED';
  return 'CANCELLED';
}
