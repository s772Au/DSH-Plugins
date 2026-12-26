/**
 * @awk/core — shared utilities: async helpers, hashing, simhash, URL normalization.
 */

import { createHash } from 'node:crypto';
import { err, type AwkError, type AwkErrorCode, type AwkResult, toAwkError } from './errors.js';

// ---------------------------------------------------------------------------
// async helpers
// ---------------------------------------------------------------------------

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function withTimeout<T>(
  p: Promise<T>,
  ms: number,
  code: AwkErrorCode = 'TIMEOUT',
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const e = new Error(`Operation timed out after ${ms}ms`);
          e.name = 'TimeoutError';
          (e as Error & { awkCode?: AwkErrorCode }).awkCode = code;
          reject(e);
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitter: boolean;
  retryOn?: (e: AwkError) => boolean;
  onRetry?: (attempt: number, delayMs: number, error: AwkError) => void;
  signal?: AbortSignal;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 250,
  maxDelayMs: 10_000,
  jitter: true,
};

/** 指数退避 + 抖动。fn 收到 attempt (1-based)。 */
export async function retry<T>(
  fn: (attempt: number) => Promise<T>,
  policy: Partial<RetryPolicy> = {},
): Promise<T> {
  const p: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...policy };
  let lastError: AwkError | null = null;

  for (let attempt = 1; attempt <= Math.max(1, p.maxAttempts); attempt++) {
    try {
      return await fn(attempt);
    } catch (e) {
      lastError = toAwkError(e);
      const isLast = attempt >= p.maxAttempts;
      const shouldRetry = p.retryOn ? p.retryOn(lastError) : lastError.retryable;
      if (isLast || !shouldRetry) throw lastError;

      const exp = Math.min(p.maxDelayMs, p.baseDelayMs * 2 ** (attempt - 1));
      const delay = p.jitter ? Math.floor(exp * (0.5 + Math.random() * 0.5)) : exp;
      p.onRetry?.(attempt, delay, lastError);
      await sleep(delay, p.signal);
    }
  }
  throw lastError ?? new Error('retry: unreachable');
}

// ---------------------------------------------------------------------------
// hashing / simhash
// ---------------------------------------------------------------------------

