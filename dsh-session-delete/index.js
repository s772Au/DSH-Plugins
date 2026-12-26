/**
 * Host half of @local/dsh-session-delete.
 *
 * DSH has no session-deletion seam: its persistence, query and workspace
 * services only append, read, archive, and pin. This plugin therefore owns the
 * small amount of cleanup itself and exposes it to the browser half through an
 * owner-only exact route on the existing Web server.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

/** Owner-only route the browser half POSTs `{ sessionId }` to. */
export const DELETE_PATH = '/_dsh/session-delete/delete'

/** Smallest body we ever need for one session id. */
const MAX_BODY_BYTES = 4096

/** Cordis attaches effect metadata under this stable symbol. */
const CORDIS_EFFECT = Symbol.for('cordis.effect')

/** The Web host is the one service this plugin cannot work without. */
export const inject = ['webServer']

/** A failure with an HTTP status and a stable code for the browser half. */
class DeleteFailure extends Error {
  constructor(code, status, message, extra = {}) {
    const { cause, ...details } = extra
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'DeleteFailure'
    this.code = code
    this.status = status
    this.extra = details
  }
}

function sendJson(res, status, body, headers = {}) {
  if (res.writableEnded) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
    ...headers,
  })
  res.end(text)
}

function mediaTypeOf(header) {
  return String(header ?? '').split(';', 1)[0].trim().toLowerCase()
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > MAX_BODY_BYTES) {
      throw new DeleteFailure('invalid-request', 413, 'request body is too large')
    }
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function validateSessionId(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) {
    throw new DeleteFailure('invalid-request', 400, 'sessionId must be a non-empty string')
  }
  if (raw.includes('\0')) {
    throw new DeleteFailure('invalid-request', 400, 'sessionId contains a null character')
  }
  return raw
}

/**
 * JSONL persistence encodes every session id into one safe directory segment.
 * Mirrors `encodeSegment` from dsh-session-persistence-jsonl so the plugin can
 * prove that the directory it is about to remove is the session's own slot.
 */
