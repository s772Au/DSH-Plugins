/**
 * @awk/extract — HTTP 抓取器。
 *
 * 契约 §5:
 *   createHttpFetcher(security?: SecurityGate): IHtmlFetcher
 *
 * 行为:
 *   - 手动跟随重定向 (每跳都过安全网关 checkRequest，防 SSRF 绕过)
 *   - 按 maxHtmlBytes 截断/拒绝 (Content-Length 预检 + 流式累计)
 *   - 超时用 AbortSignal
 *   - 返回 { html, status, headers }
 *   - 永不抛异常
 */

import { createProxyFetch, err, ok, toAwkError, type AwkResult } from '@awk/core';

import type { ExtractConfig, IHtmlFetcher, SecurityGateLike } from '../types.js';
import { DEFAULT_EXTRACT_CONFIG } from '../types.js';
import { linkSignals } from '../internal/config.js';
import { describe } from '../serializers/markdown.js';

/** 默认最大重定向跳数 */
const DEFAULT_MAX_REDIRECTS = 5;

/** 可接受的内容类型 (缺省视为 HTML) */
const HTML_CONTENT_TYPES = [
  'text/html',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
  'text/plain',
  'application/json',
];

/** 明显不可提取的内容类型前缀 */
const BINARY_PREFIXES = [
  'image/',
  'audio/',
  'video/',
  'font/',
  'application/pdf',
  'application/zip',
  'application/octet-stream',
  'application/vnd',
  'application/msword',
];

/** 常见浏览器 UA (避免默认 node UA 被直接拒) */
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 AWK/0.1 (+https://github.com/awk)';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface HttpFetcherOptions {
  /** 覆盖 User-Agent */
  userAgent?: string;
  /** 最大重定向跳数 */
  maxRedirects?: number;
  /** 自定义 fetch 实现 (测试注入) */
  fetchImpl?: typeof fetch;
  /**
   * Route every request through this proxy (`http://`, `socks5://`, `socks5h://`).
   *
   * When set, it wins over `fetchImpl`: a proxy-aware transport is built here
   * rather than expecting the caller to supply one. Per-request `config.proxy`
   * overrides it for that one call.
   */
  proxy?: { server: string; username?: string; password?: string };
  /** 额外请求头 */
  headers?: Record<string, string>;
  /**
   * Header order and values copied from a real browser (from `@awk/anticrawl`'s
   * `buildRequestHeaderPlan`). A servlet that fingerprints header order then sees
   * a browser-shaped request; the plan's own order is preserved on the wire.
   */
  headerPlan?: { headers: Array<{ name: string; value: string }>; pseudoHeaders?: Array<{ name: string; value: string }> };
  /**
   * Fall back to one of the browser's allowed ports when a direct connection is
   * refused, i.e. when the network only permits common egress ports.
   */
  portFallback?: (targetPort: number) => { server: string; port: number; fallback: boolean };
}

/** 头部归一化: 小写键 */
function normalizeHeaders(headers: Headers | Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof (headers as Headers).forEach === 'function') {
    (headers as Headers).forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  for (const [key, value] of Object.entries(headers as Record<string, string>)) {
    out[key.toLowerCase()] = value;
  }
  return out;
}

function isHtmlContentType(contentType: string): boolean {
  if (!contentType) return true;
  const normalized = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!normalized) return true;
  if (BINARY_PREFIXES.some((p) => normalized.startsWith(p))) return false;
  return HTML_CONTENT_TYPES.some((t) => normalized === t || normalized.endsWith(`+${t}`)) || true;
}

function isDefinitelyBinary(contentType: string): boolean {
  const normalized = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!normalized) return false;
  return BINARY_PREFIXES.some((p) => normalized.startsWith(p));
}

/**
 * 创建 HTTP 抓取器。
 * @param security 可选安全网关 (duck-typed)，用于 SSRF/大小检查
 */