export function hashContent(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function hashBuffer(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * 64-bit SimHash over token shingles.
 * Self-contained (no external dep) so it is deterministic and testable.
 */
export interface SimHashOptions {
  /** Override the default tokenizer (word bigrams, punctuation stripped). */
  tokenize?: (input: string) => string[];
}

export function simhash64(input: string, opts: SimHashOptions = {}): bigint {
  const tokens = (opts.tokenize ?? tokenize)(input);
  if (tokens.length === 0) return 0n;

  const counts = new Map<string, number>();
  for (const t of tokens) counts.set(t, (counts.get(t) ?? 0) + 1);

  // 64-bit FNV-1a and the bit vote are pure integer work. The original version
  // shifted a BigInt once per bit per token (64 BigInt ops per token), which
  // dominated search dedupe. Two 32-bit limbs keep the exact same arithmetic
  // without any BigInt in the inner loop:
  //   bit score = (weight of set votes) - (weight of unset votes)
  //             = 2 * setVotes - totalVotes
  // so only set bits need to be accumulated and we test `2 * setVotes > total`.
  const votes = new Int32Array(64);
  let total = 0;
  for (const [token, weight] of counts) {
    total += weight;
    const [lo, hi] = fnv1a64Parts(token);
    for (let bits = lo; bits !== 0; bits &= bits - 1) {
      const index = 31 - Math.clz32(bits & -bits);
      votes[index] = (votes[index] ?? 0) + weight;
    }
    for (let bits = hi; bits !== 0; bits &= bits - 1) {
      const index = 63 - Math.clz32(bits & -bits);
      votes[index] = (votes[index] ?? 0) + weight;
    }
  }

  let outLo = 0;
  let outHi = 0;
  for (let bit = 0; bit < 32; bit++) {
    if (votes[bit]! * 2 > total) outLo |= 1 << bit;
    if (votes[32 + bit]! * 2 > total) outHi |= 1 << bit;
  }
  return (BigInt(outHi >>> 0) << 32n) | BigInt(outLo >>> 0);
}

export function hammingDistance64(a: bigint, b: bigint): number {
  const x = BigInt.asUintN(64, a ^ b);
  return popcount32(Number(x & 0xffffffffn)) + popcount32(Number(x >> 32n));
}

function popcount32(value: number): number {
  let v = value >>> 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  v = (v + (v >>> 4)) & 0x0f0f0f0f;
  return Math.imul(v, 0x01010101) >>> 24;
}

/**
 * 64-bit FNV-1a (same byte stream as the old BigInt version) in two 32-bit
 * limbs. The prime is 0x00000100_000001b3, so the product fits exactly in a
 * double (< 2^53) and `>>> 0` is the required mod-2^32 reduction.
 */
function fnv1a64Parts(input: string): [number, number] {
  let lo = 0x84222325;
  let hi = 0xcbf29ce4;
  for (let i = 0; i < input.length; i++) {
    lo = (lo ^ input.charCodeAt(i)) >>> 0;
    const p0 = lo * 0x1b3;
    const p1 = hi * 0x1b3 + lo * 0x100;
    lo = p0 >>> 0;
    hi = (Math.floor(p0 / 0x100000000) + p1) >>> 0;
  }
  return [lo, hi];
}

function tokenize(text: string): string[] {
  const normalized = text
    .toLowerCase()
    .replace(/<[^>]*>/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return [];
  // `normalized` is trimmed and has single spaces, so split(' ') has no empty
  // entries; skipping the filter saves an array allocation on every hash.
  const words = normalized.split(' ');
  if (words.length <= 2) return words;
  // word bigrams improve near-duplicate detection on short docs
  const shingles = new Array<string>(words.length - 1);
  for (let i = 0; i < words.length - 1; i++) {
    shingles[i] = `${words[i]} ${words[i + 1]}`;
  }
  return shingles;
}

// ---------------------------------------------------------------------------
// URL normalization
// ---------------------------------------------------------------------------

const TRACKING_PARAM_PATTERNS: RegExp[] = [
  /^utm_/i,
  /^fbclid$/i,
  /^gclid$/i,
  /^dclid$/i,
  /^msclkid$/i,
  /^mc_(cid|eid)$/i,
  /^_ga$/i,
  /^ref$/i,
  /^ref_src$/i,
  /^spm$/i,
  /^scm$/i,
  /^yclid$/i,
  /^igshid$/i,
  /^vero_id$/i,
  /^oly_enc_id$/i,
  /^oly_anon_id$/i,
  /^wickedid$/i,
  /^s_cid$/i,
  /^_hsenc$/i,
  /^_hsmi$/i,
  /^mkt_tok$/i,
  /^trk$/i,
  /^trkCampaign$/i,
];

/**
 * Normalize a URL for dedup keys:
 * lowercase scheme+host, strip default ports, drop fragment,
 * drop tracking params, sort remaining params, strip trailing slash.
 * Returns the original string if it cannot be parsed.
 */
export function normalizeUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw.trim();
  }

  u.hash = '';
  u.protocol = u.protocol.toLowerCase();
  u.hostname = u.hostname.toLowerCase();

  // strip default ports
  if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) {
    u.port = '';
  }

  // drop tracking params & sort the rest
  const kept: Array<[string, string]> = [];
  for (const [k, v] of u.searchParams.entries()) {
    if (TRACKING_PARAM_PATTERNS.some((re) => re.test(k))) continue;
    kept.push([k, v]);
  }
  kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const search = new URLSearchParams();
  for (const [k, v] of kept) search.append(k, v);
  u.search = search.toString();

  let out = u.toString();
  // normalize a bare trailing slash on non-root paths
  if (u.pathname !== '/' && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

/** Extract the registrable-ish host (lowercased, no leading www.) */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// generic helpers
// ---------------------------------------------------------------------------

export function truncate(s: string, max: number): string {
  if (max <= 0) return '';
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '…';
}

/** Collapse whitespace runs; used for extraction quality scoring. */
export function collapseWhitespace(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export function uniqueBy<T, K>(arr: T[], key: (t: T) => K): T[] {
  const seen = new Set<K>();
  const out: T[] = [];
  for (const item of arr) {
    const k = key(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

/** Safe JSON parse returning AwkResult instead of throwing. */
export function parseJson<T = unknown>(text: string): AwkResult<T> {
  try {
    return { ok: true, value: JSON.parse(text) as T };
  } catch (e) {
    return err('INVALID_ARGUMENT', `Invalid JSON: ${(e as Error).message}`, { cause: e });
  }
}

/** Convert a domain (optionally with subdomain wildcard) to a matcher. */
export function domainMatches(host: string, pattern: string): boolean {
  const h = host.toLowerCase().replace(/^www\./, '');
  let p = pattern.toLowerCase().trim().replace(/^www\./, '');
  if (!p) return false;
  const wildcard = p.startsWith('*.');
  if (wildcard) p = p.slice(2);
  if (h === p) return true;
  return h.endsWith(`.${p}`);
}
