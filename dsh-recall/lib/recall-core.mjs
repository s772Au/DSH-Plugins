/**
 * Read-only full-history recall over DSH session logs.
 *
 * This module uses only Node built-ins. It reads DSH's JSONL session logs
 * (v4, zstd-compressed concatenated frames or plain JSONL) directly and never
 * writes to them. The Host plugin can additionally supply live in-memory
 * sessions so unflushed events participate in a search.
 *
 * A derived cache (see recall-cache.mjs) accelerates search and list when it
 * is enabled; every operation stays complete without it, and any cache
 * failure falls back to the full scan below.
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as zlib from 'node:zlib'
import { RecallCache, isAbortError, resolveCacheConfig, scanCacheEntry } from './recall-cache.mjs'
import { RecallError, errorText } from './recall-error.mjs'
import {
  DEFAULT_CONTEXT,
  MAX_CONTEXT,
  MAX_NEIGHBOR_TEXT_CHARS,
  MAX_QUERIES,
  MAX_QUERY_CHARS,
  MAX_SNIPPET_CHARS,
  MAX_STORED_WARNINGS,
  SESSION_VERSION,
  classifySurfaces,
  createQueryMatcher,
  createQueryMatchers,
  describeQueries,
  extractEventText,
  makeSummary,
  scanEventsForHits,
  warning,
} from './recall-events.mjs'
import { buildQuerySignature, signatureMayMatch } from './recall-signature.mjs'
import { decompressZstdFrames, splitZstdFrames } from './recall-zstd.mjs'

export { RecallError } from './recall-error.mjs'
export {
  classifySurfaces,
  createQueryMatcher,
  extractEventText,
  makeSummary,
} from './recall-events.mjs'
export { splitZstdFrames } from './recall-zstd.mjs'
export { RecallCache, defaultCacheDir, resolveCacheConfig } from './recall-cache.mjs'

const DEFAULT_SEARCH_LIMIT = 10
const MAX_SEARCH_LIMIT = 50
const DEFAULT_LIST_LIMIT = 20
const MAX_LIST_LIMIT = 100
const DEFAULT_READ_TEXT_CHARS = 20000
const MAX_READ_TEXT_CHARS = 100000
const LOG_NAME_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/

/** Resolve the DSH sessions directory for a CLI or Host process. */
export function defaultSessionsRoot(env = process.env) {
  const expandHome = (value) => (
    value === '~' ? os.homedir() : value.startsWith('~/') || value.startsWith('~\\') ? path.join(os.homedir(), value.slice(2)) : value
  )
  const override = typeof env.DSH_RECALL_SESSIONS_ROOT === 'string'
    ? expandHome(env.DSH_RECALL_SESSIONS_ROOT.trim())
    : ''
  if (override.length > 0) return path.resolve(override)
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim().length > 0
    ? expandHome(env.DSH_HOME.trim())
    : path.join(os.homedir(), '.dsh')
  return path.resolve(home, 'sessions')
}

/**
 * Mirror the JSONL persistence backend's one-segment session id encoding.
 * Used to find a persisted log directly without loading every session.
 */
export function encodeSegment(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new RecallError('INVALID_ARGUMENT', 'session id must be a non-empty string')
  }
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

function assertNotAborted(signal) {
  if (signal?.aborted) {
    const error = new Error('The operation was aborted')
    error.name = 'AbortError'
    throw error
  }
}

/**
 * Decode one persisted log file to UTF-8 text without modifying it.
 * @param {string} filePath
 * @param {{signal?: AbortSignal}} [options]
 */
async function decodePersistedText(filePath, options = {}) {
  assertNotAborted(options.signal)
  const compressed = filePath.toLowerCase().endsWith('.zstd')
  let raw
  let tailNote
  try {
    const buffer = await fs.readFile(filePath, options.signal ? { signal: options.signal } : undefined)
    if (compressed) {
      if (typeof zlib.zstdDecompressSync !== 'function') {
        throw new Error('this Node.js runtime has no Zstandard decompressor')
      }
      const decoded = decompressZstdFrames(buffer, options.signal)
      raw = decoded.buffer.toString('utf8')
      if (decoded.ignoredTailBytes > 0) {
        tailNote = decoded.recoveredTailBytes > 0
          ? `recovered ${decoded.recoveredTailBytes} plaintext byte(s) from incomplete trailing Zstandard frame (${decoded.ignoredTailBytes} compressed byte(s) in torn frame)`
          : `ignored incomplete trailing Zstandard frame (${decoded.ignoredTailBytes} byte(s))`
      }
    } else {
      raw = buffer.toString('utf8')
    }
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new RecallError('READ_FAILED', `cannot read session log (${errorText(error)})`, { cause: error })
  }
  return { raw, tailNote }
}