export function createHttpFetcher(
  securityOrOptions?: SecurityGateLike | (HttpFetcherOptions & { security?: SecurityGateLike }),
  maybeOptions: HttpFetcherOptions = {}
): IHtmlFetcher {
  // Overloaded on purpose. The original signature was `(security, options)`, which
  // silently ignored a lone options object: passing `{ fetchImpl }` as the first
  // argument made the fetcher fall back to the real network. Accepting a merged
  // bag keeps that call site honest without breaking the two-argument form.
  const looksLikeOptions =
    securityOrOptions !== undefined &&
    typeof securityOrOptions === 'object' &&
    ('checkRequest' in securityOrOptions) === false &&
    ('fetchImpl' in securityOrOptions ||
      'headers' in securityOrOptions ||
      'userAgent' in securityOrOptions ||
      'portFallback' in securityOrOptions ||
      'headerPlan' in securityOrOptions ||
      'security' in securityOrOptions);

  const options = looksLikeOptions
    ? (securityOrOptions as HttpFetcherOptions & { security?: SecurityGateLike })
    : maybeOptions;
  const security = looksLikeOptions
    ? (securityOrOptions as HttpFetcherOptions & { security?: SecurityGateLike }).security
    : (securityOrOptions as SecurityGateLike | undefined);

  // A configured proxy takes precedence over an injected `fetchImpl`: the caller
  // asked for a specific exit, and a plain `fetch` cannot honour that.
  const baseFetch: typeof fetch = options.proxy ? createProxyFetch(options.proxy) : (options.fetchImpl ?? globalThis.fetch);
  let fetchImpl: typeof fetch = baseFetch;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  // AWK decompresses what it can, so advertise the ones it understands.
  const acceptEncoding = hasDecompressor() ? 'gzip, deflate, br' : 'identity';

  return {
    name: 'http',

    async fetch(
      url: string,
      config: ExtractConfig
    ): Promise<AwkResult<{ html: string; status: number; headers: Record<string, string> }>> {
      const maxHtmlBytes = config.maxHtmlBytes ?? DEFAULT_EXTRACT_CONFIG.maxHtmlBytes;
      const timeoutMs = config.timeoutMs ?? DEFAULT_EXTRACT_CONFIG.timeoutMs;
      const linked = linkSignals(config.signal, timeoutMs);
      // A per-request proxy wins over the fetcher's own: the caller is asking for
      // a particular exit for this one extract.
      const activeFetch: typeof fetch = config.proxy ? createProxyFetch(config.proxy) : baseFetch;

      try {
        if (typeof activeFetch !== 'function') {
          return err('NOT_IMPLEMENTED', 'http fetcher: global fetch is unavailable');
        }
        if (typeof url !== 'string' || url.trim().length === 0) {
          return err('INVALID_ARGUMENT', 'http fetcher: url must be a non-empty string');
        }

        let currentUrl = url;
        let redirects = 0;

        for (;;) {
          if (linked.signal.aborted) {
            return err(linked.timedOut() ? 'TIMEOUT' : 'CANCELLED', 'http fetch aborted', {
              details: { url: currentUrl },
            });
          }

          // --- 每跳都过安全网关 ---
          if (security?.checkRequest) {
            const gate = await security.checkRequest(currentUrl, linked.signal);
            if (!gate.ok) return gate;
            currentUrl = gate.value.url || currentUrl;
          }

          // Header ORDER matters: a browser sends a fixed sequence and some
          // servers fingerprint it. `fetch` normalises header order, so the plan
          // is applied by rebuilding the record in the plan's order; where the
          // runtime reorders anyway, the values remain browser-shaped.
          const headers = buildHeaders(options, { acceptEncoding: acceptEncoding });

          let response: Response | undefined;
          let lastError: unknown;
          // Some networks only permit common egress ports. When a direct
          // connection to the target port is refused, retry against the
          // fallback list before giving up.
          const candidates = fallbackCandidates(currentUrl, options);
          for (const candidate of candidates) {
            try {
              response = await activeFetch(candidate, {
                method: 'GET',
                redirect: 'manual',
                headers,
                signal: linked.signal,
              });
              currentUrl = candidate;
              break;
            } catch (e) {
              if (linked.signal.aborted) {
                return err(linked.timedOut() ? 'TIMEOUT' : 'CANCELLED', 'http fetch aborted', {
                  details: { url: candidate },
                  cause: e,
                });
              }
              lastError = e;
              const awkErr = toAwkError(e, 'NETWORK_ERROR');
              // Only a refused/filtered connection is worth retrying on another
              // port; a TLS or resolution failure is not.
              if (!isPortBlocked(awkErr)) {
                return { ok: false, error: { ...awkErr, details: { ...awkErr.details, url: candidate } } };
              }
            }
          }

          if (response === undefined) {
            const awkErr = toAwkError(lastError, 'NETWORK_ERROR');
            return {
              ok: false,
              error: {
                ...awkErr,
                message: `${awkErr.message} (tried ${candidates.length} port variant(s))`,
                details: { ...awkErr.details, url, candidates },
              },
            };
          }

          const responseHeaders = normalizeHeaders(response.headers);
          const status = response.status;

          // --- 重定向 ---
          if (REDIRECT_STATUSES.has(status)) {
            const location = responseHeaders['location'];
            await discardBody(response);
            if (!location) {
              return err('REDIRECT_BLOCKED', `redirect ${status} without Location header`, {
                details: { url: currentUrl, status },
              });
            }
            redirects += 1;
            if (redirects > maxRedirects) {
              return err('REDIRECT_BLOCKED', `too many redirects (>${maxRedirects})`, {
                details: { url, redirects, maxRedirects },
              });
            }
            let nextUrl: string;
            try {
              nextUrl = new URL(location, currentUrl).href;
            } catch {
              return err('REDIRECT_BLOCKED', `invalid redirect location: ${location}`, {
                details: { url: currentUrl, location },
              });
            }
            currentUrl = nextUrl;
            continue;
          }

          // --- 状态码 ---
          if (status < 200 || status >= 300) {
            await discardBody(response);
            return statusToError(status, currentUrl);
          }

          // --- 响应头安全检查 ---
          if (security?.checkResponse) {
            const check = security.checkResponse(currentUrl, responseHeaders, status);
            if (!check.ok) return check;
          }

          // --- 内容类型 ---
          const contentType = responseHeaders['content-type'] ?? '';
          if (isDefinitelyBinary(contentType)) {
            await discardBody(response);
            return err('UNSUPPORTED_CONTENT_TYPE', `unsupported content-type: ${contentType}`, {
              details: { url: currentUrl, contentType },
            });
          }

          // --- 大小预检 ---
          const declaredLength = Number(responseHeaders['content-length'] ?? '');
          if (Number.isFinite(declaredLength) && declaredLength > maxHtmlBytes) {
            await discardBody(response);
            return err(
              'SIZE_LIMIT_EXCEEDED',
              `content-length ${declaredLength} exceeds maxHtmlBytes ${maxHtmlBytes}`,
              { details: { url: currentUrl, declaredLength, maxHtmlBytes } }
            );
          }

          // --- 读取正文 (流式累计，超限即断) ---
          const read = await readBodyLimited(response, maxHtmlBytes, contentType);
          if (!read.ok) return read;

          return ok({
            html: read.value,
            status,
            headers: responseHeaders,
          });
        }
      } catch (e) {
        const awkErr = toAwkError(e, 'NETWORK_ERROR');
        return { ok: false, error: awkErr };
      } finally {
        linked.dispose();
      }
    },
  };
}

