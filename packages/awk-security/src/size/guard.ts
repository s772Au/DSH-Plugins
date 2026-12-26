/**
 * @awk/security — response size & decompression-bomb guard (CONTRACT.md §4).
 *
 * Three layers:
 *  1. `checkHeaders` — cheap pre-flight on `Content-Length` / `Content-Type`.
 *  2. `wrapStream`   — counts bytes as they flow; destroys the source and emits
 *                      `SIZE_LIMIT_EXCEEDED` as soon as the budget is blown.
 *  3. `safeDecompress` — streams through gzip/deflate/brotli, enforcing both the
 *                      absolute output cap and the input→output ratio, so a small
 *                      compressed body cannot expand into memory exhaustion.
 */

import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import { err, ok, toAwkError, type AwkError, type AwkResult } from '@awk/core';
import type { CompressionEncoding, SizeGuard, SizeLimits } from '../interfaces.js';

const MIB = 1024 * 1024;

export const DEFAULT_SIZE_LIMITS: SizeLimits = {
  maxBytes: 10 * MIB,
  maxDecompressedBytes: 100 * MIB,
  maxCompressionRatio: 100,
  blockedContentTypes: [
    'application/x-msdownload',
    'application/x-msdos-program',
    'application/x-executable',
    'application/x-elf',
    'application/x-mach-binary',
    'application/x-sharedlib',
    'application/vnd.microsoft.portable-executable',
    'application/java-archive',
    'application/x-java-applet',
    'application/hta',
    'application/x-sh',
    'application/x-bat',
    'application/x-msi',
  ],
};

export function normaliseSizeLimits(limits?: Partial<SizeLimits>): SizeLimits {
  const merged = { ...DEFAULT_SIZE_LIMITS, ...(limits ?? {}) };
  return {
    maxBytes: positive(merged.maxBytes, DEFAULT_SIZE_LIMITS.maxBytes),
    maxDecompressedBytes: positive(merged.maxDecompressedBytes, DEFAULT_SIZE_LIMITS.maxDecompressedBytes),
    maxCompressionRatio: positive(merged.maxCompressionRatio, DEFAULT_SIZE_LIMITS.maxCompressionRatio),
    ...(merged.maxContentLength !== undefined
      ? { maxContentLength: positive(merged.maxContentLength, merged.maxBytes) }
      : {}),
    ...(merged.allowedContentTypes ? { allowedContentTypes: [...merged.allowedContentTypes] } : {}),
    blockedContentTypes: [...(merged.blockedContentTypes ?? DEFAULT_SIZE_LIMITS.blockedContentTypes ?? [])],
  };
}

function positive(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
}

