/**
 * DSH Recall plugin (Host half).
 *
 * Registers one read-only `recall` tool for every Agent and exposes the
 * bundled terminal CLI path as DSH_RECALL_BIN when the shell-env service is
 * mounted. History access is read-only. A derived search cache under the DSH
 * home (see lib/recall-cache.mjs) may be written to speed up repeat searches;
 * it never changes results and can be turned off with DSH_RECALL_NO_CACHE=1
 * or `cache: false`.
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  RecallError,
  defaultSessionsRoot,
  formatListResult,
  formatReadResult,
  formatSearchResult,
  listHistory,
  readHistoryEvent,
  searchHistory,
} from './lib/recall-core.mjs'

export const name = 'dsh-recall'

/** `sessions` supplies live in-memory snapshots; `tools` receives `recall`. */
export const inject = ['tools', 'sessions']

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const TERMINAL_CLI = path.join(PLUGIN_DIR, 'bin', process.platform === 'win32' ? 'recall.cmd' : 'recall')
const CLI_SCRIPT = path.join(PLUGIN_DIR, 'bin', 'recall.mjs')
const WARM_UP_DELAY_MS = 3000
const MAX_READ_TEXT_CHARS = 100000

const TOOL_DESCRIPTION = [
  'Read-only recall over all readable history in this DSH home (this session, other workspaces, subagents, shadowed/log-only events).',
  'search: literal, case-insensitive, whitespace-flexible text in messages, tool calls/results, todos, and turn errors (excludes reasoning, images, titles); pass one distinctive keyword or phrase, or an array of up to 8 alternatives (logical OR); omit session_id for each matching session’s best event, or pass it for individual events.',
  'scope "workspace" limits search/list to sessions in this conversation’s working directory; the default is every session.',
  'list: recent sessions. read: full raw event JSON (may be large), or format "text" for only its searchable text within max_chars, plus neighbor summaries.',
  'Use returned session_id and seq to follow up. Recall never edits history.',
  `DSH model shell: & $env:DSH_RECALL_BIN search "term". Persistent terminal: & "${TERMINAL_CLI}" search "term".`,
].join(' ')

const RECALL_PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['search', 'list', 'read'],
      description: 'Operation to perform: search history, list sessions, or read one event.',
    },
    query: {
      anyOf: [
        { type: 'string' },
        { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8 },
      ],
      description: 'For action=search (required): a distinctive keyword or short exact phrase, or up to 8 alternatives combined with OR. Literal, case-insensitive; spaces match any whitespace run. No regex, wildcard, boolean, or semantic matching.',
    },
    session_id: {
      type: 'string',
      description: 'search: optional session id limiting the search to that session and returning individual matching events; omit to search every session. read: required target session id.',
    },
    seq: {
      type: 'integer',
      description: 'For action=read: target event seq from a search hit (required, non-negative integer). The raw event may be large and include reasoning or media.',
    },
    limit: {
      type: 'integer',
      description: 'search: maximum sessions without session_id, or events with session_id (1-50, default 10). list: maximum sessions (1-100, default 20).',
    },
    before: {
      type: 'integer',
      description: 'For action=read: number of preceding raw events to summarize (0-50, default 2).',
    },
    after: {
      type: 'integer',
      description: 'For action=read: number of following raw events to summarize (0-50, default 2).',
    },
    scope: {
      type: 'string',
      enum: ['all', 'workspace'],
      description: 'For search and list: "all" (default) covers every session in this DSH home; "workspace" only sessions whose working directory is this conversation\'s.',
    },
    format: {
      type: 'string',
      enum: ['raw', 'text'],
      description: 'For action=read: "raw" (default) prints the full event JSON; "text" prints only its searchable text, capped by max_chars.',
    },
    max_chars: {
      type: 'integer',
      description: 'For action=read with format "text": maximum characters of the target text (1-100000, default 20000).',
    },
  },
  required: ['action'],
  additionalProperties: false,
}

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function isActiveToolCallEvent(event, callId) {
  if (callId === undefined || !event || typeof event !== 'object') return false
  if (event.type === 'tool/call') return String(event.data?.callId) === callId
  if (event.type === 'tool/result') return String(event.data?.message?.toolCallId) === callId
  return false
}

