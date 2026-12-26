/**
 * Derived, rebuildable search cache for recall.
 *
 * The session logs stay the source of truth. For every cleanly framed log the
 * cache keeps two files next to each other under `<cacheDir>/v1/<workspace>/
 * <session>/`:
 *
 * - `<session>.meta` — a small binary header (source size and mtime), the
 *   session summary, the positional surface state, and a bigram Bloom
 *   signature of the searchable text. Written atomically.
 * - `<session>.dat.<generation>` — Zstandard frames of per-event searchable
 *   text records. Never modified in place: an update writes a new generation
 *   and only then replaces the metadata that names it.
 *
 * Everything here is best-effort. Any failure (missing lock, corrupt file,
 * torn log frame, unsupported content) leaves the cache untouched and the
 * caller falls back to the full scan, so results never depend on the cache.
 */

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { RecallError, errorText } from './recall-error.mjs'
import {
  SESSION_VERSION,
  SurfaceTracker,
  compareHits,
  extractEventText,
  headerFields,
  makeHit,
  matchText,
  warning,
} from './recall-events.mjs'
import { BloomSignature, SIGNATURE_VERSION, bloomBitsForBytes, containsRisky, foldText } from './recall-signature.mjs'
import { compressZstdFrame, decompressZstdFrames, splitZstdFrames } from './recall-zstd.mjs'

/** On-disk layout version; a change must use a new `vN` directory. */
export const CACHE_FORMAT = 1
/** Default time one search or list call may spend building cache entries. */
export const DEFAULT_BUDGET_MS = 15000

const META_MAGIC = Buffer.from('RCLMETA1', 'ascii')
const META_FIXED_BYTES = 8 + 8 + 8 + 4
const META_HEADER_PROBE_BYTES = 1024
const RECORD_HEADER_BYTES = 18
const RECORD_UTF16 = 1
const FRAME_TARGET_BYTES = 256 * 1024
const LOCK_STALE_MS = 10 * 60 * 1000
const PREFIX_HASH_BYTES = 64 * 1024
const MAX_SEQ = 0xFFFFFFFF
const TYPE_CODES = new Map([
  ['user/message', 1],
  ['assistant/message', 2],
  ['tool/call', 3],
  ['tool/result', 4],
  ['todo/write', 5],
  ['turn/end', 6],
])
const CODE_TYPES = [...TYPE_CODES.keys()]

let tempCounter = 0

/** True for the AbortError the platform and this code raise on cancellation. */
export function isAbortError(error) {
  return error?.name === 'AbortError'
}

/** Default cache directory: a sibling of the sessions directory. */
export function defaultCacheDir(sessionsRoot) {
  return path.join(path.dirname(sessionsRoot), 'recall-cache')
}

function encodeMeta(meta, bloomBytes) {
  const name = Buffer.from(meta.source.file, 'utf8')
  const json = Buffer.from(JSON.stringify(meta), 'utf8')
  const head = Buffer.alloc(META_FIXED_BYTES + name.length + 4)
  META_MAGIC.copy(head, 0)
  head.writeBigUInt64LE(BigInt(meta.source.size), 8)
  head.writeDoubleLE(meta.source.mtimeMs, 16)
  head.writeUInt32LE(name.length, 24)
  name.copy(head, 28)
  head.writeUInt32LE(json.length, 28 + name.length)
  return Buffer.concat([head, json, bloomBytes])
}

export function decodeMetaHeader(buffer) {
  if (buffer.length < META_FIXED_BYTES + 4) return null
  if (!buffer.subarray(0, META_MAGIC.length).equals(META_MAGIC)) return null
  const size = Number(buffer.readBigUInt64LE(8))
  const mtimeMs = buffer.readDoubleLE(16)
  const nameLength = buffer.readUInt32LE(24)
  if (nameLength > 512 || buffer.length < META_FIXED_BYTES + nameLength + 4) return null
  const file = buffer.toString('utf8', 28, 28 + nameLength)
  const jsonOffset = 28 + nameLength + 4
  const jsonLength = buffer.readUInt32LE(28 + nameLength)
  return { source: { file, size, mtimeMs }, jsonOffset, jsonLength }
}

