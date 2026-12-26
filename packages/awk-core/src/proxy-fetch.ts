/**
 * @awk/core — proxy-aware `fetch`.
 *
 * Node's built-in `fetch` ignores proxy environment variables and accepts a
 * `dispatcher` that this package deliberately does not depend on (`undici` is
 * bundled inside Node but not exported, and adding it would grow the dependency
 * surface for one feature). So AWK dials the proxy itself and speaks HTTP over
 * the tunnel it opens.
 *
 * Two transports are supported, matching what FlClash / mihomo expose on their
 * mixed port:
 *
 *   - `http://host:port`      — RFC 7231 `CONNECT`, then the request runs over
 *     the tunnelled socket (TLS added for `https:` targets).
 *   - `socks5://host:port`    — RFC 1928 CONNECT with optional RFC 1929
 *     username/password authentication. `socks5h` is accepted as an alias; DNS
 *     is resolved by the proxy in both cases, which is what a foreign exit wants.
 *
 * The returned function is `fetch`-shaped: it resolves to a response object with
 * `status`, `headers`, `body`, and `arrayBuffer()`. The body is buffered eagerly
 * — callers already enforce `maxHtmlBytes`, so the streaming it would give up is
 * not available to them anyway, and buffering keeps `body` and `arrayBuffer()`
 * both usable from the same response. Because it is buffered, the read is
 * bounded: raw bytes stop at {@link MAX_RAW_BODY_BYTES} and decompression at
 * {@link decompressionLimit}, so a hostile or runaway response fails with an
 * `AwkError` instead of exhausting the host heap.
 */

import { createConnection, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { brotliDecompressSync, gunzipSync, inflateSync, inflateRawSync } from 'node:zlib';

/** A proxy endpoint, in the same shape the browser integrations accept. */
export interface ProxyEndpoint {
  /** `http://host:port`, `socks5://host:port`, or `socks5h://host:port`. */
  server: string;
  username?: string;
  password?: string;
}

/** The subset of `Response` that AWK's fetchers and backends read. */
export interface ProxyResponse {
  status: number;
  headers: Record<string, string>;
  ok: boolean;
  url: string;
  body: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

type ProxyScheme = 'http' | 'socks5';

interface ParsedEndpoint {
  scheme: ProxyScheme;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

/**
 * A configuration mistake: the operator can fix it, so it is INVALID_ARGUMENT.
 *
 * Tagging matters: without the tag the caller's classifier only sees a message,
 * so "the endpoint is a typo" surfaced as INTERNAL_ERROR ("createPipeline
 * failed: …") - a code that points at our bug instead of at their settings.
 */
function configError(message: string): Error {
  const error = new Error(message);
  (error as Error & { awkCode?: string }).awkCode = 'INVALID_ARGUMENT';
  return error;
}

/** Parse a proxy endpoint, rejecting anything that cannot be dialled. */
export function parseProxyEndpoint(endpoint: ProxyEndpoint): ParsedEndpoint {
  const raw = String(endpoint.server ?? '').trim();
  if (raw === '') throw configError('proxy server must be a non-empty URL');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw configError(`proxy server is not a valid URL: ${raw}`);
  }
  const scheme = parsed.protocol.replace(':', '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'socks5' && scheme !== 'socks5h') {
    throw configError(`unsupported proxy scheme "${scheme}"; use http, socks5, or socks5h`);
  }
  const username = endpoint.username ?? decodeURIComponent(parsed.username);
  const password = endpoint.password ?? decodeURIComponent(parsed.password);
  // Both halves or neither. The transports only authenticate when a full pair is
  // present, so a lone username (a typo, or a settings save that cleared the
  // password field) used to connect anonymously and be refused with a bare
  // "407 Proxy Authentication Required" - an exit's complaint, not a description
  // of the mistake. Say what is actually wrong.
  if (Boolean(username) !== Boolean(password)) {
    throw configError(
      `proxy credentials are incomplete: ${username ? 'username without password' : 'password without username'}; configure both or neither`,
    );
  }
  return {
    scheme: scheme === 'http' ? 'http' : 'socks5',
    host: parsed.hostname,
    port: parsed.port === '' ? (scheme === 'http' ? 80 : 1080) : Number(parsed.port),
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}

/** Open a raw socket to the proxy, honouring a timeout. */
function dial(proxy: ParsedEndpoint, timeoutMs: number, signal?: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('proxy dial aborted'));
      return;
    }
    const socket = createConnection({ host: proxy.host, port: proxy.port });
    const cleanup = () => {
      socket.removeAllListeners();
      socket.destroy();
    };
    const onAbort = () => {
      cleanup();
      reject(new Error('proxy dial aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      socket.setTimeout(0);
      signal?.removeEventListener('abort', onAbort);
      socket.removeAllListeners();
      socket.on('error', () => cleanup());
      resolve(socket);
    });
    socket.once('error', (error) => {
      signal?.removeEventListener('abort', onAbort);
      cleanup();
      reject(error);
    });
    socket.once('timeout', () => {
      signal?.removeEventListener('abort', onAbort);
      cleanup();
      reject(new Error(`proxy dial timed out after ${timeoutMs}ms`));
    });
  });
}