function parsePersistedText(raw, options = {}) {
  const lines = raw.split(/\r?\n/)
  let header
  const events = []
  const warnings = []
  if (options.tailNote) warning(warnings, options.tailNote)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (!line) continue
    assertNotAborted(options.signal)
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      if (header === undefined) {
        throw new RecallError('INVALID_LOG', `session log header is not valid JSON (${errorText(error)})`, { cause: error })
      }
      warning(warnings, `line ${index + 1}: malformed JSON row skipped`)
      continue
    }
    if (header === undefined) {
      if (!parsed || typeof parsed !== 'object' || parsed.type !== 'session') {
        throw new RecallError('INVALID_LOG', 'session log does not start with a session header')
      }
      if (parsed.version !== SESSION_VERSION) {
        throw new RecallError('UNSUPPORTED_FORMAT', `unsupported session log version ${String(parsed.version)}; expected version ${SESSION_VERSION}`)
      }
      if (typeof parsed.id !== 'string' || parsed.id.length === 0) {
        throw new RecallError('INVALID_LOG', 'session header has no string id')
      }
      header = parsed
      continue
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string'
      || typeof parsed.seq !== 'number' || !Number.isSafeInteger(parsed.seq)) {
      warning(warnings, `line ${index + 1}: row without a valid event type/seq skipped`)
      continue
    }
    events.push(parsed)
  }
  if (header === undefined) throw new RecallError('INVALID_LOG', 'session log is empty')
  events.sort((left, right) => left.seq - right.seq)
  return { header, events, warnings }
}

/**
 * Decode and parse one persisted JSONL session log without modifying it.
 * @param {string} filePath
 * @param {{signal?: AbortSignal}} [options]
 */
export async function readPersistedLog(filePath, options = {}) {
  const decoded = await decodePersistedText(filePath, options)
  const parsed = parsePersistedText(decoded.raw, { ...options, tailNote: decoded.tailNote })
  return { ...parsed, file: filePath }
}

/**
 * Discover the highest-generation session log inside each session directory.
 * Layout: <sessionsRoot>/<workspaceDir>/<encodedSessionId>/session.vN.jsonl[.zstd]
 */