export function decodeMeta(buffer, options = {}) {
  const header = decodeMetaHeader(buffer)
  if (header === null) throw new RecallError('CACHE_CORRUPT', 'cache metadata header is unreadable')
  const { jsonOffset, jsonLength } = header
  if (jsonOffset + jsonLength > buffer.length) {
    throw new RecallError('CACHE_CORRUPT', 'cache metadata is truncated')
  }
  const meta = JSON.parse(buffer.toString('utf8', jsonOffset, jsonOffset + jsonLength))
  if (meta?.format !== CACHE_FORMAT || typeof meta.datFile !== 'string' || !meta.source || !meta.header) {
    throw new RecallError('CACHE_CORRUPT', 'cache metadata has an unexpected shape')
  }
  if (meta.signatureVersion !== SIGNATURE_VERSION) {
    throw new RecallError('CACHE_CORRUPT', 'cache metadata was written by another signature version')
  }
  const bloomBytes = buffer.subarray(jsonOffset + jsonLength)
  const bloom = meta.bloomReliable && options.bloom !== false
    ? BloomSignature.fromBytes(bloomBytes, meta.bloomBits)
    : null
  return { meta, bloom }
}

async function readFully(handle, length, position = 0) {
  const buffer = Buffer.allocUnsafe(length)
  let read = 0
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, read, length - read, position + read)
    if (bytesRead === 0) break
    read += bytesRead
  }
  return read === length ? buffer : buffer.subarray(0, read)
}

async function readRange(file, start, end) {
  const handle = await fs.open(file, 'r')
  try {
    return await readFully(handle, end - start, start)
  } finally {
    await handle.close()
  }
}

async function hashPrefix(file, bytes) {
  const buffer = await readRange(file, 0, bytes)
  return createHash('sha1').update(buffer).digest('hex')
}

async function writeFileAtomic(target, data) {
  tempCounter += 1
  const temp = `${target}.tmp-${process.pid}-${tempCounter}`
  try {
    await fs.writeFile(temp, data)
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await fs.rename(temp, target)
        return
      } catch (error) {
        // Windows refuses to replace a file another process still holds open.
        if ((error?.code !== 'EPERM' && error?.code !== 'EBUSY') || attempt === 4) throw error
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)))
      }
    }
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

async function acquireLock(lockPath, staleMs = LOCK_STALE_MS) {
  try {
    const handle = await fs.open(lockPath, 'wx')
    try {
      await handle.writeFile(`${process.pid}\n${Date.now()}\n`)
    } finally {
      await handle.close()
    }
    return true
  } catch (error) {
    if (error?.code !== 'EEXIST') return false
    try {
      const stat = await fs.stat(lockPath)
      if (Date.now() - stat.mtimeMs <= staleMs) return false
      await fs.rm(lockPath, { force: true })
    } catch {
      return false
    }
    try {
      const handle = await fs.open(lockPath, 'wx')
      await handle.close()
      return true
    } catch {
      return false
    }
  }
}

export function forEachRecord(plain, visit) {
  let offset = 0
  while (offset < plain.length) {
    if (offset + RECORD_HEADER_BYTES > plain.length) {
      throw new RecallError('CACHE_CORRUPT', 'truncated cache record header')
    }
    const seq = plain.readUInt32LE(offset)
    const time = plain.readDoubleLE(offset + 4)
    const flags = plain[offset + 12]
    const code = plain[offset + 13]
    const length = plain.readUInt32LE(offset + 14)
    const start = offset + RECORD_HEADER_BYTES
    const end = start + length
    if (end > plain.length) throw new RecallError('CACHE_CORRUPT', 'truncated cache record body')
    const text = (flags & RECORD_UTF16) !== 0
      ? plain.toString('utf16le', start, end)
      : plain.toString('utf8', start, end)
    visit(seq, time, code, text)
    offset = end
  }
}

export async function readDatPlain(datPath, validBytes, signal) {
  if (validBytes === 0) return Buffer.alloc(0)
  const handle = await fs.open(datPath, 'r')
  try {
    const buffer = await readFully(handle, validBytes)
    if (buffer.length !== validBytes) {
      throw new RecallError('CACHE_CORRUPT', 'cache data file is shorter than its metadata says')
    }
    return decompressZstdFrames(buffer, { signal, recoverTornTail: false }).buffer
  } finally {
    await handle.close()
  }
}

