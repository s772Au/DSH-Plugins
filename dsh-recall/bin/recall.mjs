#!/usr/bin/env node
/**
 * Terminal interface to DSH's session history.
 *
 * The CLI uses the same core as the Host `recall` tool. It never modifies a
 * session log. When the derived search cache is enabled (the default) it may
 * create cache files under the recall cache directory; pass --no-cache or set
 * DSH_RECALL_NO_CACHE=1 to keep every run purely read-only.
 */

import process from 'node:process'
import path from 'node:path'
import {
  RecallCache,
  RecallError,
  defaultSessionsRoot,
  discoverSessionLogs,
  formatListResult,
  formatReadResult,
  formatSearchResult,
  listHistory,
  readHistoryEvent,
  resolveCacheConfig,
  searchHistory,
} from '../lib/recall-core.mjs'

const HELP = `Recall — read-only search across DSH session history.

Usage:
  recall search <query...> [--or <query>]... [--session <id>] [--limit <n>] [--cwd <dir>] [--json]
  recall list [--limit <n>] [--cwd <dir>] [--json]
  recall read <session-id> <seq> [--before <n>] [--after <n>] [--text] [--max-chars <n>] [--json]
  recall index [--rebuild] [--budget-ms <n>] [--quiet] [--json]

Commands:
  search   Literal, case-insensitive, whitespace-flexible search across all
           persisted sessions (including shadowed/replaced history). Repeat
           --or to search several alternatives at once (logical OR).
           Without --session: best matching event from each matching session.
           With --session: individual matching events from that session.
  list     List sessions by most recent activity.
  read     Print one full raw event as JSON (or only its text with --text)
           and summaries of its neighbors.
  index    Build or refresh the derived search cache for every session log.

Options:
  --session <id>   Restrict search to one session (or discover ids with list).
  --or <query>     Another alternative for search; may be repeated (max 8).
  --limit <n>      search: 1-50, default 10. list: 1-100, default 20.
  --cwd <dir>      search/list: only sessions whose working directory is <dir>.
  --before <n>     read: preceding events to summarize, 0-50, default 2.
  --after <n>      read: following events to summarize, 0-50, default 2.
  --text           read: print the target event's searchable text, not its JSON.
  --max-chars <n>  read with --text: maximum characters, 1-100000, default 20000.
  --json           Emit the structured result as JSON.
  --root <dir>     Sessions directory. Defaults to
                   $DSH_RECALL_SESSIONS_ROOT, then $DSH_HOME/sessions,
                   then ~/.dsh/sessions.
  --no-cache       Do not read or write the search cache (pure full scan).
  --cache-dir <d>  Search cache directory. Defaults to <sessions>/../recall-cache,
                   or $DSH_RECALL_CACHE_DIR when --root is not given.
  --budget-ms <n>  search/list: time spent building cache entries, default 15000.
                   index: unlimited by default.
  --rebuild        index: ignore existing entries and rebuild them.
  --stats          Print timing and cache statistics to stderr.
  --quiet          index: print nothing on success.
  -h, --help       Show this help.

The standalone CLI reads persisted logs only. The Host recall tool also sees
live in-memory session events. Session logs are never written or modified.

In a DSH model shell call, run the CLI through $env:DSH_RECALL_BIN (for
example: & $env:DSH_RECALL_BIN search "term"). Persistent interactive
terminals do not inherit DSH shell variables; invoke this script by its path.
`

class UsageError extends Error {}

const VALUED = new Set([
  '--root', '--session', '-s', '--limit', '-l', '--before', '--after',
  '--or', '--cwd', '--max-chars', '--cache-dir', '--budget-ms',
])
const FLAGS = new Set(['--json', '--text', '--no-cache', '--stats', '--rebuild', '--quiet'])

