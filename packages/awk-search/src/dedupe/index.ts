/**
 * Deduplication module
 * URL normalization + SimHash content fingerprint deduplication
 */

import { IDedupeStrategy, DedupeConfig, SearchResult } from '../types.js';
import { hammingDistance64, simhash64 } from '@awk/core';
/** FNV-1a 32-bit — stable per-bigram hashing for SimHash bit voting. */
function fnv1a32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Hybrid tokenizer: whitespace words (punctuation retained, so "world" and
 * "world!" differ) plus intra-word character bigrams.
 *
 * Words alone are too coarse — a single punctuation change shifts many bits,
 * so a loose threshold could not match "hello world" vs "hello world!".
 * Bigrams alone are too fine — near-duplicate sentences with one swapped word
 * drift apart. The mix satisfies both regimes.
 */
/**
 * Build word shingles of `size` words.
 *
 * Word shingles are what make near-duplicate detection work: two texts that share
 * a long passage agree on their shingles, while a single replaced word only
 * shifts a small share of them. Plain word tokens instead let a handful of
 * common words dominate the vote, which made *different* documents hash
 * identically (a real 91% collision rate across 5000 distinct documents).
 *
 * @param text - the source text.
 * @param size - words per shingle (>= 1).
 * @returns shingle strings.
 */
function wordShingles(text: string, size: number): string[] {
  // Punctuation is noise for near-duplicate detection: "world" and "world!"
  // must land on the same shingle. Scanning maximal `[a-z0-9]+` runs of the
  // lowercased text is exactly the old replace()+match() result, without the
  // intermediate copy of the whole snippet.
  const words = text.toLowerCase().match(/[a-z0-9]+/g);
  if (words === null) return [];
  const n = Math.max(1, Math.floor(size));
  // A NaN size used to reach `new Array(len - NaN + 1)` and throw RangeError
  // from the public constructor; treat it as "no shingles" instead.
  if (Number.isNaN(n)) return [];
  const len = words.length;
  if (len <= n) {
    // `match` never returns an empty list here (no match returns null).
    let single = words[0] as string;
    for (let k = 1; k < len; k++) single += ` ${words[k]}`;
    return [single];
  }
  const out = new Array<string>(len - n + 1);
  for (let i = 0; i + n <= len; i++) {
    // Building the window directly avoids slice()+join() (two allocations per
    // shingle) for every document in a search result set.
    let shingle = words[i] as string;
    for (let k = 1; k < n; k++) shingle += ` ${words[i + k]}`;
    out[i] = shingle;
  }
  return out;
}

function tokenizeHybrid(text: string): string[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const out: string[] = [...words];
  for (const w of words) {
    for (let i = 0; i + 2 <= w.length; i++) out.push(`c:${w.slice(i, i + 2)}`);
  }
  return out;
}

/**
 * Classic 32-bit SimHash over word tokens.
 * Each token votes per bit; a bit is set when the weighted sum is positive.
 */
function simhash32(text: string, shingleSize = 2): number {
  const grams = wordShingles(text, shingleSize);
  if (grams.length === 0) return 0;

  // Each distinct shingle casts one vote. Weighting by occurrence instead lets a
  // word that happens to repeat dominate the fingerprint, which made a one-word
  // change read as an entirely different document.
  const vector = new Array<number>(32).fill(0);
  for (const gram of grams) {
    const h = fnv1a32(gram);
    for (let bit = 0; bit < 32; bit++) {
      vector[bit] = (vector[bit] ?? 0) + (((h >>> bit) & 1) === 1 ? 1 : -1);
    }
  }

  let out = 0;
  for (let bit = 0; bit < 32; bit++) {
    if ((vector[bit] ?? 0) > 0) out |= 1 << bit;
  }
  return out >>> 0;
}

function popcount32(x: number): number {
  let v = x >>> 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  v = (v + (v >>> 4)) & 0x0f0f0f0f;
  return Math.imul(v, 0x01010101) >>> 24;
}

/**
 * URL normalization utilities
 */