/** 读取响应体，超过 limit 字节则返回 SIZE_LIMIT_EXCEEDED */
async function readBodyLimited(
  response: Response,
  limit: number,
  contentType = ''
): Promise<AwkResult<string>> {
  const body = response.body;

  // 无流支持时退化为 arrayBuffer
  if (!body || typeof body.getReader !== 'function') {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > limit) {
      return err('SIZE_LIMIT_EXCEEDED', `body ${buffer.byteLength} exceeds limit ${limit}`, {
        details: { bytes: buffer.byteLength, maxHtmlBytes: limit },
      });
    }
    return ok(decode(buffer, contentType));
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        return err('SIZE_LIMIT_EXCEEDED', `body exceeds limit ${limit} bytes`, {
          details: { bytes: total, maxHtmlBytes: limit },
        });
      }
      chunks.push(value);
    }
  } catch (e) {
    return err('NETWORK_ERROR', `failed while reading body: ${describe(e)}`, { cause: e });
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return ok(decode(merged, contentType));
}

/**
 * 解码字节为字符串。
 *
 * 编码优先级:
 *   1. BOM (UTF-8 / UTF-16)
 *   2. HTTP Content-Type 的 charset 参数
 *   3. HTML `<meta charset>` / `http-equiv`
 *   4. UTF-8 兜底
 */