function parseNumberOption(name, raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new UsageError(`${name} expects a non-negative integer`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new UsageError(`${name} is too large`)
  return value
}

function parseArgs(argv) {
  const positional = []
  const options = { json: false, text: false, noCache: false, stats: false, rebuild: false, quiet: false, or: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--') {
      positional.push(...argv.slice(index + 1))
      break
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (FLAGS.has(arg)) {
      if (arg === '--json') options.json = true
      else if (arg === '--text') options.text = true
      else if (arg === '--no-cache') options.noCache = true
      else if (arg === '--stats') options.stats = true
      else if (arg === '--rebuild') options.rebuild = true
      else if (arg === '--quiet') options.quiet = true
      continue
    }
    if (arg.startsWith('-') && arg !== '-') {
      const equals = arg.indexOf('=')
      const name = equals === -1 ? arg : arg.slice(0, equals)
      if (!VALUED.has(name)) throw new UsageError(`unknown option ${name}`)
      let value = equals === -1 ? undefined : arg.slice(equals + 1)
      if (value === undefined) {
        const next = argv[index + 1]
        if (next === undefined || next.startsWith('-')) throw new UsageError(`${name} requires a value`)
        index += 1
        value = next
      }
      const isPath = name === '--root' || name === '--session' || name === '-s' || name === '--cwd' || name === '--cache-dir'
      if (value.length === 0 || (isPath && value.trim().length === 0)) {
        throw new UsageError(`${name} requires a non-empty value`)
      }
      switch (name) {
        case '--root':
          options.root = value
          break
        case '--session':
        case '-s':
          options.session = value
          break
        case '--limit':
        case '-l':
          options.limit = parseNumberOption('--limit', value)
          break
        case '--before':
          options.before = parseNumberOption('--before', value)
          break
        case '--after':
          options.after = parseNumberOption('--after', value)
          break
        case '--or':
          options.or.push(value)
          break
        case '--cwd':
          options.cwd = value
          break
        case '--max-chars':
          options.maxChars = parseNumberOption('--max-chars', value)
          break
        case '--cache-dir':
          options.cacheDir = value
          break
        case '--budget-ms':
          options.budgetMs = parseNumberOption('--budget-ms', value)
          break
        default:
          throw new UsageError(`unknown option ${name}`)
      }
      continue
    }
    positional.push(arg)
  }
  return { positional, options }
}

function rejectUnsupported(options, allowedValued, allowedFlags) {
  for (const name of ['session', 'limit', 'before', 'after', 'root', 'or', 'cwd', 'maxChars', 'cacheDir', 'budgetMs']) {
    if (options[name] !== undefined && (options[name].length !== 0 || name !== 'or') && !allowedValued.includes(name)) {
      throw new UsageError(`option --${name} is not valid for this command`)
    }
  }
  for (const name of ['text', 'rebuild', 'quiet']) {
    if (options[name] && !allowedFlags.includes(name)) {
      throw new UsageError(`option --${name} is not valid for this command`)
    }
  }
}

function cacheOption(options) {
  if (options.noCache) return false
  const option = {}
  if (options.cacheDir !== undefined) option.dir = options.cacheDir
  if (options.budgetMs !== undefined) option.budgetMs = options.budgetMs
  return option
}

function describeCache(result) {
  if (result.cache === null) return 'cache off'
  const stats = result.cache
  return `cache fresh=${stats.fresh} rebuilt=${stats.rebuilt} appended=${stats.appended} failed=${stats.failed} locked=${stats.locked} deferred=${stats.deferred} pruned=${stats.pruned} scanned=${stats.scanned} build=${stats.spentMs}ms`
}

async function runIndex(options, sessionsRoot) {
  const config = resolveCacheConfig(
    { cache: cacheOption(options), sessionsRoot, sessionsRootIsDefault: options.root === undefined },
    process.env,
  )
  if (config === null) {
    throw new UsageError('the search cache is disabled (--no-cache or DSH_RECALL_NO_CACHE)')
  }
  const cache = new RecallCache({
    ...config,
    budgetMs: options.budgetMs ?? Number.POSITIVE_INFINITY,
    rebuild: options.rebuild,
  })
  const release = await cache.acquireIndexLock()
  if (release === null) {
    return { output: options.quiet ? '' : 'Another recall index run is already in progress.\n', code: 0 }
  }
  const started = performance.now()
  try {
    const logs = await discoverSessionLogs(sessionsRoot)
    const entries = await cache.prepare(logs)
    const pruned = await cache.prune(logs)
    const result = {
      root: sessionsRoot,
      cacheDir: config.dir,
      logs: logs.length,
      indexed: entries.size,
      pruned,
      stats: cache.stats,
      spentMs: Math.round(cache.spentMs),
      elapsedMs: Math.round(performance.now() - started),
    }
    if (options.quiet) return { output: '', code: 0 }
    const text = `Indexed ${result.indexed} of ${result.logs} session log(s) in ${(result.elapsedMs / 1000).toFixed(1)}s `
      + `(rebuilt ${cache.stats.rebuilt}, appended ${cache.stats.appended}, fresh ${cache.stats.fresh}, `
      + `failed ${cache.stats.failed}, locked ${cache.stats.locked}, deferred ${cache.stats.deferred}); `
      + `pruned ${pruned} stale entr${pruned === 1 ? 'y' : 'ies'}.\nCache: ${config.dir}\n`
    return { output: options.json ? `${JSON.stringify(result, null, 2)}\n` : text, code: 0 }
  } finally {
    await release()
  }
}

async function run(argv) {
  if (argv.length === 0) return { output: HELP, code: 0 }
  let parsed
  try {
    parsed = parseArgs(argv)
  } catch (error) {
    if (error instanceof UsageError) return { output: `recall: ${error.message}\n\n${HELP}`, code: 2, stderr: true }
    throw error
  }
  const { positional, options } = parsed
  const [command, ...args] = positional
  if (options.help || command === 'help') return { output: HELP, code: 0 }
  if (!['search', 'list', 'read', 'index'].includes(command)) {
    return { output: `recall: unknown or missing command "${command ?? ''}"\n\n${HELP}`, code: 2, stderr: true }
  }

  const started = performance.now()
  try {
    const sessionsRoot = options.root !== undefined ? path.resolve(options.root) : defaultSessionsRoot()
    let result
    let text
    if (command === 'index') {
      rejectUnsupported(options, ['root', 'cacheDir', 'budgetMs'], ['rebuild', 'quiet'])
      if (args.length > 0) throw new UsageError('index takes no positional arguments')
      return await runIndex(options, sessionsRoot)
    }
    if (command === 'search') {
      rejectUnsupported(options, ['session', 'limit', 'root', 'or', 'cwd', 'cacheDir', 'budgetMs'], [])
      const queries = []
      if (args.join(' ').trim().length > 0) queries.push(args.join(' '))
      queries.push(...options.or)
      if (queries.length === 0) throw new UsageError('search needs a query')
      result = await searchHistory({
        sessionsRoot,
        sessionsRootIsDefault: options.root === undefined,
        query: queries.length === 1 ? queries[0] : queries,
        sessionId: options.session,
        limit: options.limit,
        workspace: options.cwd,
        cache: cacheOption(options),
      })
      text = formatSearchResult(result)
    } else if (command === 'list') {
      rejectUnsupported(options, ['limit', 'root', 'cwd', 'cacheDir', 'budgetMs'], [])
      if (args.length > 0) throw new UsageError('list takes no positional arguments')
      result = await listHistory({
        sessionsRoot,
        sessionsRootIsDefault: options.root === undefined,
        limit: options.limit,
        workspace: options.cwd,
        cache: cacheOption(options),
      })
      text = formatListResult(result)
    } else {
      rejectUnsupported(options, ['before', 'after', 'root', 'maxChars', 'cacheDir'], ['text'])
      if (args.length !== 2) throw new UsageError('read expects <session-id> <seq>')
      if (!/^\d+$/.test(args[1])) throw new UsageError('seq must be a non-negative integer')
      const seq = Number(args[1])
      if (!Number.isSafeInteger(seq)) throw new UsageError('seq is too large')
      result = await readHistoryEvent({
        sessionsRoot,
        sessionId: args[0],
        seq,
        before: options.before,
        after: options.after,
      })
      text = formatReadResult(result, {
        markdown: false,
        format: options.text ? 'text' : 'raw',
        maxChars: options.maxChars,
      })
    }
    if (options.stats) {
      const elapsed = Math.round(performance.now() - started)
      process.stderr.write(`recall: ${elapsed}ms; ${describeCache(result)}\n`)
    }
    return { output: options.json ? JSON.stringify(result, null, 2) : text, code: 0 }
  } catch (error) {
    if (error instanceof UsageError) return { output: `recall: ${error.message}\n\n${HELP}`, code: 2, stderr: true }
    const prefix = error instanceof RecallError ? `${error.code}: ` : ''
    let text = `recall: ${prefix}${error instanceof Error ? error.message : String(error)}\n`
    if (error instanceof RecallError && error.code === 'SESSION_NOT_FOUND') {
      text += 'Hint: run "recall list" to discover session ids.\n'
    }
    return { output: text, code: 1, stderr: true }
  }
}

const result = await run(process.argv.slice(2))
if (result.stderr) process.stderr.write(result.output)
else if (result.output.length > 0) process.stdout.write(result.output.endsWith('\n') ? result.output : `${result.output}\n`)
process.exitCode = result.code