interface HeadReply {
  head: Buffer;
  /** Bytes that arrived after the handshake reply (e.g. start of a TLS hello). */
  leftover: Buffer;
}

/** Upper bound for a proxy handshake head; an endless drip cannot grow the heap. */
const MAX_HANDSHAKE_BYTES = 64 * 1024;

/**
 * Read from `socket` until `predicate(buf)` says the reply is complete.
 *
 * The paused socket is returned together with any bytes that followed the
 * handshake reply: callers unshift those bytes and resume before the next
 * phase (TLS or the tunneled origin request), so an eagerly-sent server hello
 * is never lost.
 */
function readUntil(
  socket: Socket,
  predicate: (buf: Buffer) => number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<HeadReply> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.allocUnsafe(0);
    let length = 0;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      socket.setTimeout(0);
      signal?.removeEventListener('abort', onAbort);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('timeout', onTimeout);
      socket.off('end', onEnd);
      fn();
    };
    const onData = (chunk: Buffer | string) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'latin1') : chunk;
      // Grow geometrically instead of rebuilding the whole header for every
      // tiny chunk (a proxy may drip-feed one byte at a time). The predicate
      // sees an exact-length view of the used region.
      const needed = length + bytes.length;
      if (needed > buffer.length) {
        const next = Buffer.allocUnsafe(Math.max(needed, buffer.length * 2, 256));
        if (length > 0) buffer.copy(next, 0, 0, length);
        buffer = next;
      }
      bytes.copy(buffer, length);
      length = needed;
      const consumed = predicate(buffer.subarray(0, length));
      if (consumed > 0) {
        socket.pause();
        const leftover = buffer.subarray(consumed, length);
        finish(() => resolve({ head: buffer.subarray(0, consumed), leftover }));
      } else if (consumed < 0) {
        failAndClose(new Error('invalid proxy handshake reply'));
      } else if (length > MAX_HANDSHAKE_BYTES) {
        failAndClose(new Error(`proxy handshake head exceeds ${MAX_HANDSHAKE_BYTES} bytes`));
      }
    };
    const failAndClose = (error: Error) => {
      socket.destroy();
      finish(() => reject(error));
    };
    const onAbort = () => failAndClose(new Error('proxy handshake aborted'));
    const onEnd = () => finish(() => reject(new Error('proxy closed before the handshake completed')));
    const onError = (error: Error) => failAndClose(error);
    const onTimeout = () => failAndClose(new Error('proxy handshake timed out'));
    socket.setTimeout(timeoutMs);
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('timeout', onTimeout);
    socket.on('end', onEnd);
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** Restore bytes read past a handshake reply and let the next phase read. */
function resumeWithLeftover(socket: Socket, reply: HeadReply): Buffer {
  if (reply.leftover.length > 0) socket.unshift(reply.leftover);
  return reply.head;
}

/**
 * A paused socket does not resume just because `unshift` was called, and the
 * next `readUntil` (SOCKS5 method/auth/CONNECT) attaches a fresh `data` listener
 * without restarting a paused stream. Resume before waiting for the next reply.
 */