/** Incremental indexer: folds parsed events into summary, surface, signature, and text frames. */
class SessionIndexer {
  constructor() {
    this.header = null
    this.title = null
    this.lastActivityAt = null
    this.eventCount = 0
    this.turnCount = 0
    this.lastSeq = -1
    this.lines = 0
    this.warnings = []
    this.surface = new SurfaceTracker()
    this.bloom = null
    this.bloomReliable = true
    this.textChars = 0
    this.records = 0
    this.pending = []
    this.pendingBytes = 0
    this.frames = []
  }

  static fromMeta(meta, bloom) {
    const indexer = new SessionIndexer()
    indexer.header = meta.header
    indexer.title = meta.title ?? null
    indexer.lastActivityAt = meta.lastActivityAt ?? null
    indexer.eventCount = meta.eventCount
    indexer.turnCount = meta.turnCount
    indexer.lastSeq = meta.lastSeq
    indexer.lines = meta.lines
    indexer.warnings = Array.isArray(meta.warnings) ? [...meta.warnings] : []
    indexer.surface = SurfaceTracker.fromJSON(meta.surface)
    indexer.bloom = bloom
    indexer.bloomReliable = meta.bloomReliable === true && bloom !== null
    indexer.textChars = meta.textChars ?? 0
    indexer.records = meta.records ?? 0
    return indexer
  }

  /** Index every newline-terminated line of `text`; return the unterminated remainder. */
  indexLines(text) {
    let start = 0
    for (;;) {
      const newline = text.indexOf('\n', start)
      if (newline === -1) break
      this.lines += 1
      const line = text.slice(start, newline).trim()
      start = newline + 1
      if (line) this.addLine(line)
    }
    return text.slice(start)
  }

  addLine(line) {
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      if (this.header === null) {
        throw new RecallError('INVALID_LOG', `session log header is not valid JSON (${errorText(error)})`, { cause: error })
      }
      warning(this.warnings, `line ${this.lines}: malformed JSON row skipped`)
      return
    }
    if (this.header === null) {
      if (!parsed || typeof parsed !== 'object' || parsed.type !== 'session') {
        throw new RecallError('INVALID_LOG', 'session log does not start with a session header')
      }
      if (parsed.version !== SESSION_VERSION) {
        throw new RecallError('UNSUPPORTED_FORMAT', `unsupported session log version ${String(parsed.version)}; expected version ${SESSION_VERSION}`)
      }
      if (typeof parsed.id !== 'string' || parsed.id.length === 0) {
        throw new RecallError('INVALID_LOG', 'session header has no string id')
      }
      this.header = headerFields(parsed)
      this.lastActivityAt = this.header.createdAt
      return
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string'
      || typeof parsed.seq !== 'number' || !Number.isSafeInteger(parsed.seq)) {
      warning(this.warnings, `line ${this.lines}: row without a valid event type/seq skipped`)
      return
    }
    this.addEvent(parsed)
  }

  addEvent(event) {
    if (event.seq <= this.lastSeq || event.seq > MAX_SEQ) {
      throw new RecallError('UNSUPPORTED_FORMAT', 'session log events are not in ascending seq order')
    }
    this.lastSeq = event.seq
    this.eventCount += 1
    if (Number.isFinite(event.time) && (this.lastActivityAt === null || event.time > this.lastActivityAt)) {
      this.lastActivityAt = event.time
    }
    if (event.type === 'turn/start') this.turnCount += 1
    if (event.type === 'session/title' && typeof event.data?.title === 'string') this.title = event.data.title
    this.surface.apply(event)
    const text = extractEventText(event)
    if (!text) return
    const code = TYPE_CODES.get(event.type)
    if (code === undefined) return
    this.addRecord(event.seq, event.time, code, text)
  }

  addRecord(seq, time, code, text) {
    // Lone surrogates survive only in UTF-16; UTF-8 would replace them.
    const wellFormed = text.isWellFormed()
    const body = Buffer.from(text, wellFormed ? 'utf8' : 'utf16le')
    const head = Buffer.allocUnsafe(RECORD_HEADER_BYTES)
    head.writeUInt32LE(seq, 0)
    head.writeDoubleLE(Number.isFinite(time) ? time : Number.NaN, 4)
    head[12] = wellFormed ? 0 : RECORD_UTF16
    head[13] = code
    head.writeUInt32LE(body.length, 14)
    this.pending.push(head, body)
    this.pendingBytes += RECORD_HEADER_BYTES + body.length
    this.records += 1
    this.textChars += text.length
    if (containsRisky(text)) this.bloomReliable = false
    if (this.bloomReliable && this.bloom !== null) this.bloom.addFolded(foldText(text))
    if (this.pendingBytes >= FRAME_TARGET_BYTES) this.flushFrames()
  }

  flushFrames() {
    if (this.pending.length === 0) return
    const chunk = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending)
    this.frames.push(compressZstdFrame(chunk))
    this.pending = []
    this.pendingBytes = 0
  }

  toMeta(source, generation, datBytes) {
    return {
      format: CACHE_FORMAT,
      signatureVersion: SIGNATURE_VERSION,
      source,
      generation,
      datFile: `${path.posix.basename(source.key)}.dat.${generation}`,
      datBytes,
      header: this.header,
      title: this.title,
      lastActivityAt: this.lastActivityAt,
      eventCount: this.eventCount,
      turnCount: this.turnCount,
      surface: this.surface.toJSON(),
      lastSeq: this.lastSeq,
      lines: this.lines,
      warnings: this.warnings,
      records: this.records,
      textChars: this.textChars,
      bloomBits: this.bloom === null ? 0 : this.bloom.bits,
      bloomReliable: this.bloomReliable && this.bloom !== null,
    }
  }

  bloomBytes() {
    return this.bloomReliable && this.bloom !== null ? this.bloom.toBuffer() : Buffer.alloc(0)
  }
}

