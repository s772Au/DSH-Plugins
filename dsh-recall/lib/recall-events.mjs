/**
 * Event-level helpers shared by the full-scan path and the derived cache:
 * query compilation, semantic text extraction, surface classification, hit
 * construction, and session summaries.
 */

import { RecallError } from './recall-error.mjs'

export const SESSION_VERSION = 4
export const MAX_QUERY_CHARS = 1000
export const MAX_QUERIES = 8
export const DEFAULT_CONTEXT = 2
export const MAX_CONTEXT = 50
export const MAX_SNIPPET_CHARS = 240
export const MAX_NEIGHBOR_TEXT_CHARS = 1200
export const MAX_STORED_WARNINGS = 25

/** Append one warning, keeping the stored list bounded. */
export function warning(warnings, text) {
  if (warnings.length < MAX_STORED_WARNINGS) warnings.push(text)
}

function normalizeQuery(value) {
  if (typeof value !== 'string') {
    throw new RecallError('INVALID_ARGUMENT', 'query must be a string')
  }
  const normalized = value.trim().replace(/\s+/gu, ' ')
  if (normalized.length === 0) {
    throw new RecallError('INVALID_ARGUMENT', 'query must contain non-whitespace text')
  }
  if (normalized.includes('\0')) {
    throw new RecallError('INVALID_ARGUMENT', 'query must not contain NUL')
  }
  if (normalized.length > MAX_QUERY_CHARS) {
    throw new RecallError('INVALID_ARGUMENT', `query must be at most ${MAX_QUERY_CHARS} characters`)
  }
  return normalized
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * Compile a literal, case-insensitive, whitespace-flexible query.
 * Query syntax characters are data, never regular-expression operators.
 */
export function createQueryMatcher(query) {
  const normalized = normalizeQuery(query)
  const tokens = normalized.split(' ')
  const source = tokens.map(escapeRegExp).join('\\s+')
  // Raw-log prefilter tokens are usable only when JSON serialization leaves
  // them unescaped; punctuation such as quotes or backslashes disables it.
  const rawTokens = tokens.every((token) => JSON.stringify(token) === `"${token}"`)
    ? tokens
    : null
  const rawPatterns = rawTokens === null
    ? null
    : rawTokens.map((token) => new RegExp(escapeRegExp(token), 'iu'))
  return {
    normalized,
    source,
    rawTokens,
    rawPatterns,
    /** @param {string} text */
    scan(text) {
      if (typeof text !== 'string' || text.length === 0) return { count: 0, index: -1, length: 0 }
      const re = new RegExp(source, 'giu')
      let count = 0
      let index = -1
      let length = 0
      let match
      while ((match = re.exec(text)) !== null) {
        if (count === 0) {
          index = match.index
          length = match[0].length
        }
        count += 1
        if (match[0].length === 0) re.lastIndex += 1
      }
      return { count, index, length }
    },
  }
}

/**
 * Compile one query or a list of alternative queries (logical OR).
 * @param {string|string[]} query
 * @returns {ReturnType<typeof createQueryMatcher>[]} distinct compiled matchers
 */
export function createQueryMatchers(query) {
  const values = Array.isArray(query) ? query : [query]
  if (values.length === 0) {
    throw new RecallError('INVALID_ARGUMENT', 'query must contain at least one search text')
  }
  if (values.length > MAX_QUERIES) {
    throw new RecallError('INVALID_ARGUMENT', `query accepts at most ${MAX_QUERIES} alternative texts`)
  }
  const matchers = []
  const seen = new Set()
  for (const value of values) {
    const matcher = createQueryMatcher(value)
    // Alternatives that differ only in ASCII case match exactly the same text.
    const key = matcher.normalized.replace(/[A-Z]/gu, (letter) => letter.toLowerCase())
    if (seen.has(key)) continue
    seen.add(key)
    matchers.push(matcher)
  }
  return matchers
}

/** Display form of one or more compiled queries. */
export function describeQueries(matchers) {
  return matchers.map((matcher) => matcher.normalized).join(' | ')
}

function isLowSurrogate(code) {
  return code >= 0xDC00 && code <= 0xDFFF
}

export function makeSnippet(text, index, length, max = MAX_SNIPPET_CHARS) {
  if (index < 0) return ''
  const padding = Math.min(90, Math.max(24, Math.floor((max - Math.min(length, max)) / 2)))
  let start = Math.max(0, index - padding)
  let end = Math.min(text.length, index + length + padding)
  if (start > 0 && isLowSurrogate(text.charCodeAt(start))) start -= 1
  if (end < text.length && isLowSurrogate(text.charCodeAt(end))) end += 1
  let body = text.slice(start, end).replace(/\s+/gu, ' ').trim()
  const chars = Array.from(body)
  if (chars.length > max) body = `${chars.slice(0, Math.max(1, max - 1)).join('')}…`
  return `${start > 0 ? '… ' : ''}${body}${end < text.length ? ' …' : ''}`
}

function joinText(parts) {
  const result = []
  for (const part of parts) {
    if (typeof part !== 'string') continue
    const trimmed = part.trim()
    if (trimmed) result.push(trimmed)
  }
  return result.join('\n')
}

function contentText(content) {
  if (!Array.isArray(content)) return ''
  return joinText(content.flatMap((block) => {
    if (!block || typeof block !== 'object') return []
    if (block.type === 'text') return typeof block.text === 'string' ? [block.text] : []
    if (block.type === 'tool-call') {
      return [block.name, block.arguments].filter((part) => typeof part === 'string')
    }
    return []
  }))
}

/**
 * Extract the searchable semantic text from one raw DSH event, aligned with
 * DSH's first-party session-query extractor. Raw reads still expose the
 * complete event, including fields and events not indexed here.
 */
export function extractEventText(event) {
  if (!event || typeof event !== 'object') return ''
  const data = event.data
  switch (event.type) {
    case 'user/message':
      return contentText(data?.content)
    case 'assistant/message':
      return contentText(data?.message?.content)
    case 'tool/call':
      return joinText([data?.name, data?.arguments])
    case 'tool/result':
      return joinText([
        contentText(data?.message?.content),
        data?.error?.name,
        data?.error?.code,
      ])
    case 'todo/write':
      return joinText((Array.isArray(data?.todos) ? data.todos : []).flatMap((todo) => [todo?.status, todo?.content]))
    case 'turn/end': {
      const reason = data?.reason
      if (!reason || typeof reason !== 'object') return ''
      if (reason.kind === 'error') return joinText(['error', reason.error?.message])
      if (reason.kind === 'aborted') return 'aborted'
      if (reason.kind === 'max-tokens' || reason.kind === 'interrupted') return reason.kind
      return ''
    }
    default:
      return ''
  }
}

/** Positional surface replacement state, maintained in event order. */
export class SurfaceTracker {
  constructor() {
    this.current = []
    this.shadowed = []
    this.shadowedSeqs = new Set()
    this.index = new Map()
    this.duplicated = false
  }

  /** Restore state saved by {@link toJSON}. */
  static fromJSON(saved) {
    const tracker = new SurfaceTracker()
    tracker.current = Array.isArray(saved?.current) ? [...saved.current] : []
    tracker.shadowed = Array.isArray(saved?.shadowed) ? [...saved.shadowed] : []
    tracker.shadowedSeqs = new Set(tracker.shadowed)
    for (let position = 0; position < tracker.current.length; position += 1) {
      tracker.index.set(tracker.current[position], position)
    }
    return tracker
  }

  /** Serializable state: the seqs currently in surface and the shadowed seqs. */
  toJSON() {
    return { current: this.current, shadowed: this.shadowed }
  }

  /** Apply one event's surface operation. */
  apply(event) {
    const op = event.surfaceOp
    if (op === 'append') {
      this.push(event.seq)
    } else if (op && typeof op === 'object' && op.op === 'replace') {
      const startIndex = this.index.get(op.startSeq)
      const endIndex = this.index.get(op.endSeq)
      if (startIndex !== undefined && endIndex !== undefined && startIndex <= endIndex) {
        for (let position = startIndex; position <= endIndex; position += 1) {
          const removed = this.current[position]
          this.shadowed.push(removed)
          this.shadowedSeqs.add(removed)
          this.index.delete(removed)
        }
        if (this.index.has(event.seq)) this.duplicated = true
        this.current.splice(startIndex, endIndex - startIndex + 1, event.seq)
        for (let position = startIndex; position < this.current.length; position += 1) {
          this.index.set(this.current[position], position)
        }
      } else {
        // Malformed replacement metadata must not make history disappear.
        this.push(event.seq)
      }
    }
  }

  push(seq) {
    if (this.index.has(seq)) this.duplicated = true
    this.index.set(seq, this.current.length)
    this.current.push(seq)
  }

  /** Surface label of one seq: current, shadowed, or log-only. */
  label(seq) {
    if (this.index.has(seq)) return 'current'
    return this.shadowedSeqs.has(seq) ? 'shadowed' : 'log-only'
  }
}

function classifySurfacesLinear(events) {
  const currentNodes = []
  const shadowed = new Set()
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const op = event.surfaceOp
    if (op === 'append') {
      currentNodes.push(event.seq)
    } else if (op && typeof op === 'object' && op.op === 'replace') {
      const startIndex = currentNodes.indexOf(op.startSeq)
      const endIndex = currentNodes.indexOf(op.endSeq)
      if (startIndex !== -1 && endIndex !== -1 && startIndex <= endIndex) {
        for (let i = startIndex; i <= endIndex; i += 1) shadowed.add(currentNodes[i])
        currentNodes.splice(startIndex, endIndex - startIndex + 1, event.seq)
      } else {
        // Malformed replacement metadata must not make history disappear.
        currentNodes.push(event.seq)
      }
    }
  }
  const current = new Set(currentNodes)
  const result = new Map()
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    result.set(event.seq, current.has(event.seq) ? 'current' : shadowed.has(event.seq) ? 'shadowed' : 'log-only')
  }
  return result
}