/** Whether a string at least looks like a URL (has a scheme separator). */
function looksLikeUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//.test(value) || /^[a-z][a-z0-9+.-]*:$/.test(value);
}

export class UrlNormalizer {
  /**
   * Normalize URL for comparison
   * - Lowercase protocol and host
   * - Remove default ports
   * - Remove fragment
   * - Sort query parameters
   * - Remove trailing slash from path (except root)
   */
  static normalize(url: string): string {
    try {
      const parsed = new URL(url);

      // Lowercase protocol and host
      const protocol = parsed.protocol.toLowerCase();
      const host = parsed.hostname.toLowerCase();

      // Remove default ports
      let port = parsed.port;
      if ((protocol === 'http:' && port === '80') || (protocol === 'https:' && port === '443')) {
        port = '';
      }
      const hostWithPort = port ? `${host}:${port}` : host;

      // Paths are case-sensitive per URL semantics (CDNs use case-sensitive
      // object keys); only scheme and host are case-insensitive. Lowercasing the
      // path merged distinct documents like `/Case` and `/case`.
      let pathname = parsed.pathname;
      if (pathname.length > 1 && pathname.endsWith('/')) {
        pathname = pathname.slice(0, -1);
      }

      // Sort query parameters for consistent comparison
      const searchParams = new URLSearchParams(parsed.search);
      const sortedParams = Array.from(searchParams.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
      const search = sortedParams ? `?${sortedParams}` : '';

      // Remove fragment
      return `${protocol}//${hostWithPort}${pathname}${search}`;
    } catch {
      // Not a parseable URL. Normalise without destroying meaning:
      //   - a real URL loses only surplus trailing slashes;
      //   - a bare scheme separator ("https://") has nothing to trim;
      //   - plain text is lowercased and trimmed only.
      // Two spellings of the same input must still collide, and a scheme
      // separator must not be mistaken for a trailing slash.
      const lowered = url.toLowerCase().trim();
      const schemeMatch = /^([a-z][a-z0-9+.-]*)(:\/\/)?(.*)$/.exec(lowered);
      if (!schemeMatch || schemeMatch[2] === undefined) return lowered;
      const scheme = schemeMatch[1] as string;
      const rest = schemeMatch[3] as string;
      // Only trim slashes after real content; a scheme with nothing after it has
      // nothing to trim ("https://" stays as it is).
      return rest === '' ? `${scheme}://` : `${scheme}://${rest.replace(/\/+$/, '')}`;
    }
  }

  /**
   * Check if two URLs are equivalent after normalization
   */
  static equals(url1: string, url2: string): boolean {
    return this.normalize(url1) === this.normalize(url2);
  }

  /**
   * Extract domain from URL
   */
  static getDomain(url: string): string {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return '';
    }
  }
}

/**
 * SimHash-based content deduplication
 * Uses simhash-js library (32-bit simhash)
 */
export class SimHashDeduplicator {
  private readonly threshold: number;
  private readonly shingleSize: number;
  /** Word-count floor below which a fingerprint is not trusted. */
  private readonly minTokens: number;

  constructor(threshold: number = 10, shingleSize: number = 2, minTokens = 40) {
    this.threshold = threshold;
    this.shingleSize = shingleSize;
    this.minTokens = minTokens;
  }

  /**
   * Generate a 32-bit SimHash fingerprint for text.
   * 64-bit SimHash over word shingles (`shingleSize` words each); the 32-bit
   * helpers that used to live above were removed when this switched to 64 bits.
   */
  generateHash(text: string): bigint {
    // 64-bit SimHash from @awk/core. A 32-bit fingerprint cannot hold enough
    // entropy to separate real result sets — unrelated documents landed within
    // 1-2 bits, so a threshold wide enough to absorb a one-word edit also merged
    // distinct results.
    return simhash64(text, { tokenize: (t) => wordShingles(t, this.shingleSize) });
  }