export async function discoverSessionLogs(sessionsRoot, options = {}) {
  let workspaceEntries
  try {
    workspaceEntries = await fs.readdir(sessionsRoot, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return []
    throw error
  }
  const logs = []
  for (const workspaceEntry of workspaceEntries.filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    assertNotAborted(options.signal)
    const workspacePath = path.join(sessionsRoot, workspaceEntry.name)
    let sessionEntries
    try {
      sessionEntries = await fs.readdir(workspacePath, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
      throw error
    }
    for (const sessionEntry of sessionEntries.filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      const sessionPath = path.join(workspacePath, sessionEntry.name)
      let fileEntries
      try {
        fileEntries = await fs.readdir(sessionPath, { withFileTypes: true })
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
        throw error
      }
      let best
      for (const fileEntry of fileEntries) {
        if (!fileEntry.isFile()) continue
        const match = LOG_NAME_RE.exec(fileEntry.name)
        if (!match) continue
        const version = match[1] === undefined ? 0 : Number(match[1])
        const compressed = match[2] === '.zstd'
        if (best === undefined || version > best.version || (version === best.version && compressed && !best.compressed)) {
          best = {
            file: path.join(sessionPath, fileEntry.name),
            version,
            compressed,
            workspaceDir: workspaceEntry.name,
            sessionDir: sessionEntry.name,
          }
        }
      }
      if (best !== undefined) logs.push(best)
    }
  }
  logs.sort((a, b) => a.file.localeCompare(b.file))
  return logs
}

/** Locate the highest-generation persisted log directly from its encoded session id. */
export async function findPersistedLog(sessionsRoot, sessionId, options = {}) {
  assertNotAborted(options.signal)
  const segment = encodeSegment(sessionId)
  let workspaceEntries
  try {
    workspaceEntries = await fs.readdir(sessionsRoot, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined
    throw error
  }
  for (const workspaceEntry of workspaceEntries.filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const sessionPath = path.join(sessionsRoot, workspaceEntry.name, segment)
    let entries
    try {
      entries = await fs.readdir(sessionPath, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
      throw error
    }
    let best
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const match = LOG_NAME_RE.exec(entry.name)
      if (!match) continue
      const version = match[1] === undefined ? 0 : Number(match[1])
      const compressed = match[2] === '.zstd'
      if (best === undefined || version > best.version || (version === best.version && compressed && !best.compressed)) {
        best = {
          file: path.join(sessionPath, entry.name),
          version,
          compressed,
          workspaceDir: workspaceEntry.name,
          sessionDir: segment,
        }
      }
    }
    if (best !== undefined) return best
  }
  return undefined
}

function normalizeLiveSessions(liveSessions) {
  const result = new Map()
  if (!Array.isArray(liveSessions)) return result
  for (const live of liveSessions) {
    if (!live || typeof live !== 'object' || !live.header || typeof live.header.id !== 'string') continue
    if (!Array.isArray(live.events)) continue
    result.set(live.header.id, { header: live.header, events: live.events })
  }
  return result
}

/**
 * Live snapshots come as an array, as `{liveSessions, warnings}`, or as a
 * function called with the target session id (or undefined for every live
 * session) that returns either shape.
 */
async function resolveLiveSessions(source, sessionId) {
  const value = typeof source === 'function' ? await source(sessionId) : source
  const list = Array.isArray(value) ? value : value?.liveSessions
  const warnings = !Array.isArray(value) && Array.isArray(value?.warnings) ? value.warnings : []
  return { live: normalizeLiveSessions(list), warnings }
}

function normalizeSessionId(value, fieldName = 'session_id') {
  if (typeof value !== 'string') {
    throw new RecallError('INVALID_ARGUMENT', `${fieldName} must be a non-empty string`)
  }
  const id = value.trim()
  if (id.length === 0 || id.length > 512 || id.includes('\0')) {
    throw new RecallError('INVALID_ARGUMENT', `${fieldName} must be a non-empty session id without NUL`)
  }
  return id
}

function normalizeLimit(value, fallback, maximum, name = 'limit') {
  if (value === undefined || value === null) return fallback
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RecallError('INVALID_ARGUMENT', `${name} must be an integer from 1 to ${maximum}`)
  }
  return value
}

function normalizeContext(value, fallback, name) {
  if (value === undefined || value === null) return fallback
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_CONTEXT) {
    throw new RecallError('INVALID_ARGUMENT', `${name} must be an integer from 0 to ${MAX_CONTEXT}`)
  }
  return value
}

function normalizeSeq(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RecallError('INVALID_ARGUMENT', 'seq must be a non-negative integer')
  }
  return value
}

function normalizeWorkspace(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RecallError('INVALID_ARGUMENT', 'workspace must be a non-empty directory path')
  }
  return path.resolve(value.trim())
}

function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function inWorkspace(summary, workspace) {
  return workspace === undefined || samePath(summary.cwd, workspace)
}

function openCache(options, signal) {
  const config = resolveCacheConfig(
    { ...options, sessionsRootIsDefault: options.sessionsRootIsDefault ?? (options.sessionsRoot === undefined) },
    options.env ?? process.env,
  )
  return config === null ? null : new RecallCache({ ...config, signal })
}

/**
 * Decode one log for all-session search. A cheap raw-text prefilter avoids
 * parsing the full event graph for sessions that cannot contain every query
 * token; files that pass are parsed completely so surface labels stay exact.
 */
async function searchPersistedFile(filePath, matchers, signal) {
  const decoded = await decodePersistedText(filePath, { signal })
  const raw = decoded.raw
  const prefilters = matchers.map((matcher) => matcher.rawPatterns)
  if (prefilters.every((patterns) => patterns === null || !patterns.every((pattern) => pattern.test(raw)))) {
    // The header is the only part needed to count this session as scanned.
    const firstLine = raw.split(/\r?\n/).find((line) => line.trim().length > 0) ?? ''
    const headerOnly = parsePersistedText(firstLine, { signal })
    const warnings = []
    if (decoded.tailNote) warning(warnings, decoded.tailNote)
    return { header: headerOnly.header, events: [], warnings }
  }
  return parsePersistedText(raw, { signal, tailNote: decoded.tailNote })
}

