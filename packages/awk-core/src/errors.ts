/**
 * @awk/core — unified errors & Result type.
 * Single source of truth for error codes across all AWK packages.
 */

export type AwkErrorCode =
  // 网络/传输
  | 'NETWORK_ERROR'
  | 'DNS_ERROR'
  | 'TIMEOUT'
  | 'TLS_ERROR'
  | 'CONNECTION_REFUSED'
  // 安全拦截
  | 'SSRF_BLOCKED'
  | 'REDIRECT_BLOCKED'
  | 'SCHEME_BLOCKED'
  | 'DOMAIN_BLOCKED'
  | 'SIZE_LIMIT_EXCEEDED'
  | 'DECOMPRESSION_BOMB'
  | 'CONTENT_TYPE_BLOCKED'
  | 'PROMPT_INJECTION_DETECTED'
  | 'SANITIZATION_FAILED'
  // 反爬/风控
  | 'RATE_LIMITED'
  | 'FORBIDDEN'
  /** 4xx "the resource is not there" (404/410) — distinct from a bad request. */
  | 'NOT_FOUND'
  | 'CAPTCHA_DETECTED'
  | 'BOT_DETECTED'
  | 'PROXY_EXHAUSTED'
  // 搜索
  | 'BACKEND_ERROR'
  | 'ALL_BACKENDS_FAILED'
  | 'INVALID_QUERY'
  | 'QUOTA_EXCEEDED'
  // 提取
  | 'EXTRACTION_FAILED'
  | 'UNSUPPORTED_CONTENT_TYPE'
  | 'EMPTY_CONTENT'
  | 'RENDER_FAILED'
  // 脚本
  | 'SCRIPT_ERROR'
  | 'SCRIPT_TIMEOUT'
  | 'SELECTOR_NOT_FOUND'
  | 'NAVIGATION_FAILED'
  | 'MODEL_ERROR'
  | 'WORKFLOW_ABORTED'
  /**
   * A browser that AWK did *not* launch (CDP console / Playwright server in
   * WSL2) could not be reached, or the connection dropped mid-run. Distinct
   * from SCRIPT_ERROR because the script did nothing wrong: reconnecting (or
   * restarting the remote endpoint) is the fix, so it is retryable.
   */
  | 'BROWSER_DISCONNECTED'
  // 通用
  | 'INVALID_ARGUMENT'
  | 'NOT_IMPLEMENTED'
  | 'INTERNAL_ERROR'
  | 'CANCELLED';

export interface AwkError {
  code: AwkErrorCode;
  message: string;
  /** 是否可重试 (退避/换组合可能有帮助) */
  retryable: boolean;
  /** 建议退避毫秒数 */
  retryAfterMs?: number;
  /** 结构化上下文，用于日志与调试 */
  details?: Record<string, unknown>;
  /** 原始错误 */
  cause?: unknown;
}

export type AwkResult<T, E = AwkError> =
  | { ok: true; value: T }
  | { ok: false; error: E };

/** HTTP 状态码 → 错误码 的默认映射 */
const STATUS_TO_CODE: Record<number, AwkErrorCode> = {
  400: 'INVALID_ARGUMENT',
  401: 'FORBIDDEN',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  410: 'NOT_FOUND',
  429: 'RATE_LIMITED',
  500: 'BACKEND_ERROR',
  502: 'BACKEND_ERROR',
  503: 'RATE_LIMITED',
  504: 'TIMEOUT',
};

/** 哪些错误码默认可重试 */
const RETRYABLE_CODES: ReadonlySet<AwkErrorCode> = new Set([
  'NETWORK_ERROR',
  'DNS_ERROR',
  'TIMEOUT',
  'TLS_ERROR',
  'CONNECTION_REFUSED',
  'RATE_LIMITED',
  'PROXY_EXHAUSTED',
  'BACKEND_ERROR',
  // A remote browser endpoint is usually restartable (WSL2 restart, console
  // relaunch), so a bounded reconnect is worth attempting.
  'BROWSER_DISCONNECTED',
]);

export function ok<T>(value: T): AwkResult<T> {
  return { ok: true, value };
}

export function err(code: AwkErrorCode, message: string, opts: Partial<Omit<AwkError, 'code' | 'message'>> = {}): AwkResult<never> {
  // `opts` is a caller-supplied bag of *extra* fields. Spreading it after
  // `code`/`message` let a runtime object forge the envelope: an `opts` that
  // happened to carry `code`/`message` keys replaced the real ones, so an
  // INVALID_ARGUMENT error could be reported as SSRF_BLOCKED. Copy the bag
  // without those two keys and assign them last, so the envelope always
  // describes the error the caller actually raised.
  const extra: Record<string, unknown> = { ...(opts as Record<string, unknown>) };
  delete extra['code'];
  delete extra['message'];
  return {
    ok: false,
    error: {
      ...extra,
      code,
      message,
      retryable: (extra['retryable'] as boolean | undefined) ?? RETRYABLE_CODES.has(code),
    },
  };
}