export function encodeSegment(raw) {
  if (typeof raw !== 'string' || raw.length === 0) throw new TypeError('cannot encode an empty session id')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

function isJsonlBackend(persistence, snapshot) {
  const kind = snapshot?.location?.kind
  if (kind !== undefined) return kind === 'jsonl'
  return /jsonl/i.test(persistence?.constructor?.name ?? '')
}

function stillLive(ctx, sessionId) {
  return Boolean(ctx.get('sessions')?.get(sessionId) ?? ctx.get('agents')?.get(sessionId))
}

/**
 * Unload the live Agent for one idle session.
 *
 * Session Controller owns its Agent handles, and DSH exposes no per-session
 * unload API. The handles are Cordis effects labelled by Agent Loop:
 * `agentLoop.lifecycle(<sessionId>)` on the caller's fiber and
 * `agentLoop.scope(<sessionId>)` on the loop's fiber. Disposing that effect is
 * the same teardown an owner unload performs (stop, remove from the session
 * store, close the write handle, emit agent/session disposal). This is guarded
 * and best-effort: if a future DSH stops exposing those labels, deletion
 * refuses a live session instead of risking a silently resurrected log.
 */
export async function releaseLiveAgent(ctx, sessionId) {
  const lifecycle = `agentLoop.lifecycle(${sessionId})`
  const scope = `agentLoop.scope(${sessionId})`
  const labels = new Set([lifecycle, scope])
  const matching = []
  let registry
  try {
    registry = ctx.registry
  } catch {
    return { found: false, errors: [] }
  }
  if (registry === undefined || typeof registry.values !== 'function') {
    return { found: false, errors: [] }
  }
  for (const runtime of registry.values()) {
    let fibers
    try {
      fibers = runtime?.fibers
    } catch {
      continue
    }
    if (fibers === undefined || typeof fibers[Symbol.iterator] !== 'function') continue
    for (const fiber of fibers) {
      let disposables
      try {
        disposables = fiber?._disposables
      } catch {
        continue
      }
      if (disposables === undefined || typeof disposables[Symbol.iterator] !== 'function') continue
      for (const dispose of disposables) {
        if (typeof dispose !== 'function') continue
        let meta
        try {
          meta = dispose[CORDIS_EFFECT]
        } catch {
          continue
        }
        if (meta?.label !== undefined && labels.has(meta.label)) {
          matching.push({ dispose, label: meta.label })
        }
      }
    }
  }
  if (matching.length === 0) return { found: false, errors: [] }
  // Prefer the owner lifecycle; fall back to the scope effect if needed.
  matching.sort((left, right) => Number(left.label !== lifecycle) - Number(right.label !== lifecycle))
  const errors = []
  for (const { dispose } of matching) {
    try {
      await dispose()
    } catch (error) {
      errors.push(error)
    }
    if (!stillLive(ctx, sessionId)) break
  }
  return { found: true, errors }
}

async function cleanWorkspaceRegistry(ctx, sessionId, warnings) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) {
    warnings.push({ code: 'workspace-unavailable', message: 'Workspace registry is not mounted' })
    return false
  }
  let clean = true
  if (typeof registry.unarchiveSession === 'function') {
    try {
      await registry.unarchiveSession(sessionId)
    } catch (error) {
      clean = false
      warnings.push({ code: 'workspace-unarchive', message: String(error?.message ?? error) })
    }
  }
  if (typeof registry.unpinSession === 'function') {
    try {
      await registry.unpinSession(sessionId)
    } catch (error) {
      clean = false
      warnings.push({ code: 'workspace-unpin', message: String(error?.message ?? error) })
    }
  }
  if (typeof registry.list === 'function') {
    let workspaces = []
    try {
      workspaces = [...registry.list()]
    } catch (error) {
      clean = false
      warnings.push({ code: 'workspace-list', message: String(error?.message ?? error) })
    }
    for (const workspace of workspaces) {
      if (typeof workspace?.detachSession !== 'function') continue
      try {
        await workspace.detachSession(sessionId)
      } catch (error) {
        clean = false
        warnings.push({ code: 'workspace-detach', message: String(error?.message ?? error) })
      }
    }
  }
  return clean
}

async function removeProjectionCache(ctx, sessionId, warnings) {
  const domains = ctx.get('storageDomain')
  if (domains === undefined || typeof domains.get !== 'function') return false
  try {
    const table = domains.get('session_projcache')?.table?.('sessions')
    if (table === undefined || typeof table.delete !== 'function') return false
    return await table.delete(sessionId)
  } catch (error) {
    warnings.push({ code: 'projection-cache', message: String(error?.message ?? error) })
    return false
  }
}

/**
 * Permanently remove one Session visible to the running Harness.
 * @param ctx - hosting Cordis context.
 * @param rawSessionId - wire session id.
 * @returns removed artifacts and non-fatal cleanup warnings.
 */
