/**
 * Host half of @local/dsh-subagent-auto-resume.
 *
 * The built-in session-auto-resume bundle deliberately marks only ordinary
 * Sessions: a running subagent's parent decides whether to continue it.
 * This plugin adds the missing durable running markers for continuable
 * subagent Sessions and, after a Host restart, asks the live subagent manager
 * to cold-restore the still-interrupted ones under their existing tree root.
 *
 * The plugin is intentionally dependency-free: DSH bundles its own runtime
 * packages inside the application archive, while a workspace-linked plugin is
 * resolved from its real directory. It only uses public Host services (`ctx.*`)
 * and the same versioned KV-domain storage the built-in plugins use.
 */

export const name = 'subagent-auto-resume'

/** Host services required before the plugin can become active. */
export const inject = ['agents', 'sessions', 'storageDomain', 'subagents', 'sessionQuery']

const DOMAIN = {
  name: 'subagent_auto_resume',
  version: 1,
  tables: {
    running: {
      valueSchema: {
        parse(value) {
          if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            throw new TypeError('subagent auto-resume marker must be an object')
          }
          const depth = value.depth
          if (depth !== undefined && (!Number.isSafeInteger(depth) || depth < 1)) {
            throw new TypeError('subagent auto-resume marker depth must be a positive integer')
          }
          return depth === undefined ? {} : { depth }
        },
      },
    },
  },
}

const DEFAULT_CONTINUATION_TEXT =
  'The Harness was restarted while you were working as a subagent. The user wants you to continue the previous work. '
  + 'Review the conversation, check the outcome of any interrupted tool calls before repeating them, and continue '
  + 'from where you stopped. If you have child agents of your own, any interrupted ones are being resumed automatically '
  + 'too; do not delegate them again merely because of the restart.'

// The built-in auto-resume message predates automatic child recovery and says
// running subagents will not reply on their own. Replace only that sentence,
// while that message still enters a root step, so the root model does not
// duplicate a recovery that is already in flight.
const BUILTIN_SUBAGENT_SENTENCE =
  'Subagents that were running were interrupted too and will not reply on their own; continue them or delegate again if you still need their results.'
const REPLACEMENT_SUBAGENT_SENTENCE =
  'Subagents that were running were interrupted too; interrupted continuable subagents are being resumed automatically. '
  + 'Do not send them a duplicate continuation or delegate the same work again merely because of this restart; their completion notices or messages will arrive in this session.'

const MAX_LINEAGE_DEPTH = 64
const RETRY_DELAY_MS = 2000
const MAX_UNKNOWN_ATTEMPTS = 5
const WAKE_INTERVAL_MS = 1000

class TerminalRecoveryError extends Error {
  constructor(message, cause) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'TerminalRecoveryError'
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function resolveConfig(raw) {
  const input = raw == null ? {} : raw
  if (!isRecord(input)) throw new TypeError('subagent-auto-resume: config must be an object')
  const policy = input.policy ?? 'resume'
  if (policy !== 'resume' && policy !== 'off') {
    throw new TypeError('subagent-auto-resume: policy must be "resume" or "off"')
  }
  const concurrency = input.concurrency ?? 2
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new TypeError('subagent-auto-resume: concurrency must be a positive integer')
  }
  const rewriteRootMessage = input.rewriteRootMessage ?? true
  if (typeof rewriteRootMessage !== 'boolean') {
    throw new TypeError('subagent-auto-resume: rewriteRootMessage must be a boolean')
  }
  const continuationText = input.continuationText ?? DEFAULT_CONTINUATION_TEXT
  if (typeof continuationText !== 'string' || continuationText.trim().length === 0) {
    throw new TypeError('subagent-auto-resume: continuationText must be a non-empty string')
  }
  return { policy, concurrency, rewriteRootMessage, continuationText }
}

function depthOf(session) {
  const depth = session.header.delegationDepth
  return Number.isSafeInteger(depth) && depth >= 1 ? depth : 1
}

/**
 * Whether the latest Turn in a balanced Session log was cut off rather than
 * finished intentionally. SessionQuery observations have already added their
 * in-memory `interrupted` closer to a still-open tail. `aborted:parent` is
 * included because SubagentManager uses that exact cause while draining a
 * tree during Host shutdown; an intentional parent stop removes the marker
 * while the plugin is still live.
 */