function compareNumberDesc(left, right) {
  return (Number.isFinite(right) ? right : -Infinity) - (Number.isFinite(left) ? left : -Infinity)
}

/**
 * Search the complete persisted corpus, plus optional live session snapshots.
 * Without sessionId: group by session and return the strongest matching event
 * per session. With sessionId: return individual matching events in it.
 * `query` may be one text or a list of alternative texts (logical OR).
 */
export async function searchHistory(options) {
  const matchers = createQueryMatchers(options.query)
  const limit = normalizeLimit(options.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT)
  const sessionsRoot = options.sessionsRoot ?? defaultSessionsRoot()
  const workspace = normalizeWorkspace(options.workspace)
  const signal = options.signal
  const sessionId = options.sessionId === undefined || options.sessionId === null
    ? undefined
    : normalizeSessionId(options.sessionId)
  const query = describeQueries(matchers)

  if (sessionId !== undefined) {
    const { live, warnings: liveWarnings } = await resolveLiveSessions(options.liveSessions, sessionId)
    let header
    let events
    let liveFlag = false
    let persistedFlag = false
    const warnings = [...(Array.isArray(options.extraWarnings) ? options.extraWarnings : []), ...liveWarnings]
    if (live.has(sessionId)) {
      const entry = live.get(sessionId)
      header = entry.header
      events = entry.events
      liveFlag = true
    } else {
      const log = await findPersistedLog(sessionsRoot, sessionId, { signal })
      if (log === undefined) {
        throw new RecallError('SESSION_NOT_FOUND', `Session not found: ${sessionId}.`)
      }
      if (log.version !== SESSION_VERSION) {
        throw new RecallError('UNSUPPORTED_FORMAT', `Session ${sessionId} uses unsupported log version ${log.version}.`)
      }
      const parsed = await readPersistedLog(log.file, { signal })
      if (parsed.header.id !== sessionId) {
        throw new RecallError('SESSION_NOT_FOUND', `Session not found: ${sessionId}.`)
      }
      header = parsed.header
      events = parsed.events
      persistedFlag = true
      for (const item of parsed.warnings) warning(warnings, item)
    }
    const summary = makeSummary(header, events, { live: liveFlag, persisted: persistedFlag })
    const scanned = scanEventsForHits(sessionId, events, matchers)
    const shown = scanned.hits.slice(0, limit)
    return {
      query,
      limit,
      scope: 'session',
      sessionId,
      session: summary,
      scannedSessions: 1,
      sessionsMatched: scanned.matchedEvents > 0 ? 1 : 0,
      sessionsShown: scanned.matchedEvents > 0 ? 1 : 0,
      eventsMatched: scanned.matchedEvents,
      eventsShown: shown.length,
      hasMore: scanned.matchedEvents > shown.length,
      hits: shown,
      warnings,
    }
  }

  const { live, warnings: liveWarnings } = await resolveLiveSessions(options.liveSessions)
  const warnings = [...(Array.isArray(options.extraWarnings) ? options.extraWarnings : []), ...liveWarnings]
  const logs = await discoverSessionLogs(sessionsRoot, { signal })
  const liveDirectories = new Set([...live.keys()].map((id) => encodeSegment(id)))
  const cache = openCache(options, signal)
  const entries = cache === null ? new Map() : await cache.prepare(logs, { skip: liveDirectories })
  const signature = buildQuerySignature(matchers)
  const results = []
  let scannedSessions = 0

  for (const log of logs) {
    assertNotAborted(signal)
    if (liveDirectories.has(log.sessionDir)) continue
    if (log.version !== SESSION_VERSION) {
      warning(warnings, `skipped session directory ${log.sessionDir}: unsupported log version ${log.version}`)
      continue
    }
    const entry = entries.get(log.file)
    if (entry !== undefined) {
      if (!inWorkspace(entry.summary, workspace)) continue
      let scanned = null
      if (signature.usable && entry.bloom !== null && !signatureMayMatch(entry.bloom, signature)) {
        cache.stats.pruned += 1
        scanned = { hits: [], matchedEvents: 0 }
      } else {
        try {
          scanned = await scanCacheEntry(entry, matchers, entry.summary.id, signal)
          cache.stats.scanned += 1
        } catch (error) {
          if (isAbortError(error)) throw error
          await cache.invalidate(log)
        }
      }
      if (scanned !== null) {
        scannedSessions += 1
        if (scanned.matchedEvents === 0) continue
        results.push({
          session: entry.summary,
          matchCount: scanned.matchedEvents,
          bestMatch: scanned.hits[0],
        })
        continue
      }
    }
    let parsed
    try {
      parsed = matchers.every((matcher) => matcher.rawTokens === null)
        ? await readPersistedLog(log.file, { signal })
        : await searchPersistedFile(log.file, matchers, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      warning(warnings, `skipped unreadable session log in ${log.sessionDir}: ${errorText(error)}`)
      continue
    }
    if (live.has(parsed.header.id)) continue
    const summary = makeSummary(parsed.header, parsed.events, { live: false, persisted: true })
    if (!inWorkspace(summary, workspace)) continue
    scannedSessions += 1
    for (const item of parsed.warnings) warning(warnings, `${parsed.header.id}: ${item}`)
    const scanned = scanEventsForHits(parsed.header.id, parsed.events, matchers)
    if (scanned.matchedEvents === 0) continue
    results.push({
      session: summary,
      matchCount: scanned.matchedEvents,
      bestMatch: scanned.hits[0],
    })
  }

  for (const [id, entry] of live) {
    assertNotAborted(signal)
    const summary = makeSummary(entry.header, entry.events, { live: true, persisted: false })
    if (!inWorkspace(summary, workspace)) continue
    scannedSessions += 1
    const scanned = scanEventsForHits(id, entry.events, matchers)
    if (scanned.matchedEvents === 0) continue
    results.push({
      session: summary,
      matchCount: scanned.matchedEvents,
      bestMatch: scanned.hits[0],
    })
  }

  results.sort((left, right) => (
    right.bestMatch.score - left.bestMatch.score
    || right.matchCount - left.matchCount
    || compareNumberDesc(left.bestMatch.time, right.bestMatch.time)
    || compareNumberDesc(left.session.lastActivityAt, right.session.lastActivityAt)
    || left.session.id.localeCompare(right.session.id)
  ))
  const eventsMatched = results.reduce((sum, item) => sum + item.matchCount, 0)
  const shown = results.slice(0, limit)
  return {
    query,
    limit,
    scope: 'all',
    sessionId: null,
    workspace: workspace ?? null,
    scannedSessions,
    sessionsMatched: results.length,
    sessionsShown: shown.length,
    eventsMatched,
    eventsShown: shown.length,
    hasMore: results.length > shown.length || eventsMatched > shown.length,
    sessions: shown,
    cache: cache === null ? null : { ...cache.stats, spentMs: Math.round(cache.spentMs) },
    warnings,
  }
}

/** List sessions by most recent activity, newest first. */
export async function listHistory(options = {}) {
  const limit = normalizeLimit(options.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT)
  const sessionsRoot = options.sessionsRoot ?? defaultSessionsRoot()
  const workspace = normalizeWorkspace(options.workspace)
  const signal = options.signal
  const { live, warnings: liveWarnings } = await resolveLiveSessions(options.liveSessions)
  const warnings = [...(Array.isArray(options.extraWarnings) ? options.extraWarnings : []), ...liveWarnings]
  const byId = new Map()
  const logs = await discoverSessionLogs(sessionsRoot, { signal })
  const cache = openCache(options, signal)
  const entries = cache === null ? new Map() : await cache.prepare(logs, { bloom: false })

  for (const log of logs) {
    assertNotAborted(signal)
    if (log.version !== SESSION_VERSION) {
      warning(warnings, `skipped session directory ${log.sessionDir}: unsupported log version ${log.version}`)
      continue
    }
    let summary = entries.get(log.file)?.summary
    if (summary === undefined) {
      let parsed
      try {
        parsed = await readPersistedLog(log.file, { signal })
      } catch (error) {
        if (signal?.aborted) throw error
        warning(warnings, `skipped unreadable session log in ${log.sessionDir}: ${errorText(error)}`)
        continue
      }
      for (const item of parsed.warnings) warning(warnings, `${parsed.header.id}: ${item}`)
      summary = makeSummary(parsed.header, parsed.events, { live: false, persisted: true })
    }
    if (!inWorkspace(summary, workspace)) continue
    const existing = byId.get(summary.id)
    if (existing === undefined || (summary.lastActivityAt ?? -Infinity) > (existing.lastActivityAt ?? -Infinity)) {
      byId.set(summary.id, summary)
    }
  }

  for (const [id, entry] of live) {
    const summary = makeSummary(entry.header, entry.events, { live: true, persisted: false })
    if (!inWorkspace(summary, workspace)) continue
    byId.set(id, summary)
  }

  const all = [...byId.values()].sort((left, right) => (
    compareNumberDesc(left.lastActivityAt, right.lastActivityAt)
    || compareNumberDesc(left.createdAt, right.createdAt)
    || left.id.localeCompare(right.id)
  ))
  const sessions = all.slice(0, limit)
  return {
    limit,
    workspace: workspace ?? null,
    total: all.length,
    shown: sessions.length,
    hasMore: all.length > sessions.length,
    sessions,
    cache: cache === null ? null : { ...cache.stats, spentMs: Math.round(cache.spentMs) },
    warnings,
  }
}

/** Validate a read request's bounds and return a target plus neighbors. */
export async function readHistoryEvent(options = {}) {
  const sessionId = normalizeSessionId(options.sessionId)
  const seq = normalizeSeq(options.seq)
  const beforeCount = normalizeContext(options.before, DEFAULT_CONTEXT, 'before')
  const afterCount = normalizeContext(options.after, DEFAULT_CONTEXT, 'after')
  const sessionsRoot = options.sessionsRoot ?? defaultSessionsRoot()
  const signal = options.signal
  const { live, warnings: liveWarnings } = await resolveLiveSessions(options.liveSessions, sessionId)
  const warnings = [...(Array.isArray(options.extraWarnings) ? options.extraWarnings : []), ...liveWarnings]

  let header
  let events
  let liveFlag = false
  let persistedFlag = false
  if (live.has(sessionId)) {
    const entry = live.get(sessionId)
    header = entry.header
    events = entry.events
    liveFlag = true
  } else {
    const log = await findPersistedLog(sessionsRoot, sessionId, { signal })
    if (log === undefined) {
      throw new RecallError('SESSION_NOT_FOUND', `Session not found: ${sessionId}.`)
    }
    if (log.version !== SESSION_VERSION) {
      throw new RecallError('UNSUPPORTED_FORMAT', `Session ${sessionId} uses unsupported log version ${log.version}.`)
    }
    let parsed
    try {
      parsed = await readPersistedLog(log.file, { signal })
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error
      throw new RecallError('READ_FAILED', `Cannot read session ${sessionId}: ${errorText(error)}`, { cause: error })
    }
    if (parsed.header.id !== sessionId) {
      throw new RecallError('SESSION_NOT_FOUND', `Session not found: ${sessionId}.`)
    }
    header = parsed.header
    events = parsed.events
    persistedFlag = true
    for (const item of parsed.warnings) warning(warnings, item)
  }

  const sorted = [...events].sort((left, right) => left.seq - right.seq)
  const index = sorted.findIndex((event) => event.seq === seq)
  if (index === -1) {
    const first = sorted[0]?.seq
    const last = sorted[sorted.length - 1]?.seq
    const range = sorted.length === 0 ? 'the session has no events' : `available seq range: ${first}..${last}`
    throw new RecallError('EVENT_NOT_FOUND', `Event seq ${seq} was not found in session ${sessionId} (${range}).`)
  }
  const surfaces = classifySurfaces(sorted)
  const surfaceOf = (event) => surfaces.get(event.seq) ?? 'log-only'
  const target = sorted[index]
  const before = sorted.slice(Math.max(0, index - beforeCount), index).map((event) => ({ event, surface: surfaceOf(event) }))
  const after = sorted.slice(index + 1, index + 1 + afterCount).map((event) => ({ event, surface: surfaceOf(event) }))
  return {
    session: makeSummary(header, sorted, { live: liveFlag, persisted: persistedFlag }),
    live: liveFlag,
    persisted: persistedFlag,
    target: { event: target, surface: surfaceOf(target) },
    before,
    after,
    windowStartSeq: before[0]?.event.seq ?? target.seq,
    windowEndSeq: after[after.length - 1]?.event.seq ?? target.seq,
    warnings,
  }
}

function formatTime(value) {
  return Number.isFinite(value) ? new Date(value).toISOString() : 'unknown time'
}

function titleOf(summary) {
  return typeof summary?.title === 'string' && summary.title.length > 0 ? summary.title : '(untitled)'
}

function appendWarnings(lines, warnings) {
  if (!Array.isArray(warnings) || warnings.length === 0) return
  lines.push('', `Warnings (${warnings.length}):`)
  for (const item of warnings.slice(0, 10)) lines.push(`- ${item}`)
  if (warnings.length > 10) lines.push(`- … ${warnings.length - 10} more warning(s) omitted`)
}

function availabilityOf(summary) {
  return summary.live ? 'live' : summary.persisted ? 'persisted' : 'unknown'
}

function workspaceNote(result) {
  return typeof result.workspace === 'string' && result.workspace.length > 0
    ? ` Limited to workspace ${result.workspace}.`
    : ''
}

/** Render a search result as concise, model-readable plain text. */
export function formatSearchResult(result) {
  const lines = []
  if (result.scope === 'session') {
    const session = result.session
    lines.push(
      `Session ${session.id} — ${titleOf(session)}`,
      `Matches for "${result.query}": ${result.eventsMatched} event(s); showing ${result.eventsShown}.`,
    )
    if (result.hits.length === 0) {
      lines.push('', 'No matching events found in this session. Omit session_id to search all sessions, or try a shorter literal phrase.')
    } else {
      lines.push('')
      for (let i = 0; i < result.hits.length; i += 1) {
        const hit = result.hits[i]
        lines.push(
          `${i + 1}. seq ${hit.seq} | ${hit.type} | ${hit.surface} | ${formatTime(hit.time)} | occurrences ${hit.score}`,
          `   ${hit.snippet}`,
        )
      }
    }
    if (result.hasMore) {
      lines.push('', result.eventsShown >= MAX_SEARCH_LIMIT
        ? `Showing the maximum ${MAX_SEARCH_LIMIT} matching events for one session. Narrow the query to see other events.`
        : `More matching events exist in this session; narrow the query or raise limit (max ${MAX_SEARCH_LIMIT}).`)
    }
    appendWarnings(lines, result.warnings)
    return lines.join('\n')
  }

  lines.push(
    `Recall "${result.query}": ${result.eventsMatched} matching event(s) in ${result.sessionsMatched} session(s); `
    + `showing ${result.eventsShown} best match(es) from ${result.sessionsShown} session(s), scanned ${result.scannedSessions} session(s).`
    + workspaceNote(result),
  )
  if (result.sessions.length === 0) {
    lines.push('', result.scannedSessions === 0
      ? 'No readable session history was found to search.'
      : `No match in ${result.scannedSessions} scanned session(s). Try a shorter, distinctive phrase; matching is literal, not semantic.`)
  } else {
    lines.push('')
    for (let i = 0; i < result.sessions.length; i += 1) {
      const item = result.sessions[i]
      const session = item.session
      const hit = item.bestMatch
      lines.push(
        `${i + 1}. Session ${session.id} — ${titleOf(session)}`,
        `   cwd: ${session.cwd ?? '(none)'}`,
        `   created: ${formatTime(session.createdAt)} | last activity: ${formatTime(session.lastActivityAt)} | ${availabilityOf(session)} | events: ${session.eventCount}`,
        `   matches in session: ${item.matchCount}`,
        `   best match: seq ${hit.seq} | ${hit.type} | ${hit.surface} | ${formatTime(hit.time)} | occurrences ${hit.score}`,
        `   ${hit.snippet}`,
      )
    }
  }
  if (result.hasMore) {
    lines.push('', result.sessionsShown >= MAX_SEARCH_LIMIT
      ? `More matches are available. Showing the maximum ${MAX_SEARCH_LIMIT} sessions (best match each); pass a returned session_id to see its other events, or narrow the query.`
      : `More matches are available. Pass a returned session_id to see its other events; raise limit (max ${MAX_SEARCH_LIMIT}) to show more sessions, or narrow the query.`)
  }
  appendWarnings(lines, result.warnings)
  return lines.join('\n')
}

/** Render a session-list result. */
export function formatListResult(result) {
  const lines = [`Sessions: showing ${result.shown} of ${result.total} (newest activity first).${workspaceNote(result)}`]
  if (result.sessions.length === 0) {
    lines.push('', 'No sessions found.')
  } else {
    lines.push('')
    for (let i = 0; i < result.sessions.length; i += 1) {
      const session = result.sessions[i]
      lines.push(
        `${i + 1}. ${session.id} — ${titleOf(session)}`,
        `   cwd: ${session.cwd ?? '(none)'}`,
        `   created: ${formatTime(session.createdAt)} | last activity: ${formatTime(session.lastActivityAt)} | events: ${session.eventCount} | turns: ${session.turnCount} | ${availabilityOf(session)}`,
      )
      const lineage = []
      if (session.origin) lineage.push(`origin: ${session.origin}`)
      if (session.parentSession) lineage.push(`parent: ${session.parentSession}`)
      if (lineage.length > 0) lines.push(`   ${lineage.join(' | ')}`)
    }
  }
  if (result.hasMore) {
    lines.push('', result.shown >= MAX_LIST_LIMIT
      ? `Showing the newest ${result.shown} of ${result.total} sessions (the browse limit). Use action "search" to find older sessions.`
      : `Showing the newest ${result.shown} of ${result.total} sessions; raise limit (max ${MAX_LIST_LIMIT}) or use action "search" to find older sessions.`)
  }
  appendWarnings(lines, result.warnings)
  return lines.join('\n')
}

function formatNeighbor(item) {
  const event = item.event
  const text = extractEventText(event)
  const chars = Array.from(text)
  const truncated = chars.length > MAX_NEIGHBOR_TEXT_CHARS
  const display = truncated
    ? `${chars.slice(0, MAX_NEIGHBOR_TEXT_CHARS).join('')}… [truncated; read this seq for the full event]`
    : text
  let line = `- seq ${event.seq} | ${event.type} | ${item.surface} | ${formatTime(event.time)}`
  if (display.length > 0) line += `\n  ${display.replaceAll('\n', '\n  ')}`
  return line
}

function clipText(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: false }
  let end = maxChars
  const code = text.charCodeAt(end - 1)
  if (code >= 0xD800 && code <= 0xDBFF) end -= 1
  return { text: text.slice(0, end), truncated: true }
}