/** Summary shape of a cached session, identical to the full-scan summary. */
export function summaryFromMeta(meta) {
  return {
    id: meta.header.id,
    title: meta.title ?? null,
    createdAt: meta.header.createdAt ?? null,
    lastActivityAt: meta.lastActivityAt ?? null,
    cwd: meta.header.cwd ?? null,
    parentSession: meta.header.parentSession ?? null,
    origin: meta.header.origin ?? null,
    delegationDepth: meta.header.delegationDepth ?? null,
    eventCount: meta.eventCount,
    turnCount: meta.turnCount,
    live: false,
    persisted: true,
  }
}

/** Scan every record of one cache entry against all matchers. */
export async function scanCacheEntry(entry, matchers, sessionId, signal) {
  const plain = await readDatPlain(path.join(entry.dir, entry.meta.datFile), entry.meta.datBytes, signal)
  let tracker = null
  const hits = []
  let matchedEvents = 0
  forEachRecord(plain, (seq, time, code, text) => {
    const match = matchText(matchers, text)
    if (match === null) return
    matchedEvents += 1
    if (tracker === null) tracker = SurfaceTracker.fromJSON(entry.meta.surface)
    hits.push(makeHit(sessionId, seq, CODE_TYPES[code - 1] ?? 'unknown', time, tracker.label(seq), text, match))
  })
  hits.sort(compareHits)
  return { hits, matchedEvents }
}

/**
 * Resolve the cache configuration for one call.
 * @param {{cache?: boolean|{dir?: string, budgetMs?: number, rebuild?: boolean}, sessionsRoot?: string, sessionsRootIsDefault?: boolean}} options
 *   `sessionsRoot` must be the effective root; `sessionsRootIsDefault` allows the
 *   DSH_RECALL_CACHE_DIR override, which an explicit root must not share.
 * @param {NodeJS.ProcessEnv} env
 */
export function resolveCacheConfig(options, env = process.env) {
  const requested = options.cache
  const disabled = env.DSH_RECALL_NO_CACHE === '1' || env.DSH_RECALL_NO_CACHE === 'true'
  // The environment switch is an operator kill switch: it wins over every call.
  if (requested === false || disabled) return null
  const sessionsRoot = options.sessionsRoot ?? ''
  const explicit = requested !== null && typeof requested === 'object' ? requested : {}
  let dir = explicit.dir
  if (dir === undefined) {
    const fromEnv = options.sessionsRootIsDefault === true && typeof env.DSH_RECALL_CACHE_DIR === 'string'
      ? env.DSH_RECALL_CACHE_DIR.trim()
      : ''
    dir = fromEnv.length > 0 ? path.resolve(fromEnv) : defaultCacheDir(sessionsRoot)
  } else {
    dir = path.resolve(dir)
  }
  const budgetMs = Number.isFinite(explicit.budgetMs) && explicit.budgetMs >= 0
    ? explicit.budgetMs
    : DEFAULT_BUDGET_MS
  return { dir, budgetMs, rebuild: explicit.rebuild === true }
}