/**
 * Classify raw events as current, shadowed, or log-only using DSH's positional
 * surface replacement markers. Every input event is preserved.
 * @returns {Map<number, 'current'|'shadowed'|'log-only'>}
 */
export function classifySurfaces(events) {
  const tracker = new SurfaceTracker()
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    tracker.apply(event)
  }
  if (tracker.duplicated) return classifySurfacesLinear(events)
  const result = new Map()
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    result.set(event.seq, tracker.label(event.seq))
  }
  return result
}

/**
 * Match one text against every alternative query.
 * @returns {{count: number, index: number, length: number}|null} null when no query matches
 */
export function matchText(matchers, text) {
  let total = 0
  let best = null
  for (const matcher of matchers) {
    const match = matcher.scan(text)
    if (match.count === 0) continue
    total += match.count
    if (best === null || match.count > best.count) best = match
  }
  return total === 0 ? null : { count: total, index: best.index, length: best.length }
}

/** Strongest first: occurrences, then time, then seq. */
export function compareHits(left, right) {
  return right.score - left.score
    || (right.time ?? -Infinity) - (left.time ?? -Infinity)
    || right.seq - left.seq
}

/** Build one search hit from a matched text. */
export function makeHit(sessionId, seq, type, time, surface, text, match) {
  return {
    sessionId,
    seq,
    type,
    time: Number.isFinite(time) ? time : null,
    surface,
    score: match.count,
    snippet: makeSnippet(text, match.index, match.length),
  }
}