/**
 * Copy an error into a *plain* envelope.
 *
 * Node builds TLS and crypto errors with `code` enumerable and `message`
 * **non-enumerable**. Such an error satisfies {@link isAwkError} (it carries both
 * keys), so it used to be returned unchanged - and the next caller that rebuilt
 * the envelope (`{ ...awkErr, details: { url } }` is the common shape) silently
 * dropped the message and the retry hint. The operator then read "AWK returned a
 * failure without a message" where the error actually said "self-signed
 * certificate; if the root CA is installed locally, ...". Normalising here keeps
 * every field that matters across a spread.
 */
function normalizeError(error: AwkError): AwkError {
  return {
    code: error.code,
    message: error.message,
    retryable: error.retryable ?? RETRYABLE_CODES.has(error.code),
    ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    ...(error.details !== undefined ? { details: error.details } : {}),
    ...(error.cause !== undefined ? { cause: error.cause } : {}),
  };
}

/** 把任意抛出的值规范化为 AwkError */
export function toAwkError(e: unknown, fallback: AwkErrorCode = 'INTERNAL_ERROR'): AwkError {
  if (isAwkError(e)) return normalizeError(e);
  // A thrown error can already know what it is: `withTimeout` tags its rejections
  // with `awkCode`, and so does anything that can name the failure class better
  // than a message regex can. Honour the tag instead of guessing from the text -
  // otherwise a configuration mistake classified as INVALID_ARGUMENT here came out
  // as INTERNAL_ERROR, which tells the operator to look in the wrong place.
  const tagged =
    typeof e === 'object' && e !== null ? (e as { awkCode?: unknown }).awkCode : undefined;
  if (typeof tagged === 'string' && tagged !== '') {
    const code = tagged as AwkErrorCode;
    return {
      code,
      message: e instanceof Error ? e.message : String(e),
      retryable: RETRYABLE_CODES.has(code),
      cause: e,
    };
  }
  if (e instanceof Error) {
    const message = e.message;
    if (e.name === 'AbortError' || /abort/i.test(message)) {
      return { code: 'CANCELLED', message, retryable: false, cause: e };
    }
    if (e.name === 'TimeoutError' || /timeout|etimedout/i.test(message)) {
      return { code: 'TIMEOUT', message, retryable: true, cause: e };
    }
    if (e.name === 'TypeError' && /fetch|network/i.test(message)) {
      return { code: 'NETWORK_ERROR', message, retryable: true, cause: e };
    }
    const statusMatch = /(?:status[ =:]?|code[ =:]?)(\d{3})/i.exec(message);
    if (statusMatch) {
      const status = Number(statusMatch[1]);
      const code = STATUS_TO_CODE[status] ?? fallback;
      return { code, message, retryable: RETRYABLE_CODES.has(code), details: { status }, cause: e };
    }
    if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(message)) {
      return { code: 'DNS_ERROR', message, retryable: true, cause: e };
    }
    if (/ECONNREFUSED/i.test(message)) {
      return { code: 'CONNECTION_REFUSED', message, retryable: true, cause: e };
    }
    if (/ECONNRESET|EPIPE|socket hang up/i.test(message)) {
      return { code: 'NETWORK_ERROR', message, retryable: true, cause: e };
    }
    return { code: fallback, message, retryable: RETRYABLE_CODES.has(fallback), cause: e };
  }
  if (typeof e === 'object' && e !== null && 'code' in e) {
    const anyErr = e as { code?: unknown; message?: unknown };
    if (typeof anyErr.code === 'string' && typeof anyErr.message === 'string') {
      return {
        code: (STATUS_TO_CODE[Number(anyErr.code)] ?? fallback),
        message: anyErr.message,
        retryable: RETRYABLE_CODES.has(fallback),
        cause: e,
      };
    }
  }
  return { code: fallback, message: String(e), retryable: RETRYABLE_CODES.has(fallback), cause: e };
}

export function isAwkError(v: unknown): v is AwkError {
  return (
    typeof v === 'object' &&
    v !== null &&
    // Our envelopes are plain objects; a caught `Error` that happens to carry
    // `code`/`message` (every Node system error does, and TLS errors hide
    // `message` behind a non-enumerable property) is NOT one of ours. Treating it
    // as one skipped the name/message classification below and dropped the cause
    // chain - see the note on `normalizeError`.
    !(v instanceof Error) &&
    'code' in v &&
    'message' in v &&
    typeof (v as AwkError).code === 'string' &&
    typeof (v as AwkError).message === 'string'
  );
}

/** 断言 Result 为错误时取回 AwkError（不抛） */
export function unwrapError(r: AwkResult<unknown>): AwkError | null {
  return r.ok ? null : r.error;
}