/** Cache facade used by search, list, and the `index` command. */
export class RecallCache {
  /**
   * @param {{dir: string, budgetMs?: number, rebuild?: boolean, signal?: AbortSignal}} config
   */
  constructor(config) {
    this.dir = config.dir
    this.budgetMs = config.budgetMs ?? DEFAULT_BUDGET_MS
    this.rebuild = config.rebuild === true
    this.signal = config.signal
    this.spentMs = 0
    this.stats = {
      fresh: 0, rebuilt: 0, appended: 0, failed: 0, locked: 0, deferred: 0, pruned: 0, scanned: 0, notes: [],
    }
  }

  /** Record why an entry was left stale; diagnostics only, bounded. */
  note(text) {
    if (this.stats.notes.length < 20) this.stats.notes.push(text)
  }

  pathsFor(log) {
    const base = path.join(this.dir, `v${CACHE_FORMAT}`, log.workspaceDir, log.sessionDir)
    return { dir: path.dirname(base), base, meta: `${base}.meta`, lock: `${base}.lock` }
  }

  /**
   * Take the one-at-a-time lock of the `index` command.
   * @param {number} [staleMs] age after which a lock file is abandoned
   * @returns {Promise<(() => Promise<void>)|null>} release function, or null when another run holds it
   */
  async acquireIndexLock(staleMs = 30 * 60 * 1000) {
    const lockPath = path.join(this.dir, `v${CACHE_FORMAT}`, 'index.lock')
    await fs.mkdir(path.dirname(lockPath), { recursive: true })
    if (!(await acquireLock(lockPath, staleMs))) return null
    return () => fs.rm(lockPath, { force: true }).catch(() => {})
  }

  /**
   * Load fresh entries for the given logs and, within the time budget, build
   * or update entries for the stale ones (most recently modified first).
   * Logs without an entry must be searched with the full scan.
   * @param {readonly {file: string, version: number, compressed: boolean, workspaceDir: string, sessionDir: string}[]} logs
   * @param {{skip?: ReadonlySet<string>}} [options] session directories to leave stale
   * @returns {Promise<Map<string, object>>} entries by log file path
   */
  async prepare(logs, options = {}) {
    const entries = new Map()
    const stale = []
    const needBloom = options.bloom !== false
    for (const log of logs) {
      if (log.version !== SESSION_VERSION) continue
      let stat
      try {
        stat = await fs.stat(log.file)
      } catch {
        continue
      }
      const entry = await this.loadFresh(log, stat, needBloom)
      if (entry !== null) {
        entries.set(log.file, entry)
        this.stats.fresh += 1
      } else {
        stale.push({ log, stat })
      }
    }
    stale.sort((left, right) => right.stat.mtimeMs - left.stat.mtimeMs)
    for (const item of stale) {
      if (this.signal?.aborted) break
      if (options.skip?.has(item.log.sessionDir)) continue
      if (this.spentMs >= this.budgetMs) {
        this.stats.deferred += 1
        continue
      }
      const started = performance.now()
      let entry = null
      try {
        entry = await this.refresh(item.log, item.stat)
      } catch (error) {
        if (isAbortError(error)) throw error
        this.stats.failed += 1
      }
      this.spentMs += performance.now() - started
      if (entry !== null) entries.set(item.log.file, entry)
    }
    return entries
  }