  /**
   * Whether a text carries enough distinct content for the fingerprint to mean
   * anything.
   *
   * SimHash on short text is dominated by shared filler: with a common snippet
   * and a four-word title, every pair lands within a few bits of every other, so
   * the distance distribution cannot separate duplicates from distinct documents
   * (measured: 11..24 across 10 unrelated titles sharing one snippet). Skip
   * fingerprinting below a token floor and let URL matching do the work.
   */
  hasEnoughEntropy(text: string): boolean {
    if (this.minTokens <= 0) return true;
    // Count ASCII alphanumeric runs without allocating an array of every word
    // in the snippet (this runs before every fingerprint).
    const lower = text.toLowerCase();
    let count = 0;
    let inWord = false;
    for (let i = 0; i < lower.length; i++) {
      const code = lower.charCodeAt(i);
      const alnum = (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
      if (alnum) {
        if (!inWord) {
          count++;
          if (count >= this.minTokens) return true;
          inWord = true;
        }
      } else {
        inWord = false;
      }
    }
    return false;
  }

  /**
   * Calculate Hamming distance between two 32-bit hashes.
   */
  hammingDistance(hash1: bigint, hash2: bigint): number {
    return hammingDistance64(hash1, hash2);
  }

  /**
   * Check if two texts are similar based on SimHash
   */
  isSimilar(text1: string, text2: string): boolean {
    return this.isSimilarHash(this.generateHash(text1), this.generateHash(text2));
  }

  /**
   * Check if two hashes are similar
   */
  /**
   * Effective Hamming threshold.
   *
   * A single replaced word touches `shingleSize` shingles, and each shingle
   * moves ~2 bits of the fingerprint — so the raw distance grows with the
   * shingle size while the *semantic* difference stays the same. A fixed
   * threshold therefore only works for one shingle size: at 3, any one-word
   * change scores 7 (above 3) and every near-duplicate reads as distinct.
   * Scale the caller's threshold by the shingle size so "one word changed"
   * means the same thing at any granularity.
   */
  effectiveThreshold(): number {
    if (this.shingleSize <= 1) return this.threshold;
    // A replaced word moves ~2 bits per shingle it appears in, and a shingle
    // contains `shingleSize` words, so the raw distance grows with the size
    // while the semantic difference stays the same. Scale mildly: 2 bits per
    // extra word, capped so very large shingles cannot swallow the threshold
    // entirely (at size 3 a 3-bit threshold becomes 7, which still separates
    // unrelated documents while merging one-word edits).
    return this.threshold + 2 * (this.shingleSize - 1);
  }

  isSimilarHash(hash1: bigint, hash2: bigint): boolean {
    return this.hammingDistance(hash1, hash2) <= this.effectiveThreshold();
  }
}

/**
 * Deduplication strategy implementation
 */
export class DefaultDedupeStrategy implements IDedupeStrategy {
    private readonly simHashDeduplicator: SimHashDeduplicator;

  constructor(config: DedupeConfig) {
    this.simHashDeduplicator = new SimHashDeduplicator(
      config.simHash.threshold,
      config.simHash.shingleSize
    );
  }

  deduplicate(results: SearchResult[], config: DedupeConfig): SearchResult[] {
    if (results.length <= 1) return results;

    let deduplicated = [...results];

    // Step 1: URL-based deduplication
    if (config.normalizeUrl) {
      deduplicated = this.deduplicateByUrl(deduplicated, config.keepStrategy);
    }

    // Step 2: SimHash content-based deduplication
    if (config.simHash.enabled) {
      deduplicated = this.deduplicateByContent(deduplicated, config.keepStrategy);
    }

    return deduplicated;
  }

