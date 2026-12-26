/**
 * Case-folded n-gram Bloom signature for pruning sessions that cannot match a
 * query.
 *
 * The signature is only ever a necessary condition: a session whose filter
 * lacks one query n-gram cannot contain the query, but a session that passes
 * is still scanned with the exact matcher. Three rules keep the filter from
 * dropping a true match:
 *
 * 1. Folding uses the same notion of case-insensitivity as the matcher. Text
 *    is lowercased, then the few characters whose lowercase form differs from
 *    the rest of their case-insensitive class (as the regular-expression `i`
 *    flag with `u` defines it) are mapped onto that class (`foldText`). The
 *    test suite asks the running regex engine for the class of every cased
 *    code point and checks that folding is constant on each.
 * 2. Only n-grams the query can require are indexed: bigrams that contain a
 *    non-ASCII character (two-character CJK words) and all trigrams. A
 *    two-character ASCII token has no n-gram and disables pruning.
 * 3. Anything the folding cannot make consistent (see RISKY_CODE_POINTS) in a
 *    query disables pruning for the search, and in session text disables
 *    pruning for that session.
 */

/**
 * Characters whose plain lowercase form differs from the lowercase form of
 * the other members of their case-insensitive class, mapped onto one member.
 */
const FOLD_MAP = new Map([
  ['\u00b5', '\u03bc'], // micro sign, class of Greek mu
  ['\u0345', '\u03b9'], // combining ypogegrammeni, class of iota
  ['\u03c2', '\u03c3'], // final sigma, class of sigma
  ['\u03d0', '\u03b2'], // beta symbol
  ['\u03d1', '\u03b8'], // theta symbol
  ['\u03d5', '\u03c6'], // phi symbol
  ['\u03d6', '\u03c0'], // pi symbol
  ['\u03f0', '\u03ba'], // kappa symbol
  ['\u03f1', '\u03c1'], // rho symbol
  ['\u03f5', '\u03b5'], // lunate epsilon symbol
  ['\u1c80', '\u0432'], // Cyrillic extended-C tall ve
  ['\u1c81', '\u0434'], // tall de
  ['\u1c82', '\u043e'], // tall o
  ['\u1c83', '\u0441'], // tall es
  ['\u1c84', '\u0442'], // tall te
  ['\u1c85', '\u0442'], // tall hard sign, class of te
  ['\u1c86', '\u044a'], // tall yat, class of hard sign
  ['\u1c87', '\u0463'], // tall iotified a, class of yat
  ['\u1c88', '\ua64b'], // tall iotified closed little yus, class of monograph uk
  ['\u1e9b', '\u1e61'], // long s with dot above, class of s with dot above
  ['\u1fbe', '\u03b9'], // prosgegrammeni, class of iota
  ['\u1fd3', '\u0390'], // iota with dialytika and oxia, class of iota with dialytika and tonos
  ['\u1fe3', '\u03b0'], // upsilon with dialytika and oxia, class of upsilon with dialytika and tonos
  ['\ufb06', '\ufb05'], // ligature st, class of ligature long s t
  ['\u017f', 's'], // long s, class of s
])

const FOLD_CHARS = '\u00b5\u0345\u03c2\u03d0\u03d1\u03d5\u03d6\u03f0\u03f1\u03f5\u1c80-\u1c88\u1e9b\u1fbe\u1fd3\u1fe3\ufb06\u017f'
const FOLD_TEST = new RegExp(`[${FOLD_CHARS}]`, 'u')
const FOLD_REPLACE = new RegExp(`[${FOLD_CHARS}]`, 'gu')

/**
 * Code points that folding still cannot make consistent with their
 * case-insensitive class. Verified over the whole Unicode range by the test
 * suite; an empty list means folding alone is exact.
 */
export const RISKY_CODE_POINTS = Object.freeze([])

const RISKY_PATTERN = RISKY_CODE_POINTS.length === 0
  ? null
  : new RegExp(`[${RISKY_CODE_POINTS.map((codePoint) => `\\u${codePoint.toString(16).padStart(4, '0')}`).join('')}]`, 'u')

/** Number of bit probes per n-gram. */
export const BLOOM_K = 4
/**
 * Version of the n-gram scheme. Cache entries written by another version are
 * discarded, because their filters answer different questions.
 */
export const SIGNATURE_VERSION = 3
const MIN_BITS = 1 << 12
const MAX_BITS = 1 << 28
/** Bits per byte of the source log; about 0.044 distinct n-grams exist per byte. */
const BITS_PER_LOG_BYTE = 0.5

/** Fold text the way the signature indexes it. */
export function foldText(text) {
  const lower = text.toLowerCase()
  return FOLD_TEST.test(lower) ? lower.replace(FOLD_REPLACE, (char) => FOLD_MAP.get(char)) : lower
}

/** True when text contains a code point that makes signature pruning unsafe. */
export function containsRisky(text) {
  return RISKY_PATTERN !== null && RISKY_PATTERN.test(text)
}

/**
 * Choose a power-of-two filter size for a log of the given byte size.
 * @param {number} bytes source log size
 */
export function bloomBitsForBytes(bytes) {
  const wanted = Math.max(1, bytes) * BITS_PER_LOG_BYTE
  const bits = 2 ** Math.ceil(Math.log2(wanted))
  return Math.min(MAX_BITS, Math.max(MIN_BITS, bits))
}