  /**
   * Load one entry when its metadata matches the log exactly.
   * @param {boolean} [needBloom] false reads only the summary, for `list`
   */
  async loadFresh(log, stat, needBloom = true) {
    let handle
    try {
      handle = await fs.open(this.pathsFor(log).meta, 'r')
    } catch {
      return null
    }
    try {
      const probe = await readFully(handle, META_HEADER_PROBE_BYTES)
      const header = decodeMetaHeader(probe)
      if (header === null) return null
      if (
        header.source.file !== path.basename(log.file)
        || header.source.size !== stat.size
        || header.source.mtimeMs !== stat.mtimeMs
      ) {
        return null
      }
      // The signature follows the JSON; skip reading it when only the summary is needed.
      const jsonEnd = header.jsonOffset + header.jsonLength
      const total = needBloom ? (await handle.stat()).size : jsonEnd
      if (total < jsonEnd) return null
      const buffer = await readFully(handle, total)
      if (buffer.length !== total) return null
      const { meta, bloom } = decodeMeta(buffer, { bloom: needBloom })
      return { log, dir: this.pathsFor(log).dir, meta, bloom, summary: summaryFromMeta(meta) }
    } catch {
      return null
    } finally {
      await handle.close()
    }
  }

  /** Build or update one entry under its lock; null leaves the cache untouched. */
  async refresh(log, stat) {
    const paths = this.pathsFor(log)
    await fs.mkdir(paths.dir, { recursive: true })
    if (!(await acquireLock(paths.lock))) {
      this.stats.locked += 1
      return null
    }
    try {
      const currentStat = await fs.stat(log.file)
      const current = await this.loadFresh(log, currentStat)
      if (current !== null) return current
      let entry = null
      if (!this.rebuild && log.compressed) {
        entry = await this.appendEntry(log, currentStat, paths)
      }
      if (entry === null) entry = await this.rebuildEntry(log, currentStat, paths)
      if (entry !== null) entry.dir = paths.dir
      return entry
    } catch (error) {
      if (isAbortError(error)) throw error
      this.stats.failed += 1
      return null
    } finally {
      await fs.rm(paths.lock, { force: true }).catch(() => {})
    }
  }

  async rebuildEntry(log, stat, paths) {
    let text
    if (log.compressed) {
      const buffer = await fs.readFile(log.file, this.signal ? { signal: this.signal } : undefined)
      const decoded = decompressZstdFrames(buffer, { signal: this.signal, recoverTornTail: false })
      // A torn trailing frame belongs to crash recovery; the full scan owns it.
      if (decoded.ignoredTailBytes > 0) {
        this.note(`${log.sessionDir}: not cached, the log has an incomplete trailing frame`)
        return null
      }
      text = decoded.buffer.toString('utf8')
    } else {
      text = await fs.readFile(log.file, 'utf8')
    }
    const indexer = new SessionIndexer()
    indexer.bloom = new BloomSignature(bloomBitsForBytes(stat.size))
    const remainder = indexer.indexLines(text)
    // A file that ends mid-line could still grow into that line; leave it uncached.
    if (remainder.length > 0) {
      this.note(`${log.sessionDir}: not cached, the log ends mid-line`)
      return null
    }
    indexer.flushFrames()
    const datBytes = indexer.frames.length === 0 ? Buffer.alloc(0) : Buffer.concat(indexer.frames)
    const prefixBytes = Math.min(stat.size, PREFIX_HASH_BYTES)
    const source = {
      key: `${log.workspaceDir}/${log.sessionDir}`,
      file: path.basename(log.file),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      prefixBytes,
      prefixHash: await hashPrefix(log.file, prefixBytes),
    }
    let generation = 1
    try {
      const previous = decodeMeta(await fs.readFile(paths.meta))
      if (Number.isSafeInteger(previous.meta.generation)) generation = previous.meta.generation + 1
    } catch {
      // No readable previous entry: start again at generation 1.
    }
    const meta = indexer.toMeta(source, generation, datBytes.length)
    await writeFileAtomic(path.join(paths.dir, meta.datFile), datBytes)
    await writeFileAtomic(paths.meta, encodeMeta(meta, indexer.bloomBytes()))
    await this.removeOtherGenerations(paths, meta.datFile)
    this.stats.rebuilt += 1
    return { log, meta, bloom: indexer.bloomReliable ? indexer.bloom : null, summary: summaryFromMeta(meta) }
  }