/** Scan parsed events of one session for hits against every matcher. */
export function scanEventsForHits(sessionId, events, matchers) {
  const surfaces = classifySurfaces(events)
  const hits = []
  let matchedEvents = 0
  for (const event of events) {
    const text = extractEventText(event)
    if (!text) continue
    const match = matchText(matchers, text)
    if (match === null) continue
    matchedEvents += 1
    hits.push(makeHit(sessionId, event.seq, event.type, event.time, surfaces.get(event.seq) ?? 'log-only', text, match))
  }
  hits.sort(compareHits)
  return { hits, matchedEvents }
}

/** Summarize one session from its header and complete event list. */
export function makeSummary(header, events, { live, persisted }) {
  let title = null
  let lastActivityAt = Number.isFinite(header.createdAt) ? header.createdAt : null
  let turnCount = 0
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'session/title' && typeof event.data?.title === 'string') title = event.data.title
    if (Number.isFinite(event.time) && (lastActivityAt === null || event.time > lastActivityAt)) lastActivityAt = event.time
    if (event.type === 'turn/start') turnCount += 1
  }
  return {
    id: header.id,
    title,
    createdAt: Number.isFinite(header.createdAt) ? header.createdAt : null,
    lastActivityAt,
    cwd: typeof header.cwd === 'string' ? header.cwd : null,
    parentSession: typeof header.parentSession === 'string' ? header.parentSession : null,
    origin: typeof header.origin === 'string' ? header.origin : null,
    delegationDepth: Number.isSafeInteger(header.delegationDepth) ? header.delegationDepth : null,
    eventCount: events.length,
    turnCount,
    live: Boolean(live),
    persisted: Boolean(persisted),
  }
}

/** The header fields a summary keeps. */
export function headerFields(header) {
  return {
    id: header.id,
    createdAt: Number.isFinite(header.createdAt) ? header.createdAt : null,
    cwd: typeof header.cwd === 'string' ? header.cwd : null,
    parentSession: typeof header.parentSession === 'string' ? header.parentSession : null,
    origin: typeof header.origin === 'string' ? header.origin : null,
    delegationDepth: Number.isSafeInteger(header.delegationDepth) ? header.delegationDepth : null,
  }
}