/** Case-insensitive header lookup (`Content-Length` / `content-length`). */
export function getHeader(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

/** `text/html; charset=utf-8` → `text/html`. */
export function baseContentType(raw: string | undefined): string {
  if (!raw) return '';
  return (raw.split(';')[0] ?? '').trim().toLowerCase();
}

function contentTypeBlocked(ct: string, limits: SizeLimits): boolean {
  if (!ct) return false;
  const allowed = limits.allowedContentTypes ?? [];
  if (allowed.length > 0) {
    const hit = allowed.some((a) => {
      const base = baseContentType(a);
      return base === ct || (base.endsWith('/*') && ct.startsWith(base.slice(0, -1)));
    });
    if (!hit) return true;
  }
  return (limits.blockedContentTypes ?? []).some((b) => {
    const base = baseContentType(b);
    return base === ct || (base.endsWith('/*') && ct.startsWith(base.slice(0, -1)));
  });
}

/**
 * Streams can only propagate real `Error` instances, but callers need the
 * structured `AwkError` too. `StreamGuardError` carries both: `code` is the
 * AWK code, `awkError` is the full structured error.
 */
export class StreamGuardError extends Error {
  readonly code: AwkError['code'];
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  readonly awkError: AwkError;

  constructor(awkError: AwkError) {
    super(awkError.message);
    this.name = 'StreamGuardError';
    this.code = awkError.code;
    this.retryable = awkError.retryable;
    if (awkError.details !== undefined) this.details = awkError.details;
    this.awkError = awkError;
  }
}

export interface SizeGuardOptions extends Partial<SizeLimits> {
  /** Called with the structured error when a limit trips (used by the audit gate). */
  onViolation?: (error: AwkError) => void;
}

export function createSizeGuard(limits?: SizeGuardOptions): SizeGuard {
  const opts = limits ?? {};
  const cfg = normaliseSizeLimits(opts);
  const notify = opts.onViolation;

  function violation(
    code: 'SIZE_LIMIT_EXCEEDED' | 'CONTENT_TYPE_BLOCKED' | 'DECOMPRESSION_BOMB',
    message: string,
    details: Record<string, unknown>,
  ): AwkResult<never> {
    const error: AwkError = { code, message, retryable: false, details };
    notify?.(error);
    return err(code, message, { details });
  }

  return {
    checkHeaders(headers: Record<string, string>): AwkResult<void> {
      try {
        const ct = baseContentType(getHeader(headers, 'content-type'));
        if (ct && contentTypeBlocked(ct, cfg)) {
          return violation('CONTENT_TYPE_BLOCKED', `Content-Type "${ct}" is not allowed`, {
            contentType: ct,
            allowedContentTypes: cfg.allowedContentTypes,
          });
        }

        const rawLength = getHeader(headers, 'content-length');
        if (rawLength !== undefined && rawLength.trim() !== '') {
          const length = Number(rawLength.trim());
          if (!Number.isFinite(length) || length < 0 || !Number.isInteger(length)) {
            return err('INVALID_ARGUMENT', `Invalid Content-Length header: "${rawLength}"`, {
              details: { contentLength: rawLength },
            });
          }
          const cap = cfg.maxContentLength !== undefined ? Math.min(cfg.maxBytes, cfg.maxContentLength) : cfg.maxBytes;
          if (length > cap) {
            return violation('SIZE_LIMIT_EXCEEDED', `Content-Length ${length} exceeds limit ${cap}`, {
              contentLength: length,
              maxBytes: cfg.maxBytes,
              maxContentLength: cfg.maxContentLength,
            });
          }
        }
        return ok(undefined);
      } catch (e) {
        const awkErr = toAwkError(e, 'INTERNAL_ERROR');
        return err(awkErr.code, awkErr.message, { details: awkErr.details, cause: awkErr.cause });
      }
    },

    wrapStream(stream: Readable, headers: Record<string, string>): Readable {
      // Defensive: a caller passing a non-stream must not throw out of the
      // guard (CONTRACT §1.3). Return a stream that immediately errors.
      if (!stream || typeof (stream as Readable).pipe !== 'function') {
        const bad = new Readable({ read() {} });
        const error: AwkError = {
          code: 'INVALID_ARGUMENT',
          message: 'wrapStream expects a Readable stream',
          retryable: false,
          details: { received: typeof stream },
        };
        notify?.(error);
        bad.destroy(new StreamGuardError(error));
        return bad;
      }

      let seen = 0;
      const cap = cfg.maxContentLength !== undefined ? Math.min(cfg.maxBytes, cfg.maxContentLength) : cfg.maxBytes;

      const counter = new Transform({
        transform(chunk: Buffer | string, _enc: BufferEncoding, cb: TransformCallback): void {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          seen += buf.length;
          if (seen > cap) {
            const error: AwkError = {
              code: 'SIZE_LIMIT_EXCEEDED',
              message: `Response body exceeded ${cap} bytes (saw ${seen})`,
              retryable: false,
              details: { maxBytes: cfg.maxBytes, maxContentLength: cfg.maxContentLength, seen },
            };
            notify?.(error);
            cb(new StreamGuardError(error));
            return;
          }
          cb(null, buf);
        },
      });

      // Propagate the guard's error onto the wrapper so callers see it even when
      // the consumer never attached an error handler to the counter itself.
      stream.pipe(counter);
      stream.on('error', (e) => counter.destroy(e));
      return counter;
    },
  };
}

/**
 * Stream-decompress `input` while enforcing absolute-size and ratio limits.
 * The returned buffer is never larger than `limits.maxDecompressedBytes`.
 */
export function safeDecompress(
  input: Readable,
  encoding: CompressionEncoding,
  limits: SizeLimits,
): Promise<AwkResult<Buffer>> {
  return new Promise<AwkResult<Buffer>>((resolve) => {
    const cfg = normaliseSizeLimits(limits);
    const maxOut = cfg.maxDecompressedBytes;
    const maxRatio = cfg.maxCompressionRatio;

    let decoder: Transform;
    try {
      decoder = createDecoder(encoding);
    } catch (e) {
      const awkErr = toAwkError(e, 'INVALID_ARGUMENT');
      resolve(err(awkErr.code, `Unsupported encoding "${encoding}": ${awkErr.message}`, { details: { encoding } }));
      return;
    }

    const chunks: Buffer[] = [];
    let inputBytes = 0;
    let outputBytes = 0;
    let settled = false;

    const finish = (result: AwkResult<Buffer>): void => {
      if (settled) return;
      settled = true;
      // Tear down both sides so no zombie sockets/handles survive a bomb.
      input.unpipe(decoder);
      decoder.removeAllListeners();
      input.removeAllListeners();
      decoder.destroy();
      input.destroy();
      resolve(result);
    };

    const fail = (code: 'SIZE_LIMIT_EXCEEDED' | 'DECOMPRESSION_BOMB', message: string, details: Record<string, unknown>): void => {
      finish(err(code, message, { details }));
    };

    input.on('data', (chunk: Buffer | string) => {
      inputBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
    });

    decoder.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outputBytes += buf.length;
      if (outputBytes > maxOut) {
        fail('DECOMPRESSION_BOMB', `Decompressed output exceeded ${maxOut} bytes`, {
          encoding,
          maxDecompressedBytes: maxOut,
          outputBytes,
          inputBytes,
        });
        return;
      }
      // Ratio is only meaningful once there is a non-trivial sample; a tiny
      // input can legitimately expand by >100x (e.g. 50 bytes of zeros).
      if (inputBytes >= 1024 && outputBytes / inputBytes > maxRatio) {
        fail('DECOMPRESSION_BOMB', `Compression ratio ${(outputBytes / inputBytes).toFixed(1)}:1 exceeds ${maxRatio}:1`, {
          encoding,
          maxCompressionRatio: maxRatio,
          outputBytes,
          inputBytes,
          ratio: outputBytes / inputBytes,
        });
        return;
      }
      chunks.push(buf);
    });

    decoder.on('end', () => {
      if (settled) return;
      finish(ok(Buffer.concat(chunks)));
    });

    decoder.on('error', (e: Error) => {
      const awkErr = toAwkError(e, 'INTERNAL_ERROR');
      finish(
        err(awkErr.code, `Failed to decompress ${encoding} body: ${awkErr.message}`, {
          details: { encoding, inputBytes, outputBytes },
          cause: e,
        }),
      );
    });

    input.on('error', (e: Error) => {
      const awkErr = toAwkError(e, 'NETWORK_ERROR');
      finish(err(awkErr.code, `Input stream failed while decompressing: ${awkErr.message}`, { cause: e }));
    });

    input.pipe(decoder);
  });
}