function withoutActiveToolCallBlock(event, callId) {
  if (callId === undefined || !event || event.type !== 'assistant/message') return event
  const content = event.data?.message?.content
  if (!Array.isArray(content)) return event
  let changed = false
  const filtered = content.filter((block) => {
    const active = block && typeof block === 'object' && block.type === 'tool-call' && String(block.id) === callId
    if (active) changed = true
    return !active
  })
  if (!changed) return event
  return {
    ...event,
    data: {
      ...event.data,
      message: { ...event.data.message, content: filtered },
    },
  }
}

/**
 * Snapshot live sessions for one call. With a session id only that session is
 * read; without one every live session is.
 */
async function collectLiveSessions(ctx, signal, activeCallId, sessionId) {
  let sessions
  if (sessionId === undefined) {
    sessions = ctx.sessions.list()
  } else {
    const one = typeof ctx.sessions.get === 'function'
      ? ctx.sessions.get(sessionId)
      : ctx.sessions.list().find((session) => session.id === sessionId)
    sessions = one === undefined ? [] : [one]
  }
  const liveSessions = []
  const warnings = []
  for (const session of sessions) {
    if (signal?.aborted) {
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      throw error
    }
    try {
      const snapshot = await session.readEvents()
      // DSH logs the in-flight assistant tool-call block and tool/call before
      // executing it. Without removing both, every search would match its own
      // query arguments in the caller session and could never truthfully say
      // "no matches". Keep ordinary assistant text from the same message.
      const events = []
      for (const event of snapshot) {
        if (isActiveToolCallEvent(event, activeCallId)) continue
        events.push(withoutActiveToolCallBlock(event, activeCallId))
      }
      liveSessions.push({ header: session.header, events })
    } catch (error) {
      warnings.push(`could not snapshot live session ${session.id}: ${messageOf(error)}`)
    }
  }
  return { liveSessions, warnings }
}

function shortText(value, max = 80) {
  if (typeof value !== 'string') return ''
  const flat = value.replace(/\s+/gu, ' ').trim()
  const chars = Array.from(flat)
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : flat
}

function presentCall(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  if (args.action === 'search') {
    const queries = Array.isArray(args.query) ? args.query : [args.query]
    const first = shortText(queries[0])
    const more = queries.length > 1 ? ` (+${queries.length - 1} more)` : ''
    return { card: 'generic', kind: 'search', title: first ? `Recall: ${first}${more}` : 'Recall history', rawInput: args }
  }
  if (args.action === 'list') {
    return { card: 'generic', kind: 'search', title: 'Recall session list', rawInput: args }
  }
  if (args.action === 'read') {
    return { card: 'generic', kind: 'read', title: `Recall event ${String(args.seq ?? '')}`.trim(), rawInput: args }
  }
  return undefined
}

function cacheOption(config) {
  if (config?.cache === false) return false
  const option = {}
  if (typeof config?.cacheDir === 'string' && config.cacheDir.trim().length > 0) option.dir = config.cacheDir.trim()
  if (Number.isFinite(config?.indexBudgetMs) && config.indexBudgetMs >= 0) option.budgetMs = config.indexBudgetMs
  return option
}

function resolveWorkspace(scope, exec, config) {
  const effective = scope === undefined ? config?.defaultScope : scope
  if (effective === undefined || effective === null || effective === 'all') return undefined
  if (effective !== 'workspace') {
    throw new RecallError('INVALID_ARGUMENT', 'scope must be "all" or "workspace"')
  }
  const cwd = exec.agent?.session?.header?.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) {
    throw new RecallError('INVALID_ARGUMENT', 'scope "workspace" needs the calling conversation to have a working directory')
  }
  return cwd
}