function waitForHead(
  socket: Socket,
  predicate: (buf: Buffer) => number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<HeadReply> {
  if (!socket.destroyed) socket.resume();
  return readUntil(socket, predicate, timeoutMs, signal);
}

/** RFC 7231 CONNECT tunnel. */
async function tunnelHttp(proxy: ParsedEndpoint, host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<Socket> {
  const socket = await dial(proxy, timeoutMs, signal);
  const auth =
    proxy.username !== undefined && proxy.password !== undefined
      ? Buffer.from(`${proxy.username}:${proxy.password}`, 'utf8').toString('base64')
      : undefined;
  const lines = [
    `CONNECT ${host}:${port} HTTP/1.1`,
    `Host: ${host}:${port}`,
    'Proxy-Connection: keep-alive',
    ...(auth ? [`Proxy-Authorization: Basic ${auth}`] : []),
    '',
    '',
  ];
  socket.write(lines.join('\r\n'));
  const reply = await waitForHead(socket, (buf) => {
    const idx = buf.indexOf('\r\n\r\n');
    return idx === -1 ? 0 : idx + 4;
  }, timeoutMs, signal);
  const bytes = resumeWithLeftover(socket, reply);
  const head = bytes.toString('latin1');
  const statusLine = head.split('\r\n', 1)[0] ?? '';
  if (!/^HTTP\/1\.[01] 2\d\d/.test(statusLine)) {
    socket.destroy();
    throw new Error(`proxy CONNECT refused: ${statusLine || 'no status line'}`);
  }
  return socket;
}

/** RFC 1928 SOCKS5 CONNECT with optional RFC 1929 authentication. */
async function tunnelSocks(proxy: ParsedEndpoint, host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<Socket> {
  const socket = await dial(proxy, timeoutMs, signal);

  const authed = proxy.username !== undefined && proxy.password !== undefined;
  socket.write(Buffer.from([0x05, 0x01, authed ? 0x02 : 0x00]));
  const method = resumeWithLeftover(
    socket,
    await waitForHead(socket, (buf) => (buf.length >= 2 ? 2 : 0), timeoutMs, signal),
  );
  if (method[0] !== 0x05) {
    socket.destroy();
    throw new Error(`socks5: unexpected version byte ${method[0]}`);
  }
  if (method[1] === 0xff) {
    socket.destroy();
    throw new Error('socks5: no acceptable authentication method');
  }
  if (method[1] === 0x02) {
    const user = Buffer.from(proxy.username ?? '', 'utf8');
    const pass = Buffer.from(proxy.password ?? '', 'utf8');
    socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
    const authReply = resumeWithLeftover(
      socket,
      await waitForHead(socket, (buf) => (buf.length >= 2 ? 2 : 0), timeoutMs, signal),
    );
    if (authReply[1] !== 0x00) {
      socket.destroy();
      throw new Error(`socks5: authentication rejected (status ${authReply[1]})`);
    }
  }

  // IPv4 (1), domain (3), IPv6 (4) — resolve v4/v6 literals ourselves so the
  // proxy only ever sees one address type it must route.
  const isV6 = host.includes(':');
  const isV4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  const head = Buffer.alloc(4);
  head[0] = 0x05;
  head[1] = 0x01; // CONNECT
  head[2] = 0x00;
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port);
  let addrBuf: Buffer;
  if (isV4) {
    head[3] = 0x01;
    addrBuf = Buffer.from(host.split('.').map((n) => Number(n)));
  } else if (isV6) {
    head[3] = 0x04;
    const parts = expandIpv6(host);
    addrBuf = Buffer.from(parts);
  } else {
    head[3] = 0x03;
    const name = Buffer.from(host, 'utf8');
    addrBuf = Buffer.concat([Buffer.from([name.length]), name]);
  }
  socket.write(Buffer.concat([head, addrBuf, portBuf]));

  const reply = resumeWithLeftover(
    socket,
    await waitForHead(socket, (buf) => (buf.length >= 4 ? socksReplyLength(buf) : 0), timeoutMs, signal),
  );
  if (reply[1] !== 0x00) {
    socket.destroy();
    throw new Error(`socks5: CONNECT failed (status ${reply[1]})`);
  }
  return socket;
}

/** Byte length of a SOCKS5 reply once its variable address is known. */
function socksReplyLength(buf: Buffer): number {
  const atyp = buf[3];
  const addrLen = atyp === 0x01 ? 4 : atyp === 0x04 ? 16 : atyp === 0x03 ? 1 + (buf[4] ?? 0) : -1;
  if (addrLen < 0) return -1;
  const total = 4 + addrLen + 2;
  return buf.length >= total ? total : 0;
}

/** Expand an IPv6 literal to its 16 bytes, including `::` compression. */
function expandIpv6(host: string): number[] {
  const [head = '', tail = ''] = host.split('::');
  const toGroups = (part: string) => (part === '' ? [] : part.split(':').filter((s) => s !== ''));
  const left = toGroups(head).map((g) => Number.parseInt(g, 16));
  const right = toGroups(tail).map((g) => Number.parseInt(g, 16));
  const zeros = 8 - left.length - right.length;
  const groups = [...left, ...new Array(Math.max(0, zeros)).fill(0), ...right];
  const out: number[] = [];
  for (const g of groups) {
    out.push((g >> 8) & 0xff, g & 0xff);
  }
  return out;
}

/** Open the tunnel for `target`, adding TLS when the target is https. */
async function openTunnel(
  proxy: ParsedEndpoint,
  target: URL,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<Socket> {
  const port = target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : Number(target.port);
  const raw =
    proxy.scheme === 'http'
      ? await tunnelHttp(proxy, target.hostname, port, timeoutMs, signal)
      : await tunnelSocks(proxy, target.hostname, port, timeoutMs, signal);
  if (target.protocol !== 'https:') return raw;
  return new Promise<TLSSocket>((resolve, reject) => {
    const tls = tlsConnect({ socket: raw, servername: target.hostname }, () => {
      tls.removeAllListeners();
      tls.on('error', () => tls.destroy());
      resolve(tls);
    });
    tls.once('error', (error) => {
      tls.destroy();
      reject(error);
    });
  });
}

// ============================================================================
// Body size / decompression limits
// ============================================================================

/**
 * Hard cap on the raw (still compressed) response body accepted from a tunnel.
 *
 * The body is buffered eagerly (see the module docstring), so without a cap a
 * server that streams forever — or simply answers with a huge file — grows the
 * host heap until it dies. The cap is deliberately larger than the default
 * `maxHtmlBytes` (10 MiB) so it never truncates a legitimate page; callers that
 * need more can raise it through {@link ProxyFetchLimits}.
 */
export const MAX_RAW_BODY_BYTES = 32 * 1024 * 1024;

/** Absolute cap on decompressed output, however small the input was. */
export const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

/**
 * Floor for the ratio-derived limit.
 *
 * A tiny compressed body can legitimately expand a lot (a few hundred bytes of
 * repetitive HTML compresses 100:1), so the ratio alone must not reject small
 * legitimate responses — the floor keeps them working while still bounding what
 * one small body can allocate.
 */
export const MIN_DECOMPRESSED_BYTES = 1 * 1024 * 1024;

/** Maximum tolerated input:output expansion before a body is treated as a bomb. */
export const MAX_COMPRESSION_RATIO = 200;

/**
 * Decompressed-output cap for a body of `compressedBytes`.
 *
 * `min(64 MiB, max(1 MiB, compressed × 200))`: ordinary pages are unaffected
 * (their ratio is close to 1), while a 1 KiB body cannot expand past 1 MiB and
 * nothing can expand past 64 MiB.
 */
export function decompressionLimit(compressedBytes: number): number {
  const bytes = Number.isFinite(compressedBytes) && compressedBytes > 0 ? Math.floor(compressedBytes) : 0;
  return Math.min(MAX_DECOMPRESSED_BYTES, Math.max(MIN_DECOMPRESSED_BYTES, bytes * MAX_COMPRESSION_RATIO));
}

/** Build the AwkError-shaped error the callers' `toAwkError` will preserve. */
function bodyLimitError(
  code: 'SIZE_LIMIT_EXCEEDED' | 'DECOMPRESSION_BOMB',
  message: string,
  details: Record<string, unknown>,
): Error {
  return Object.assign(new Error(message), { code, retryable: false, details });
}

/** Whether a zlib failure is `maxOutputLength` tripping (not corrupt input). */
function isOutputLimitError(error: unknown): boolean {
  if (error instanceof RangeError) return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE'
  );
}

/**
 * Accumulate raw response bytes against a hard budget.
 *
 * Exposed so the limit can be unit-tested without a socket; `createProxyFetch`
 * feeds every `data` chunk through it before buffering.
 */
export function createRawBodyBudget(maxBytes: number = MAX_RAW_BODY_BYTES): {
  readonly cap: number;
  readonly seen: number;
  push(chunk: { length: number }): boolean;
} {
  const cap =
    typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.floor(maxBytes)
      : MAX_RAW_BODY_BYTES;
  let seen = 0;
  return {
    get cap(): number {
      return cap;
    },
    get seen(): number {
      return seen;
    },
    /** @returns false once the budget is blown; the caller must stop reading. */
    push(chunk: { length: number }): boolean {
      seen += Number(chunk?.length ?? 0);
      return seen <= cap;
    },
  };
}

/**
 * Undo the transfer encoding applied to a response body.
 *
 * An unknown or absent encoding is returned untouched: a body that was not
 * compressed must not be run through a decompressor, and a future encoding we do
 * not recognise is better surfaced as-is than guessed at.
 *
 * The decompressor is bounded: Node's sync zlib entry points accept
 * `maxOutputLength`, which turns an unbounded expansion (a small compressed
 * body that inflates to gigabytes — the classic decompression bomb) into a
 * thrown `RangeError` instead of an allocation. That case is mapped to
 * `DECOMPRESSION_BOMB`; genuinely corrupt or truncated input still falls back to
 * the raw bytes, as before, so the caller sees what actually arrived.
 *
 * @param bytes - raw response bytes as read from the tunnel.
 * @param encoding - the `content-encoding` response header, if any.
 * @param maxOutputBytes - explicit decompressed cap; defaults to
 *   {@link decompressionLimit} for this input size.
 * @returns the decoded bytes, or the input when no decoding applies.
 * @throws an `AwkError`-shaped error with `code: 'DECOMPRESSION_BOMB'` when the
 *   output cap is exceeded.
 */
export function decodeBody(bytes: Buffer, encoding: string | undefined, maxOutputBytes?: number): Buffer {
  const enc = (encoding ?? '').trim().toLowerCase();
  if (enc === '' || enc === 'identity') return bytes;
  const requested =
    typeof maxOutputBytes === 'number' && Number.isFinite(maxOutputBytes) && maxOutputBytes > 0
      ? Math.floor(maxOutputBytes)
      : 0;
  const limit = requested > 0 ? requested : decompressionLimit(bytes.length);
  try {
    // `gzip` and `deflate` cover the two classic encodings; `deflate` is
    // ambiguous in the wild, so both the zlib and raw forms are tried.
    if (enc === 'gzip' || enc === 'x-gzip') return gunzipSync(bytes, { maxOutputLength: limit });
    if (enc === 'deflate') {
      try {
        return inflateSync(bytes, { maxOutputLength: limit });
      } catch (thrown) {
        // A bomb must not be retried as raw deflate — only a corrupt stream is.
        if (isOutputLimitError(thrown)) throw thrown;
        return inflateRawSync(bytes, { maxOutputLength: limit });
      }
    }
    if (enc === 'br') return brotliDecompressSync(bytes, { maxOutputLength: limit });
  } catch (thrown) {
    if (isOutputLimitError(thrown)) {
      throw bodyLimitError(
        'DECOMPRESSION_BOMB',
        `decompressed ${enc} body exceeds ${limit} bytes (compressed ${bytes.length} bytes) — possible decompression bomb`,
        { encoding: enc, compressedBytes: bytes.length, maxOutputBytes: limit },
      );
    }
    // A truncated or corrupt stream: hand back the original bytes so the caller
    // sees what actually arrived rather than a silent empty body.
    return bytes;
  }
  return bytes;
}

/** Optional per-call limits for {@link createProxyFetch}. */
export interface ProxyFetchLimits {
  /** Cap on raw bytes buffered before decompression (default {@link MAX_RAW_BODY_BYTES}). */
  maxRawBytes?: number;
  /** Cap on decompressed bytes for this response (default {@link decompressionLimit}). */
  maxDecompressedBytes?: number;
}

/**
 * Build a `fetch`-shaped function whose requests leave through `endpoint`.
 *
 * @param endpoint - proxy to dial; `server` is `http://`, `socks5://`, or `socks5h://`.
 * @param defaultTimeoutMs - applied when the request carries no `signal`.
 * @param limits - optional body-size caps (see {@link ProxyFetchLimits}).
 * @returns a function usable anywhere a `fetchImpl` is accepted.
 */
export function createProxyFetch(
  endpoint: ProxyEndpoint,
  defaultTimeoutMs = 30_000,
  limits: ProxyFetchLimits = {},
): typeof fetch {

  const proxy = parseProxyEndpoint(endpoint);
  const maxDecompressedBytes =
    typeof limits.maxDecompressedBytes === 'number' &&
    Number.isFinite(limits.maxDecompressedBytes) &&
    limits.maxDecompressedBytes > 0
      ? Math.floor(limits.maxDecompressedBytes)
      : undefined;

  return (async (input: Parameters<typeof globalThis.fetch>[0], init: RequestInit = {}) => {
    if (init.signal?.aborted) throw new Error('proxy dial aborted');
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const timeoutMs = defaultTimeoutMs;
    const socket = await openTunnel(proxy, url, timeoutMs, init.signal ?? undefined);
    if (init.signal?.aborted) {
      socket.destroy();
      throw new Error('proxy request aborted');
    }

    const method = init.method ?? 'GET';
    const headers: Record<string, string> = {};
    const source = init.headers;
    if (source instanceof Headers) {
      source.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    } else if (Array.isArray(source)) {
      for (const [key, value] of source) headers[String(key).toLowerCase()] = String(value);
    } else if (source) {
      for (const [key, value] of Object.entries(source)) headers[String(key).toLowerCase()] = String(value);
    }

    const body: Buffer | null =
      typeof init.body === 'string'
        ? Buffer.from(init.body, 'utf8')
        : init.body instanceof ArrayBuffer
          ? Buffer.from(init.body)
          : ArrayBuffer.isView(init.body)
            ? Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength)
            : null;

    let abortListener: (() => void) | undefined;
    const result = await new Promise<{ status: number; headers: Record<string, string>; bytes: Buffer }>(
      (resolve, reject) => {
        const isTls = url.protocol === 'https:';
        const reqFn = isTls ? httpsRequest : httpRequest;
        const req = reqFn(
          {
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port === '' ? (isTls ? 443 : 80) : Number(url.port),
            path: url.pathname + url.search,
            method,
            headers,
            createConnection: () => socket as never,
          },
          (res) => {
            const chunks: Buffer[] = [];
            const budget = createRawBodyBudget(limits.maxRawBytes);
            let overflowed = false;
            res.on('data', (chunk: Buffer) => {
              if (overflowed) return;
              if (!budget.push(chunk)) {
                // Stop reading immediately: the whole point is to bound memory,
                // so the bytes already buffered are dropped rather than kept.
                overflowed = true;
                chunks.length = 0;
                res.destroy();
                socket.destroy();
                reject(
                  bodyLimitError(
                    'SIZE_LIMIT_EXCEEDED',
                    `response body exceeded ${budget.cap} raw bytes`,
                    { maxRawBytes: budget.cap, seenBytes: budget.seen },
                  ),
                );
                return;
              }
              chunks.push(chunk);
            });
            res.on('end', () => {
              if (overflowed) return;
              const collected: Record<string, string> = {};
              for (const [key, value] of Object.entries(res.headers)) {
                if (value === undefined) continue;
                collected[String(key).toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
              }
              // The tunnelled socket is ours, not a shared agent's: destroying it
              // is what stops it holding the event loop open after the body is in.
              socket.destroy();
              resolve({ status: res.statusCode ?? 0, headers: collected, bytes: Buffer.concat(chunks) });
            });
            res.on('error', (error) => {
              socket.destroy();
              reject(error);
            });
          }
        );
        req.on('error', (error) => {
          socket.destroy();
          reject(error);
        });
        // The caller's signal must also cover the response wait, not just the
        // tunnel handshake. Previously only CONNECT respected it, so a proxy
        // that accepted the tunnel and then went silent held the request forever.
        abortListener = (): void => {
          const reason = (init.signal as AbortSignal | undefined)?.reason;
          const error = reason instanceof Error ? reason : Object.assign(new Error('proxy request aborted'), { name: 'AbortError' });
          req.destroy(error);
          socket.destroy();
        };
        init.signal?.addEventListener('abort', abortListener, { once: true });
        if (body) req.write(body);
        req.end();
        // `req.end()` installs the HTTP parser/data reader on the next tick;
        // resuming before that emits the paused bytes to nobody and loses them.
        process.nextTick(() => {
          if (!socket.destroyed) socket.resume();
        });
      }
    ).finally(() => {
      if (abortListener !== undefined) init.signal?.removeEventListener('abort', abortListener);
    });

    // The request advertises `gzip, deflate, br`, so a server may answer
    // compressed. Node's real `fetch` decompresses transparently; this hand-rolled
    // transport has to do it too, or the caller receives a binary blob where it
    // expects HTML and every extractor downstream fails on a null `documentElement`.
    // Decoding is bounded (see `decodeBody`), so a bomb surfaces as
    // DECOMPRESSION_BOMB instead of an out-of-memory crash.
    const bytes = decodeBody(result.bytes, result.headers['content-encoding'], maxDecompressedBytes);
    return {
      status: result.status,
      headers: result.headers,
      ok: result.status >= 200 && result.status < 300,
      url: url.toString(),
      body: bytes.length > 0 ? (Readable.toWeb(Readable.from(bytes)) as unknown as ReadableStream<Uint8Array>) : null,
      async text() {
        return bytes.toString('utf8');
      },
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      },
    };
  }) as unknown as typeof fetch;
}