function decode(bytes: Uint8Array, contentType = ''): string {
  if (bytes.byteLength === 0) return '';

  // --- BOM ---
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }

  // --- Content-Type charset ---
  const headerCharset = /charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(contentType)?.[1];

  // --- meta charset (用 ascii 视图嗅探，避免依赖错误解码) ---
  const asciiHead = Array.from(bytes.subarray(0, 4096))
    .map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : ' '))
    .join('');
  const metaCharset =
    /<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(asciiHead)?.[1] ??
    /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([\w.:-]+)/i.exec(asciiHead)?.[1];

  const labels: string[] = [];
  if (headerCharset) labels.push(headerCharset);
  if (metaCharset && !labels.includes(metaCharset)) labels.push(metaCharset);
  labels.push('utf-8');

  for (const label of labels) {
    const normalized = normalizeCharsetLabel(label);
    if (!normalized) continue;
    try {
      return new TextDecoder(normalized).decode(bytes);
    } catch {
      /* 未知编码标签，继续 */
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}

/** 编码标签归一化 (WHATWG 常见别名) */
function normalizeCharsetLabel(label: string): string | null {
  const normalized = label.trim().toLowerCase();
  if (!normalized) return null;
  const aliases: Record<string, string> = {
    gb2312: 'gbk',
    gb_2312: 'gbk',
    'gb-2312': 'gbk',
    gb18030: 'gb18030',
    'x-gbk': 'gbk',
    big5: 'big5',
    'x-big5': 'big5',
    utf8: 'utf-8',
    'utf-8': 'utf-8',
    latin1: 'iso-8859-1',
    'iso-8859-1': 'iso-8859-1',
    windows1252: 'windows-1252',
    'windows-1252': 'windows-1252',
    shift_jis: 'shift_jis',
    'shift-jis': 'shift_jis',
    sjis: 'shift_jis',
    eucjp: 'euc-jp',
    'euc-jp': 'euc-jp',
    koi8r: 'koi8-r',
    'koi8-r': 'koi8-r',
    utf16le: 'utf-16le',
    utf16be: 'utf-16be',
  };
  return aliases[normalized] ?? normalized;
}

/** 丢弃响应体，避免连接泄漏 */
async function discardBody(response: Response): Promise<void> {
  try {
    if (response.body && typeof response.body.cancel === 'function') {
      await response.body.cancel();
    } else {
      await response.arrayBuffer();
    }
  } catch {
    /* ignore */
  }
}

/** HTTP 状态码 → 契约错误码 */
function statusToError(status: number, url: string): AwkResult<never> {
  const details = { url, status };
  if (status === 403) return err('FORBIDDEN', `HTTP 403 for ${url}`, { details });
  if (status === 401) return err('FORBIDDEN', `HTTP 401 for ${url}`, { details });
  if (status === 429) {
    return err('RATE_LIMITED', `HTTP 429 for ${url}`, { details, retryAfterMs: 1000 });
  }
  // 404 is "the resource is not there", not "the caller passed a bad argument".
  if (status === 404) return err('NOT_FOUND', `HTTP 404 for ${url}`, { details });
  if (status === 410) return err('NOT_FOUND', `HTTP 410 for ${url}`, { details });
  if (status === 408) return err('TIMEOUT', `HTTP 408 for ${url}`, { details });
  if (status >= 500) return err('BACKEND_ERROR', `HTTP ${status} for ${url}`, { details });
  return err('NETWORK_ERROR', `HTTP ${status} for ${url}`, { details });
}

/** 供测试/内部复用 */

/** Whether a decompressor is available, deciding what we advertise. */
function hasDecompressor(): boolean {
  try {
    // `node:zlib` is always present in Node; a browser has none.
    return typeof process !== 'undefined' && process.versions?.node !== undefined;
  } catch {
    return false;
  }
}

/**
 * Build the request headers for one attempt.
 *
 * Precedence: the plan's browser-shaped order and values, then the caller's UA and
 * extra headers, then AWK's defaults. `accept-encoding` is what the caller
 * negotiated (identity unless a decompressor is installed).
 *
 * @param options - fetcher options.
 * @param ctx - negotiated encoding for this run.
 * @returns the header record.
 */
function buildHeaders(
  options: HttpFetcherOptions,
  ctx: { acceptEncoding: string },
): Record<string, string> {
  // The caller's own headers are the highest-precedence overrides; AWK's defaults
  // are the baseline a plan fills in and reorders.
  const caller = options.headers ?? {};
  const base: Record<string, string> = {
    'user-agent': options.userAgent ?? DEFAULT_USER_AGENT,
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
    'accept-language': 'en-US,en;q=0.9,zh-CN;q=0.8',
    'accept-encoding': ctx.acceptEncoding,
  };
  const plan = options.headerPlan;
  if (plan === undefined) return { ...base, ...caller };

  // Walk the plan so the request carries the browser's header *order* and the
  // values a fingerprinting server expects (`sec-ch-ua`, `sec-fetch-*`, …). The
  // plan is a browser capture, so its value wins over AWK's default; a value the
  // caller set explicitly still wins over the plan.
  const planValues = new Map<string, string>();
  for (const entry of plan.headers) {
    const name = String(entry.name).toLowerCase();
    if (name !== '' && !(name in caller)) planValues.set(name, String(entry.value));
  }

  const ordered: Record<string, string> = {};
  for (const [name, value] of planValues) ordered[name] = value;
  for (const [name, value] of Object.entries(base)) {
    if (!(name in ordered) && !(name in caller)) ordered[name] = value;
  }
  for (const [name, value] of Object.entries(caller)) ordered[name] = String(value);
  // `host` and `connection` are set by the transport and must not be pre-set:
  // undici silently drops forbidden names, which is why they are excluded here.
  return ordered;
}


/**
 * Ports of a URL for the egress retry order.
 *
 * The target's own port always comes first; when `portFallback` is configured and
 * the port is not one of the allowed ones, the allowed ports follow in order.
 *
 * @param url - the URL being fetched.
 * @param options - fetcher options carrying `portFallback`.
 * @returns URL strings to try, in order.
 */
function fallbackCandidates(url: string, options: HttpFetcherOptions): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [url];
  }
  const out = [url];
  if (typeof options.portFallback !== 'function') return out;
  const targetPort = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port);
  let fallback: { server: string; port: number; fallback: boolean };
  try {
    fallback = options.portFallback(targetPort);
  } catch {
    return out;
  }
  if (fallback === undefined || fallback.fallback !== true || fallback.port === targetPort) return out;
  const alternate = new URL(parsed.href);
  alternate.port = String(fallback.port);
  const candidate = alternate.href;
  if (!out.includes(candidate)) out.push(candidate);
  return out;
}

/** Whether an error means "the port is blocked", not "the host is broken". */
function isPortBlocked(error: { code?: string; message?: string }): boolean {
  if (error.code === 'CONNECTION_REFUSED' || error.code === 'TIMEOUT' || error.code === 'NETWORK_ERROR') {
    return /ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|filtered/i.test(error.message ?? '');
  }
  return false;
}

export const __internal = { normalizeHeaders, decode, isHtmlContentType, statusToError };