  async appendEntry(log, stat, paths) {
    const skip = (reason) => {
      this.note(`${log.sessionDir}: rebuilt instead of appended (${reason})`)
      return null
    }
    let current
    try {
      const buffer = await fs.readFile(paths.meta)
      current = decodeMeta(buffer)
    } catch {
      return null
    }
    const { meta } = current
    if (meta.source.file !== path.basename(log.file)) return skip('the log file changed')
    if (stat.size <= meta.source.size) return skip('the log did not grow')
    if (stat.size < meta.source.prefixBytes) return skip('the log shrank')
    if ((await hashPrefix(log.file, meta.source.prefixBytes)) !== meta.source.prefixHash) return skip('the log prefix changed')
    const oldDat = path.join(paths.dir, meta.datFile)
    let oldBytes
    try {
      oldBytes = await fs.readFile(oldDat)
    } catch {
      return skip('the data file is missing')
    }
    if (oldBytes.length !== meta.datBytes) return skip('the data file size differs')
    const tail = await readRange(log.file, meta.source.size, stat.size)
    const split = splitZstdFrames(tail)
    if (split.ignoredTailBytes > 0 || split.frames.length === 0) return skip('no complete new frame')
    const decoded = decompressZstdFrames(tail, { signal: this.signal, recoverTornTail: false })
    const indexer = SessionIndexer.fromMeta(meta, current.bloom)
    const remainder = indexer.indexLines(decoded.buffer.toString('utf8'))
    if (remainder.length > 0) return skip('the log ends mid-line')
    indexer.flushFrames()
    const datBytes = indexer.frames.length === 0 ? oldBytes : Buffer.concat([oldBytes, ...indexer.frames])
    const source = { ...meta.source, size: stat.size, mtimeMs: stat.mtimeMs }
    const generation = (Number.isSafeInteger(meta.generation) ? meta.generation : 0) + 1
    const next = indexer.toMeta(source, generation, datBytes.length)
    const wanted = bloomBitsForBytes(stat.size)
    if (next.bloomReliable && wanted > indexer.bloom.bits) {
      // The session outgrew its signature; rebuild it from the stored text.
      const plain = decompressZstdFrames(datBytes, { signal: this.signal, recoverTornTail: false }).buffer
      const bloom = new BloomSignature(wanted)
      forEachRecord(plain, (_seq, _time, _code, text) => bloom.addFolded(foldText(text)))
      indexer.bloom = bloom
    }
    await writeFileAtomic(path.join(paths.dir, next.datFile), datBytes)
    await writeFileAtomic(paths.meta, encodeMeta(next, indexer.bloomBytes()))
    await this.removeOtherGenerations(paths, next.datFile)
    this.stats.appended += 1
    return { log, meta: next, bloom: indexer.bloomReliable ? indexer.bloom : null, summary: summaryFromMeta(next) }
  }

  async removeOtherGenerations(paths, keep) {
    try {
      const files = await fs.readdir(paths.dir)
      const prefix = `${path.basename(paths.base)}.dat.`
      for (const file of files) {
        if (file === keep) continue
        if (file.startsWith(prefix) || file.startsWith(`${path.basename(paths.base)}.meta.tmp-`)) {
          await fs.rm(path.join(paths.dir, file), { force: true }).catch(() => {})
        }
      }
    } catch {
      // Leaving an old generation behind is harmless.
    }
  }

  /** Forget one entry so the next call rebuilds it. */
  async invalidate(log) {
    const paths = this.pathsFor(log)
    await fs.rm(paths.meta, { force: true }).catch(() => {})
    await this.removeOtherGenerations(paths, '')
  }

  /** Delete cache files of sessions that no longer have a log. */
  async prune(logs) {
    const known = new Set(logs.map((log) => `${log.workspaceDir}/${log.sessionDir}`))
    const root = path.join(this.dir, `v${CACHE_FORMAT}`)
    let removed = 0
    let workspaces
    try {
      workspaces = await fs.readdir(root, { withFileTypes: true })
    } catch {
      return 0
    }
    for (const workspace of workspaces) {
      if (!workspace.isDirectory()) continue
      const workspacePath = path.join(root, workspace.name)
      let files
      try {
        files = await fs.readdir(workspacePath)
      } catch {
        continue
      }
      const groups = new Map()
      for (const file of files) {
        const match = /^(.*?)\.(?:meta|lock|dat\.\d+)$/.exec(file)
        const key = match === null ? null : match[1]
        if (key === null) continue
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(file)
      }
      for (const [key, group] of groups) {
        if (known.has(`${workspace.name}/${key}`)) continue
        for (const file of group) {
          await fs.rm(path.join(workspacePath, file), { force: true }).catch(() => {})
        }
        removed += 1
      }
    }
    return removed
  }
}