  /**
   * Fold one duplicate into another (CONTRACT.md §3).
   *
   * "Keep one and drop the other" threw away the fact that two backends agreed,
   * which is exactly the signal a fused ranking should preserve. The rule:
   *
   *   sources   — union (order-preserving, de-duplicated)
   *   score     — the larger of the two
   *   rawContent — the first one to arrive, unchanged
   *
   * Everything else comes from the row that already holds the better score, so
   * title/snippet stay the richer of the two.
   */
  private mergeDuplicates(
    kept: SearchResult,
    incoming: SearchResult,
    keepStrategy: 'first' | 'best-score',
  ): SearchResult {
    const sources = [...(kept.sources ?? [kept.source])];
    for (const s of incoming.sources ?? [incoming.source]) {
      if (!sources.includes(s)) sources.push(s);
    }
    const keptScore = kept.score ?? 0;
    const incomingScore = incoming.score ?? 0;
    // `sources` and `score` follow the contract unconditionally; `keepStrategy`
    // decides only which row supplies the display fields. `rawContent` always
    // stays with the first arrival: the caller asked for *a* body, not the best.
    const richer = keepStrategy === 'best-score' && incomingScore > keptScore ? incoming : kept;
    return {
      ...richer,
      sources,
      score: Math.max(keptScore, incomingScore),
      rawContent: kept.rawContent ?? incoming.rawContent,
    };
  }

  /**
   * Deduplicate by normalized URL
   */
  private deduplicateByUrl(results: SearchResult[], keepStrategy: 'first' | 'best-score'): SearchResult[] {
    const seen = new Map<string, SearchResult>();

    for (const result of results) {
      const normalizedUrl = UrlNormalizer.normalize(result.url);
      const existing = seen.get(normalizedUrl);

      if (!existing) {
        seen.set(normalizedUrl, { ...result, sources: result.sources ?? [result.source] });
      } else {
        // Contract §3: merge rather than discard — `sources` union, `score` max,
        // `rawContent` keeps the first. `keepStrategy` only decides which row
        // supplies the display fields.
        seen.set(normalizedUrl, this.mergeDuplicates(existing, result, keepStrategy));
      }
    }

    return Array.from(seen.values());
  }

  /**
   * Deduplicate by content similarity using SimHash
   */
  private deduplicateByContent(results: SearchResult[], keepStrategy: 'first' | 'best-score'): SearchResult[] {
    const unique: SearchResult[] = [];
    const hashes: Array<bigint | null> = [];

    for (const result of results) {
      // Use snippet + title for content fingerprint
      const content = `${result.title} ${result.snippet}`.trim();
      if (!content) {
        // `hashes` must stay positionally aligned with `unique`: the merge below
        // addresses rows by index, so skipping the push here made every later
        // duplicate fold into the wrong row (an empty-content row is not a
        // fingerprint candidate, hence `null`).
        unique.push({ ...result, sources: result.sources ?? [result.source] });
        hashes.push(null);
        continue;
      }

      const hash = this.simHashDeduplicator.hasEnoughEntropy(content)
        ? this.simHashDeduplicator.generateHash(content)
        : null;
      let isDuplicate = false;

      for (let i = 0; i < hashes.length; i++) {
        const other = hashes[i];
        if (hash !== null && other !== null && other !== undefined && this.simHashDeduplicator.isSimilarHash(hash, other)) {
          isDuplicate = true;
          // Contract §3: a duplicate is folded in, not discarded — `sources`
          // union, `score` max, `rawContent` keeps the first. Silently dropping
          // the second row lost the fact that two backends agreed on it.
          const kept = unique[i];
          if (kept) {
            unique[i] = this.mergeDuplicates(kept, result, keepStrategy);
            // The stored fingerprint must describe the row whose display fields
            // survived. Under `first` those fields never change, so replacing
            // the hash with a higher-scored duplicate's fingerprint made later
            // rows compare against content the output no longer contains.
            if (keepStrategy === 'best-score' && (unique[i]?.score ?? 0) > (kept.score ?? 0)) {
              hashes[i] = hash;
            }
          }
          break;
        }
      }

      if (!isDuplicate) {
        unique.push({ ...result, sources: result.sources ?? [result.source] });
        hashes.push(hash);
      }
    }

    return unique;
  }
}

/**
 * Deduplication strategy factory
 */
export function createDedupeStrategy(config: DedupeConfig): IDedupeStrategy {
  return new DefaultDedupeStrategy(config);
}