function isInterruptedLog(events) {
  let state = 'none'
  for (const event of events) {
    if (event.type === 'turn/start') {
      state = 'open'
    } else if (event.type === 'turn/end') {
      const reason = event.data?.reason
      if (reason?.kind === 'interrupted') state = 'interrupted'
      else if (reason?.kind === 'aborted' && (reason.reason?.kind === 'disposed' || reason.reason?.kind === 'parent')) state = 'interrupted'
      else state = 'ended'
    }
  }
  return state === 'open' || state === 'interrupted'
}

function errorCodeOf(error) {
  if (!error || typeof error !== 'object') return undefined
  if (typeof error.code === 'string') return error.code
  if (error.cause && typeof error.cause === 'object' && typeof error.cause.code === 'string') return error.cause.code
  return undefined
}

function causeCodeOf(error) {
  const cause = error && typeof error === 'object' ? error.cause : undefined
  return cause && typeof cause === 'object' && typeof cause.code === 'string' ? cause.code : undefined
}

function describeError(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function disposeObservation(observation) {
  try {
    if (observation && typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]()
  } catch {
    // A lease cleanup failure must not turn into a recovery failure.
  }
}

function rewriteRootResumeMessage(message) {
  if (!message || message.role !== 'user' || message.source?.kind !== 'session-auto-resume') return message
  if (!Array.isArray(message.content)) return message
  let changed = false
  const content = message.content.map((block) => {
    if (block?.type !== 'text' || typeof block.text !== 'string' || !block.text.includes(BUILTIN_SUBAGENT_SENTENCE)) return block
    changed = true
    return { ...block, text: block.text.replace(BUILTIN_SUBAGENT_SENTENCE, REPLACEMENT_SUBAGENT_SENTENCE) }
  })
  return changed ? { ...message, content } : message
}

/**
 * Install the subagent restart-recovery host plugin.
 * @param {object} ctx - Cordis Host context carrying the injected DSH services.
 * @param {object} [rawConfig] - policy, concurrency, rewriteRootMessage, continuationText.
 * @returns {Promise<void>} resolves once the durable marker domain is open and the startup scan is complete.
 */
export async function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  let stopping = false
  let domain
  let writeChain
  let wakeTimer
  const stopController = new AbortController()
  /** @type {Map<string, { childId: string, depth: number, status: 'queued'|'active'|'waiting', nextAt?: number, waitingFor?: string, rootId?: string, attempts: number, lastError?: string }>} */
  const items = new Map()
  const continued = new Set()
  const workers = new Set()

  const log = (level, message, error) => {
    const logger = ctx.logger
    const fn = logger && typeof logger[level] === 'function' ? logger[level].bind(logger) : undefined
    if (fn !== undefined) {
      if (error === undefined) fn(`subagent-auto-resume: ${message}`)
      else fn(`subagent-auto-resume: ${message}`, error)
    }
  }

  const setupGate = Promise.withResolvers()
  writeChain = setupGate.promise

  // Register teardown before the first await so every partial start unwinds.
  ctx.effect(() => async () => {
    stopping = true
    stopController.abort()
    if (wakeTimer !== undefined) clearInterval(wakeTimer)
    await Promise.allSettled([...workers])
    await writeChain.catch(() => {})
    if (domain !== undefined) {
      try {
        await domain.close()
      } catch (error) {
        log('warn', 'closing the storage domain failed', error)
      }
    }
  }, 'subagent-auto-resume: lifecycle')

  function write(operation) {
    if (stopping) return
    const next = writeChain.then(async () => {
      if (domain === undefined) return
      await operation(domain)
    }).catch((error) => {
      log('warn', 'durable marker write failed', error)
    })
    writeChain = next.then(() => undefined, () => undefined)
  }

  function mark(childId, next) {
    write(async (open) => {
      const table = open.table('running')
      const current = table.get(childId)
      if (next === undefined) {
        if (current !== undefined) await table.delete(childId)
      } else if (current === undefined || current.depth !== next.depth) {
        await table.put(childId, next)
      }
    })
  }

  function addItem(childId, depth) {
    if (items.has(childId)) return
    items.set(childId, {
      childId,
      depth: Number.isSafeInteger(depth) && depth >= 1 ? depth : 1,
      status: 'queued',
      nextAt: 0,
      attempts: 0,
    })
  }

  function removeItem(childId) {
    items.delete(childId)
  }

  function forget(childId) {
    removeItem(childId)
    mark(childId, undefined)
  }

  function wait(item, waitingFor, delayMs) {
    item.status = 'waiting'
    item.waitingFor = waitingFor
    item.nextAt = delayMs === undefined ? undefined : Date.now() + delayMs
  }

  function handleError(item, error) {
    const childId = item.childId
    if (stopping || stopController.signal.aborted) return
    const code = errorCodeOf(error)
    const causeCode = causeCodeOf(error)
    const message = describeError(error)
    if (code !== item.lastError) log('debug', `recovering subagent "${childId}" deferred: ${message}`)
    item.lastError = code ?? message

    if (error instanceof TerminalRecoveryError) {
      log('warn', `subagent "${childId}" cannot be resumed automatically: ${message}`)
      forget(childId)
      return
    }
    if (code === 'subagent/not-resumable' || code === 'subagent/unauthorized' || code === 'gateway/bad-request'
      || code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'session/not-found'
      || code === 'SESSION_QUERY_CORRUPT_SESSION') {
      log('warn', `subagent "${childId}" cannot be resumed automatically (${code ?? 'unknown'}): ${message}`)
      forget(childId)
      return
    }
    if (code === 'subagent/delivery-unavailable' || code === 'session/writer-held' || code === 'session/agent-busy'
      || code === 'gateway/cancelled' || causeCode === 'ACTIVATION_LIMIT_REACHED' || causeCode === 'CONTINUATION_UNAVAILABLE'
      || causeCode === 'DRAINING' || causeCode === 'ACTIVATION_CLOSING') {
      wait(item, 'retry', RETRY_DELAY_MS)
      return
    }
    item.attempts += 1
    if (item.attempts < MAX_UNKNOWN_ATTEMPTS) {
      log('warn', `recovering subagent "${childId}" failed (attempt ${item.attempts}); will retry`, error)
      wait(item, 'retry', RETRY_DELAY_MS)
    } else {
      log('warn', `subagent "${childId}" recovery failed after ${item.attempts} attempts; marker forgotten`, error)
      forget(childId)
    }
  }

  /**
   * Walk the durable subagent creation links from the child to its ordinary
   * tree root, releasing every observation lease. The manager validates
   * catalog membership again when the continuation is actually admitted.
   */
  async function resolveRoot(childId, childObservation, signal) {
    let currentObservation = childObservation
    let currentId = childId
    const seen = new Set([childId])
    let depth = 0
    try {
      while (currentObservation.header.origin === 'subagent') {
        depth += 1
        if (depth > MAX_LINEAGE_DEPTH) {
          throw new TerminalRecoveryError(`subagent "${childId}" lineage exceeds ${MAX_LINEAGE_DEPTH} levels`)
        }
        const parentId = currentObservation.header.parentSession
        if (parentId === undefined || seen.has(parentId)) {
          throw new TerminalRecoveryError(`subagent "${childId}" has a missing or cyclic parent lineage`)
        }
        seen.add(parentId)
        disposeObservation(currentObservation)
        currentObservation = undefined
        currentId = parentId
        currentObservation = await ctx.sessionQuery.observeSession(currentId, { signal })
      }
      if (ctx.agents.get(currentId) !== undefined && ctx.agents.get(currentId).session.header.origin === 'subagent') {
        throw new TerminalRecoveryError(`subagent "${childId}" root "${currentId}" is not an ordinary Session`)
      }
      return { rootId: currentId, depth }
    } finally {
      disposeObservation(currentObservation)
    }
  }

  function waitForRoot(item, rootId) {
    item.rootId = rootId
    item.waitingFor = 'root'
    item.status = 'waiting'
    item.nextAt = undefined
    // Close the race with an agent/created event that fired while this
    // attempt was awaiting its own observations; no polling is required.
    if (ctx.agents.get(rootId) !== undefined) {
      item.status = 'queued'
      item.waitingFor = undefined
      item.nextAt = 0
      queueMicrotask(() => pump())
    } else if (item.lastError !== `root-wait:${rootId}`) {
      log('debug', `subagent "${item.childId}" is waiting for its tree root "${rootId}" to become live`)
      item.lastError = `root-wait:${rootId}`
    }
  }

  async function attempt(item) {
    const childId = item.childId
    const signal = stopController.signal
    let observation
    try {
      if (stopping || signal.aborted || !items.has(childId)) return
      try {
        observation = await ctx.sessionQuery.observeSession(childId, { signal })
      } catch (error) {
        if (stopping || signal.aborted) return
        const code = errorCodeOf(error)
        if (code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'SESSION_QUERY_CORRUPT_SESSION') {
          log('debug', `subagent "${childId}" has no readable stored Session (${code}); its marker is forgotten`)
          forget(childId)
          return
        }
        throw error
      }
      if (stopping || signal.aborted) return
      if (observation.header.origin !== 'subagent') {
        log('warn', `marker for "${childId}" does not name a subagent Session; forgotten`)
        forget(childId)
        return
      }
      if (!isInterruptedLog(observation.events)) {
        // The marker outlived a normal turn ending (for example the plugin was
        // unloaded while the child finished). Do not start a surprise turn.
        forget(childId)
        return
      }
      const childObservation = observation
      observation = undefined // resolveRoot owns and releases the lease now
      const lineage = await resolveRoot(childId, childObservation, signal)
      if (stopping || signal.aborted) return
      item.rootId = lineage.rootId
      item.depth = lineage.depth
      if (continued.has(childId)) {
        removeItem(childId)
        return
      }
      const liveChild = ctx.agents.get(childId)
      if (liveChild !== undefined) {
        if (liveChild.status === 'running') {
          // Somebody already resumed the child; the turn/start event that
          // removed our item raced this attempt. Never add a duplicate prompt.
          removeItem(childId)
          return
        }
        // A live idle child is owned by another path (for example a plugin
        // reload with a resident Activation). Let that owner release it.
        wait(item, 'retry', RETRY_DELAY_MS)
        return
      }
      if (ctx.agents.get(lineage.rootId) === undefined) {
        let rootObservation
        try {
          rootObservation = await ctx.sessionQuery.observeSession(lineage.rootId, { signal })
          if (stopping || signal.aborted) return
          const rootInterrupted = rootObservation.header.origin !== 'subagent' && isInterruptedLog(rootObservation.events)
          disposeObservation(rootObservation)
          rootObservation = undefined
          if (rootInterrupted) {
            // The built-in session-auto-resume bundle (or the user) owns an
            // interrupted root. Do not bypass its ask/off policy; resume the
            // child once the root becomes live through agent/created.
            waitForRoot(item, lineage.rootId)
            return
          }
        } catch (error) {
          disposeObservation(rootObservation)
          if (stopping || signal.aborted) return
          const code = errorCodeOf(error)
          if (code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'SESSION_QUERY_CORRUPT_SESSION') {
            log('warn', `tree root "${lineage.rootId}" of subagent "${childId}" is unavailable; marker forgotten`)
            forget(childId)
            return
          }
          throw error
        }
        // sessionController is optional: headless and embedded compositions
        // may not mount the Web Session controller. Without it, an idle root is
        // simply loaded when its owner (or the built-in resume bundle) opens it.
        const controller = ctx.get('sessionController')
        if (controller === undefined) {
          waitForRoot(item, lineage.rootId)
          return
        }
        const resolved = await controller.resolveAgent(lineage.rootId)
        if (stopping || signal.aborted) return
        if ('error' in resolved) {
          const code = errorCodeOf(resolved.error)
          if (code === 'session/writer-held' || code === 'session/agent-busy') {
            wait(item, 'retry', RETRY_DELAY_MS)
            return
          }
          log('warn', `tree root "${lineage.rootId}" of subagent "${childId}" cannot be loaded: ${describeError(resolved.error)}`)
          forget(childId)
          return
        }
      }
      if (stopping || signal.aborted) return
      if (continued.has(childId) || ctx.agents.get(childId) !== undefined) {
        removeItem(childId)
        return
      }
      if (ctx.agents.get(lineage.rootId) === undefined) {
        // The root vanished between resolution and delivery; wait for it again.
        waitForRoot(item, lineage.rootId)
        return
      }
      const requestId = globalThis.crypto.randomUUID()
      await ctx.subagents.prompt({
        requestId,
        childSessionId: childId,
        delivery: 'queue',
        content: [{ type: 'text', text: config.continuationText }],
      }, signal)
      if (stopping) return
      log('info', `resumed interrupted subagent "${childId}" under tree root "${lineage.rootId}"`)
      removeItem(childId)
    } catch (error) {
      handleError(item, error)
    } finally {
      disposeObservation(observation)
      continued.delete(childId)
      if (items.get(childId) === item && item.status === 'active') {
        // Defensive: an unexpected return while active must not strand the item.
        item.status = 'queued'
      }
    }
  }

  function pump() {
    if (stopping || config.policy !== 'resume') return
    while (workers.size < config.concurrency) {
      const now = Date.now()
      let next
      for (const item of items.values()) {
        if (item.status !== 'queued' || (item.nextAt ?? 0) > now) continue
        if (next === undefined || (item.depth ?? 1) < (next.depth ?? 1)) next = item
      }
      if (next === undefined) return
      next.status = 'active'
      const worker = Promise.resolve()
        .then(() => attempt(next))
        .catch((error) => log('warn', 'recovery worker failed', error))
        .finally(() => {
          workers.delete(worker)
          pump()
        })
      workers.add(worker)
    }
  }

  // Track only subagent Sessions. A running marker exists from turn/start to
  // any non-disposal turn/end; Host shutdown stops this plugin's writes before
  // SubagentManager drains its activations, so a shutdown-aborted turn keeps
  // its marker. Stale markers are classified from the stored final turn at the
  // next startup.
  ctx.on('session/event', (session, event) => {
    if (stopping || session.header.origin !== 'subagent') return
    if (event.type === 'turn/start') {
      const existing = items.get(session.id)
      if (existing !== undefined) {
        if (existing.status === 'active') continued.add(session.id)
        items.delete(session.id)
      }
      mark(session.id, { depth: depthOf(session) })
    } else if (event.type === 'turn/end') {
      const reason = event.data?.reason
      if (reason?.kind !== 'aborted' || reason.reason?.kind !== 'disposed') {
        mark(session.id, undefined)
      }
    }
  })

  // A restored root (built-in auto-resume, an opened Session, or our own idle
  // root load) releases children that were waiting for that root.
  ctx.on('agent/created', ({ agent }) => {
    if (stopping) return
    let woke = false
    for (const item of items.values()) {
      if (item.status === 'waiting' && item.waitingFor === 'root'
        && (item.rootId === undefined || item.rootId === agent.id)) {
        item.status = 'queued'
        item.waitingFor = undefined
        item.nextAt = 0
        woke = true
      }
    }
    if (woke) queueMicrotask(() => pump())
  })

  // Natural child completion releases activation capacity for deferred work.
  ctx.on('subagent/end', () => {
    if (stopping) return
    const now = Date.now()
    for (const item of items.values()) {
      if (item.status === 'waiting' && item.nextAt !== undefined && item.nextAt > now) {
        item.nextAt = now
      } else if (item.status === 'waiting' && item.waitingFor === 'retry') {
        item.status = 'queued'
        item.nextAt = now
      }
    }
    queueMicrotask(() => pump())
  })

  if (config.rewriteRootMessage && config.policy === 'resume') {
    ctx.on('agent/pre-step', async (_payload, next) => {
      const decision = await next()
      if (decision.kind !== 'enter' || stopping) return decision
      let changed = false
      const messages = decision.messages.map((message) => {
        const rewritten = rewriteRootResumeMessage(message)
        if (rewritten !== message) changed = true
        return rewritten
      })
      return changed ? { ...decision, messages } : decision
    })
  }

  try {
    domain = await ctx.storageDomain.open(DOMAIN)
  } finally {
    setupGate.resolve()
  }
  if (stopping) return

  // Startup scan: live subagents (plugin loaded mid-run or reloaded) are
  // simply marked; cold interrupted children from the previous Host run enter
  // the recovery queue. policy:'off' only disables startup recovery.
  for (const agent of ctx.agents.list()) {
    if (agent.session.header.origin === 'subagent' && agent.status === 'running') {
      mark(agent.session.id, { depth: depthOf(agent.session) })
    }
  }
  if (config.policy === 'resume') {
    for (const [childId, marker] of domain.table('running').entries()) {
      if (ctx.agents.get(childId) !== undefined) continue
      addItem(childId, marker?.depth)
    }
  }
  // Let markers queued during startup land before the first read/modify write;
  // the domain itself serializes all mutations, so this is ordering only.
  wakeTimer = setInterval(() => {
    if (stopping) return
    const now = Date.now()
    for (const item of items.values()) {
      if (item.status === 'waiting' && item.nextAt !== undefined && item.nextAt <= now) {
        item.status = 'queued'
        item.waitingFor = undefined
        item.nextAt = 0
      }
    }
    pump()
  }, WAKE_INTERVAL_MS)
  wakeTimer.unref?.()
  pump()
}