function createDecoder(encoding: CompressionEncoding): Transform {
  switch (encoding) {
    case 'gzip':
      return createGunzip();
    case 'deflate':
      return createInflate();
    case 'br':
      return createBrotliDecompress();
    default:
      throw new Error(`unknown compression encoding: ${String(encoding)}`);
  }
}

/** Map a `Content-Encoding` header value to a supported decoder, or null. */
export function encodingOf(contentEncoding: string | undefined): CompressionEncoding | null {
  const ce = (contentEncoding ?? '').trim().toLowerCase();
  if (ce === 'gzip' || ce === 'x-gzip') return 'gzip';
  if (ce === 'deflate') return 'deflate';
  if (ce === 'br') return 'br';
  return null;
}

/** Convenience: read a whole stream into a Buffer with a hard byte cap. */
export async function readStreamCapped(stream: Readable, maxBytes: number): Promise<AwkResult<Buffer>> {
  return new Promise<AwkResult<Buffer>>((resolve) => {
    const chunks: Buffer[] = [];
    let seen = 0;
    let settled = false;
    const finish = (r: AwkResult<Buffer>): void => {
      if (settled) return;
      settled = true;
      stream.removeAllListeners();
      stream.destroy();
      resolve(r);
    };
    stream.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      seen += buf.length;
      if (seen > maxBytes) {
        finish(err('SIZE_LIMIT_EXCEEDED', `Stream exceeded ${maxBytes} bytes`, { details: { maxBytes, seen } }));
        return;
      }
      chunks.push(buf);
    });
    stream.on('end', () => finish(ok(Buffer.concat(chunks))));
    stream.on('error', (e: Error) => {
      const awkErr = toAwkError(e, 'NETWORK_ERROR');
      finish(err(awkErr.code, awkErr.message, { cause: e }));
    });
  });
}