/**
 * Render one full target event and summaries of its neighboring events.
 * `format: 'text'` shows the target's searchable text within `maxChars`
 * instead of its raw JSON.
 */
export function formatReadResult(result, options = {}) {
  const markdown = options.markdown !== false
  const session = result.session
  const target = result.target
  const event = target.event
  const lines = [
    `Session ${session.id} — ${titleOf(session)}`,
    `Source: ${result.live ? 'live' : 'persisted'} | Target event: seq ${event.seq} | ${event.type} | ${target.surface} | ${formatTime(event.time)}`,
  ]
  if (options.format === 'text') {
    const maxChars = Number.isSafeInteger(options.maxChars) && options.maxChars > 0
      ? Math.min(options.maxChars, MAX_READ_TEXT_CHARS)
      : DEFAULT_READ_TEXT_CHARS
    const full = extractEventText(event)
    if (full.length === 0) {
      lines.push('', 'This event has no searchable text. Use format "raw" to see the full event.')
    } else {
      const clipped = clipText(full, maxChars)
      lines.push('', `Text (${full.length} character(s)${clipped.truncated ? `, showing the first ${clipped.text.length}; raise max_chars or use format "raw" for the rest` : ''}):`, clipped.text)
    }
  } else if (markdown) {
    lines.push('', '```json', JSON.stringify(event, null, 2), '```')
  } else {
    lines.push('', JSON.stringify(event, null, 2))
  }
  if (result.before.length > 0) {
    lines.push('', 'Before:')
    for (const item of result.before) lines.push(formatNeighbor(item))
  }
  if (result.after.length > 0) {
    lines.push('', 'After:')
    for (const item of result.after) lines.push(formatNeighbor(item))
  }
  appendWarnings(lines, result.warnings)
  return lines.join('\n')
}

export const recallConstants = Object.freeze({
  SESSION_VERSION,
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  DEFAULT_CONTEXT,
  MAX_CONTEXT,
  MAX_QUERIES,
  MAX_QUERY_CHARS,
  MAX_SNIPPET_CHARS,
  MAX_NEIGHBOR_TEXT_CHARS,
  MAX_STORED_WARNINGS,
  DEFAULT_READ_TEXT_CHARS,
  MAX_READ_TEXT_CHARS,
})