function mix(first, second, third) {
  let hash = Math.imul(first, 0x9E3779B1)
    ^ Math.imul(second + 0x7F4A7C15, 0x85EBCA6B)
    ^ Math.imul(third, 0xC2B2AE35)
  hash ^= hash >>> 15
  hash = Math.imul(hash, 0x2C1B3C6D)
  hash ^= hash >>> 12
  hash = Math.imul(hash, 0x297A2D39)
  hash ^= hash >>> 15
  return hash >>> 0
}

/** Hash of one UTF-16 bigram. */
export function bigramHash(first, second) {
  return mix(first, second, 0)
}

/** Hash of one UTF-16 trigram. */
export function trigramHash(first, second, third) {
  return mix(first, second, third + 1)
}

/** Fixed-size Bloom filter over folded UTF-16 n-grams. */
export class BloomSignature {
  /**
   * @param {number} bits filter size; a power of two of at least 8
   */
  constructor(bits) {
    if (!Number.isInteger(bits) || bits < 8 || (bits & (bits - 1)) !== 0) {
      throw new RangeError('bloom size must be a power of two of at least 8 bits')
    }
    this.bits = bits
    this.mask = bits - 1
    this.bytes = new Uint8Array(bits >>> 3)
  }

  /** Add every indexed n-gram of already folded text. */
  addFolded(folded) {
    const bytes = this.bytes
    const mask = this.mask
    const last = folded.length - 1
    for (let index = 0; index < last; index += 1) {
      const first = folded.charCodeAt(index)
      const second = folded.charCodeAt(index + 1)
      if (first >= 128 || second >= 128) {
        const hash = mix(first, second, 0)
        const step = (hash >>> 16) | 1
        for (let probe = 0, bit = hash & mask; probe < BLOOM_K; probe += 1, bit = (bit + step) & mask) {
          bytes[bit >>> 3] |= 1 << (bit & 7)
        }
      }
      if (index + 1 < last) {
        const hash = mix(first, second, folded.charCodeAt(index + 2) + 1)
        const step = (hash >>> 16) | 1
        for (let probe = 0, bit = hash & mask; probe < BLOOM_K; probe += 1, bit = (bit + step) & mask) {
          bytes[bit >>> 3] |= 1 << (bit & 7)
        }
      }
    }
  }

  /** True when the bigram may have been added (false means definitely absent). */
  hasBigram(first, second) {
    return this.hasHash(mix(first, second, 0))
  }

  /** True when the trigram may have been added (false means definitely absent). */
  hasTrigram(first, second, third) {
    return this.hasHash(mix(first, second, third + 1))
  }

  hasHash(hash) {
    const bytes = this.bytes
    const mask = this.mask
    const step = (hash >>> 16) | 1
    for (let probe = 0, bit = hash & mask; probe < BLOOM_K; probe += 1, bit = (bit + step) & mask) {
      if ((bytes[bit >>> 3] & (1 << (bit & 7))) === 0) return false
    }
    return true
  }

  /** Copy of the filter bytes. */
  toBuffer() {
    return Buffer.from(this.bytes)
  }

  /**
   * Rebuild a filter from stored bytes.
   * @param {Buffer|Uint8Array} bytes
   * @param {number} bits
   */
  static fromBytes(bytes, bits) {
    const bloom = new BloomSignature(bits)
    if (bytes.length !== bloom.bytes.length) {
      throw new RangeError('bloom byte length does not match its bit count')
    }
    bloom.bytes.set(bytes)
    return bloom
  }
}

/** One required n-gram: two code units, plus a third for trigrams. */
function tokenNgrams(token) {
  const folded = foldText(token)
  const ngrams = []
  for (let index = 0; index + 1 < folded.length; index += 1) {
    const first = folded.charCodeAt(index)
    const second = folded.charCodeAt(index + 1)
    if (first >= 128 || second >= 128) ngrams.push([first, second, -1])
    if (index + 2 < folded.length) ngrams.push([first, second, folded.charCodeAt(index + 2)])
  }
  return ngrams
}

/**
 * Collect, per matcher, the n-grams that must all be present for a match.
 * A session can be pruned only when no matcher's n-grams are all present.
 * @param {readonly {normalized: string}[]} matchers compiled queries
 * @returns {{usable: boolean, groups: number[][][]}} groups of [a, b, c] with c = -1 for bigrams
 */
export function buildQuerySignature(matchers) {
  const groups = []
  for (const matcher of matchers) {
    if (containsRisky(matcher.normalized)) return { usable: false, groups: [] }
    const ngrams = []
    const seen = new Set()
    for (const token of matcher.normalized.split(' ')) {
      for (const ngram of tokenNgrams(token)) {
        const key = `${ngram[0]},${ngram[1]},${ngram[2]}`
        if (seen.has(key)) continue
        seen.add(key)
        ngrams.push(ngram)
      }
    }
    if (ngrams.length === 0) return { usable: false, groups: [] }
    groups.push(ngrams)
  }
  return { usable: groups.length > 0, groups }
}

/**
 * False means the session cannot contain any of the matchers' queries: every
 * alternative is missing at least one of its n-grams.
 * @param {BloomSignature} bloom
 * @param {{usable: boolean, groups: number[][][]}} signature
 */
export function signatureMayMatch(bloom, signature) {
  for (const ngrams of signature.groups) {
    let complete = true
    for (const [first, second, third] of ngrams) {
      const present = third === -1 ? bloom.hasBigram(first, second) : bloom.hasTrigram(first, second, third)
      if (present) continue
      complete = false
      break
    }
    if (complete) return true
  }
  return false
}