export async function deleteSession(ctx, rawSessionId) {
  const sessionId = validateSessionId(rawSessionId)
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) {
    throw new DeleteFailure('persistence-unavailable', 503, 'Session persistence is not available')
  }

  let snapshot
  try {
    snapshot = await persistence.stat(sessionId)
  } catch (error) {
    throw new DeleteFailure('internal', 500, 'Could not inspect the session', { cause: error })
  }
  const initialLive = stillLive(ctx, sessionId)
  if (snapshot === undefined && !initialLive) {
    throw new DeleteFailure('not-found', 404, 'Session not found')
  }
  if (!isJsonlBackend(persistence, snapshot)) {
    throw new DeleteFailure(
      'unsupported-persistence',
      501,
      'Only the JSONL session persistence backend is supported',
    )
  }

  // Only the session's own work is considered. Running subagents, jobs, and
  // active schedules targeted at this session answer this waterfall too.
  let activity
  try {
    activity = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
  } catch (error) {
    throw new DeleteFailure('internal', 500, 'Could not check the session activity', { cause: error })
  }
  if (Array.isArray(activity) && activity.length > 0) {
    throw new DeleteFailure('session-active', 409, 'The session still has running work', { activity })
  }

  let evicted = false
  if (initialLive) {
    const release = await releaseLiveAgent(ctx, sessionId)
    if (!release.found || stillLive(ctx, sessionId)) {
      if (release.errors.length > 0) {
        ctx.logger?.warn?.('session-delete: releasing %s failed: %s', sessionId, release.errors.map(String).join('; '))
      }
      throw new DeleteFailure(
        'session-busy',
        409,
        'The session is still loaded by this Harness process. Restart DeepSeek Harness and try again.',
      )
    }
    evicted = true
  }

  try {
    snapshot = await persistence.stat(sessionId)
  } catch (error) {
    throw new DeleteFailure('internal', 500, 'Could not inspect the session after unloading it', { cause: error })
  }

  let logRemoved = false
  if (snapshot !== undefined) {
    const location = snapshot.location
    if (location?.kind !== 'jsonl' || typeof location.path !== 'string') {
      throw new DeleteFailure('unsupported-persistence', 501, 'Only JSONL session logs can be removed')
    }
    const resolved = path.resolve(location.path)
    const sessionDirectory = path.dirname(resolved)
    if (path.basename(sessionDirectory) !== encodeSegment(sessionId)) {
      throw new DeleteFailure('internal', 500, 'Refusing to remove an unexpected session directory')
    }
    try {
      await fs.rm(sessionDirectory, { recursive: true, force: true })
    } catch (error) {
      throw new DeleteFailure('internal', 500, 'Could not remove the session log', { cause: error })
    }
    logRemoved = true
  }

  const warnings = []
  const workspaceClean = await cleanWorkspaceRegistry(ctx, sessionId, warnings)
  const cacheRemoved = await removeProjectionCache(ctx, sessionId, warnings)

  // A live disposal already announced api-session/removed through Session
  // Controller. Cold sessions need the same announcement so open pages drop
  // the row without a reload.
  if (!evicted) {
    try {
      ctx.emit('api-session/removed', sessionId)
    } catch (error) {
      warnings.push({ code: 'removal-notify', message: String(error?.message ?? error) })
    }
  }

  return {
    sessionId,
    removed: {
      log: logRemoved,
      liveAgent: evicted,
      workspaceRegistry: workspaceClean,
      projectionCache: cacheRemoved,
    },
    warnings,
  }
}

async function handleRequest(ctx, req, res, peer) {
  try {
    if (peer?.principal?.kind !== 'owner') {
      sendJson(res, 403, { ok: false, code: 'forbidden', message: 'owner access required' })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: 'method not allowed' }, { allow: 'POST' })
      return
    }
    if (mediaTypeOf(req.headers['content-type']) !== 'application/json') {
      sendJson(res, 415, {
        ok: false,
        code: 'unsupported-media-type',
        message: 'content-type must be application/json',
      })
      return
    }
    let body
    try {
      const text = await readBody(req)
      body = JSON.parse(text)
    } catch (error) {
      if (error instanceof DeleteFailure) throw error
      throw new DeleteFailure('invalid-request', 400, 'request body must be a JSON object')
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new DeleteFailure('invalid-request', 400, 'request body must be a JSON object')
    }
    const value = await deleteSession(ctx, body.sessionId)
    sendJson(res, 200, { ok: true, ...value })
  } catch (error) {
    if (error instanceof DeleteFailure) {
      sendJson(res, error.status, {
        ok: false,
        code: error.code,
        message: error.message,
        ...error.extra,
      })
      return
    }
    ctx.logger?.warn?.('session-delete: unexpected failure: %s', error)
    sendJson(res, 500, {
      ok: false,
      code: 'internal',
      message: 'The session could not be deleted',
    })
  }
}

/**
 * Mount the owner-only deletion route. It belongs to this plugin's fiber, so
 * unloading or disabling the plugin removes the route with it.
 * @param ctx - Host Cordis context.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: DELETE_PATH,
    auth: 'required',
    handler: (req, res, peer) => handleRequest(ctx, req, res, peer),
  }), 'session-delete: POST route')
}