function createToolDefinition(ctx, config) {
  return {
    name: 'recall',
    host: 'independent',
    description: TOOL_DESCRIPTION,
    parameters: RECALL_PARAMETERS,
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    presentCall,
    async execute(args, exec) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new RecallError('INVALID_ARGUMENT', 'recall expects an argument object')
      }
      const sessionsRoot = defaultSessionsRoot(process.env)
      const activeCallId = exec.callId === undefined ? undefined : String(exec.callId)
      const liveSessions = async (sessionId) => {
        return collectLiveSessions(ctx, exec.signal, activeCallId, sessionId)
      }
      const common = {
        sessionsRoot,
        liveSessions,
        signal: exec.signal,
        cache: cacheOption(config),
      }
      if (args.action === 'search') {
        const result = await searchHistory({
          ...common,
          query: args.query,
          sessionId: args.session_id,
          limit: args.limit,
          workspace: resolveWorkspace(args.scope, exec, config),
        })
        return formatSearchResult(result)
      }
      if (args.action === 'list') {
        const result = await listHistory({
          ...common,
          limit: args.limit,
          workspace: resolveWorkspace(args.scope, exec, config),
        })
        return formatListResult(result)
      }
      if (args.action === 'read') {
        if (args.format !== undefined && args.format !== 'raw' && args.format !== 'text') {
          throw new RecallError('INVALID_ARGUMENT', 'format must be "raw" or "text"')
        }
        if (args.max_chars !== undefined
          && (!Number.isSafeInteger(args.max_chars) || args.max_chars < 1 || args.max_chars > MAX_READ_TEXT_CHARS)) {
          throw new RecallError('INVALID_ARGUMENT', `max_chars must be an integer from 1 to ${MAX_READ_TEXT_CHARS}`)
        }
        const result = await readHistoryEvent({
          ...common,
          sessionId: args.session_id,
          seq: args.seq,
          before: args.before,
          after: args.after,
        })
        return formatReadResult(result, { format: args.format, maxChars: args.max_chars })
      }
      throw new RecallError('INVALID_ARGUMENT', 'action must be "search", "list", or "read"')
    },
  }
}

/** Start the detached CLI that refreshes stale cache entries after startup. */
function startWarmUp(config) {
  if (config?.warmUp === false || config?.cache === false) return undefined
  if (process.env.DSH_RECALL_NO_CACHE === '1' || process.env.DSH_RECALL_NO_CACHE === 'true') return undefined
  const timer = setTimeout(() => {
    try {
      const child = spawn(process.execPath, [CLI_SCRIPT, 'index', '--quiet'], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      child.on('error', () => {})
      child.unref()
    } catch {
      // Warm-up is an optimization; the tool builds what it needs on demand.
    }
  }, WARM_UP_DELAY_MS)
  if (typeof timer.unref === 'function') timer.unref()
  return timer
}

/**
 * Install the Recall tool, the terminal-path environment contributor, and the
 * optional cache warm-up.
 * @param {object} ctx Cordis Host context.
 * @param {{cache?: boolean, cacheDir?: string, indexBudgetMs?: number, warmUp?: boolean, defaultScope?: 'all'|'workspace'}} [config]
 */
export function apply(ctx, config) {
  const tool = createToolDefinition(ctx, config)
  ctx.effect(() => ctx.tools.register(tool), 'recall: model tool')

  // Optional integration: profiles without ctx.shellEnv still get the tool.
  ctx.inject(['shellEnv'], (scope) => {
    scope.effect(() => scope.shellEnv.register({
      name: 'dsh-recall',
      variables: {
        DSH_RECALL_BIN: {
          description: 'Absolute path to the read-only DSH Recall history CLI (recall.cmd on Windows).',
        },
      },
      resolve: () => ({ DSH_RECALL_BIN: TERMINAL_CLI }),
    }), 'recall: DSH_RECALL_BIN')
  })

  ctx.effect(() => {
    const timer = startWarmUp(config)
    return () => {
      if (timer !== undefined) clearTimeout(timer)
    }
  }, 'recall: cache warm-up')
}
