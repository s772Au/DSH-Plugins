import assert from 'node:assert/strict'
import { apply } from '../index.js'

const BUILTIN_SENTENCE = 'Subagents that were running were interrupted too and will not reply on their own; continue them or delegate again if you still need their results.'
const INTERRUPTED = { kind: 'interrupted' }
const COMPLETED = { kind: 'completed' }

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, label, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(10)
  }
  throw new Error(`timeout waiting for ${label}`)
}

function turnStart(turn = 1) { return { type: 'turn/start', data: { turn } } }
function turnEnd(reason, turn = 1) { return { type: 'turn/end', data: { turn, reason } } }

function makeHarness(options = {}) {
  const sessionsData = new Map(Object.entries(options.sessions ?? {}))
  const liveAgents = new Map(Object.entries(options.liveAgents ?? {}))
  const markers = new Map(Object.entries(options.markers ?? {}))
  const listeners = new Map()
  const disposers = []
  const promptCalls = []
  const resolveCalls = []
  const logs = []
  let domainSpec
  let closed = false

  const log = level => (...args) => {
    logs.push({ level, text: args.map(arg => arg instanceof Error ? arg.message : String(arg)).join(' ') })
  }

  const domain = {
    name: options.domainName,
    get table() {
      return name => {
        assert.equal(name, 'running')
        return {
          get(key) { return markers.get(key) },
          entries() { return [...markers.entries()][Symbol.iterator]() },
          put(key, value) {
            return Promise.resolve().then(() => {
              domainSpec.tables.running.valueSchema.parse(value)
              markers.set(key, value)
            })
          },
          delete(key) {
            return Promise.resolve().then(() => markers.delete(key))
          },
        }
      }
    },
    close() { closed = true; return Promise.resolve() },
  }

  let promptBehavior = options.promptBehavior ?? (async () => ({ messageId: 'msg-test' }))
  const controller = options.withController === false ? undefined : {
    async resolveAgent(id) {
      resolveCalls.push(id)
      if (options.resolveRoot === false) {
        return { error: Object.assign(new Error('root unavailable'), { code: 'gateway/internal' }) }
      }
      const existing = liveAgents.get(id)
      if (existing) return { agent: existing }
      const data = sessionsData.get(id)
      if (!data) return { error: Object.assign(new Error('not found'), { code: 'session/not-found' }) }
      const agent = makeAgent(id, data.header, 'idle')
      liveAgents.set(id, agent)
      return { agent }
    },
  }

  function makeAgent(id, header, status) {
    return { id, status, session: { id, header } }
  }

  const ctx = {
    agents: {
      get(id) { return liveAgents.get(id) },
      list() { return [...liveAgents.values()] },
    },
    sessions: {},
    subagents: {
      async prompt(request, signal) {
        const rootLive = [...liveAgents.values()].some(agent => agent.session.header.origin !== 'subagent')
        promptCalls.push({ request, signal, rootLive })
        return await promptBehavior(request, promptCalls.length, { liveAgents, sessionsData })
      },
    },
    sessionQuery: {
      async observeSession(id) {
        const data = sessionsData.get(id)
        if (!data) throw Object.assign(new Error(`missing session ${id}`), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return {
          header: data.header,
          inheritedEventCount: 0,
          events: [...data.events],
          [Symbol.dispose]() {},
        }
      },
    },
    storageDomain: {
      async open(spec) {
        domainSpec = spec
        for (const [key, value] of markers) spec.tables.running.valueSchema.parse(value)
        return domain
      },
    },
    logger: { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') },
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        const index = list.indexOf(handler)
        if (index >= 0) list.splice(index, 1)
      }
    },
    get(name) {
      if (name === 'sessionController') return controller
      return undefined
    },
  }

  return {
    ctx,
    markers,
    liveAgents,
    sessionsData,
    promptCalls,
    resolveCalls,
    logs,
    listeners,
    get domainClosed() { return closed },
    emit(event, ...args) {
      for (const handler of [...(listeners.get(event) ?? [])]) handler(...args)
    },
    setPromptBehavior(fn) { promptBehavior = fn },
    async dispose() {
      for (const dispose of disposers.reverse()) {
        try { await dispose() } catch {}
      }
    },
  }
}

function subagentSession(id, parent, depth, events) {
  return { header: { id, origin: 'subagent', parentSession: parent, delegationDepth: depth }, events }
}
function rootSession(id, events) {
  return { header: { id }, events }
}

async function test(name, fn) {
  const h = await fn()
  if (h) await h.dispose()
  console.log(`PASS ${name}`)
}

await test('stale marker for a completed child is forgotten without prompting', async () => {
  const h = makeHarness({
    markers: { child: { depth: 1 } },
    sessions: { child: subagentSession('child', 'root', 1, [turnStart(), turnEnd(COMPLETED)]) },
  })
  await apply(h.ctx, {})
  await waitFor(() => !h.markers.has('child'), 'stale marker deletion')
  await sleep(20)
  assert.equal(h.promptCalls.length, 0)
  return h
})

await test('interrupted root is waited on, then the child resumes on agent/created', async () => {
  const h = makeHarness({
    markers: { child: { depth: 1 } },
    sessions: {
      child: subagentSession('child', 'root', 1, [turnStart()]),
      root: rootSession('root', [turnStart()]),
    },
  })
  await apply(h.ctx, {})
  await waitFor(() => h.logs.some(entry => entry.text.includes('waiting for its tree root "root"')), 'root wait')
  assert.equal(h.promptCalls.length, 0)
  assert.equal(h.resolveCalls.length, 0)
  const rootAgent = { id: 'root', status: 'idle', session: { id: 'root', header: { id: 'root' } } }
  h.liveAgents.set('root', rootAgent)
  h.emit('agent/created', { agent: rootAgent })
  await waitFor(() => h.promptCalls.length === 1, 'child prompt')
  const call = h.promptCalls[0]
  assert.equal(call.request.childSessionId, 'child')
  assert.equal(call.request.delivery, 'queue')
  assert.match(call.request.content[0].text, /The Harness was restarted while you were working as a subagent/)
  assert.equal(call.rootLive, true)
  return h
})

await test('completed (idle) ordinary root is loaded through sessionController before prompting the child', async () => {
  const h = makeHarness({
    markers: { child: { depth: 1 } },
    sessions: {
      child: subagentSession('child', 'root', 1, [turnStart()]),
      root: rootSession('root', [turnStart(), turnEnd(COMPLETED)]),
    },
  })
  await apply(h.ctx, {})
  await waitFor(() => h.promptCalls.length === 1, 'child prompt')
  assert.deepEqual(h.resolveCalls, ['root'])
  assert.equal(h.promptCalls[0].rootLive, true)
  return h
})

await test('without sessionController an idle root is not loaded by the plugin', async () => {
  const h = makeHarness({
    withController: false,
    markers: { child: { depth: 1 } },
    sessions: {
      child: subagentSession('child', 'root', 1, [turnStart()]),
      root: rootSession('root', [turnStart(), turnEnd(COMPLETED)]),
    },
  })
  await apply(h.ctx, {})
  await waitFor(() => h.logs.some(entry => entry.text.includes('waiting for its tree root "root"')), 'root wait')
  await sleep(30)
  assert.equal(h.promptCalls.length, 0)
  return h
})

await test('turn/start records a marker, user abort clears it, disposed abort keeps it', async () => {
  const h = makeHarness({
    sessions: { child: subagentSession('child', 'root', 2, []) },
  })
  await apply(h.ctx, {})
  const session = { id: 'child', header: { id: 'child', origin: 'subagent', parentSession: 'root', delegationDepth: 2 } }
  h.emit('session/event', session, turnStart())
  await waitFor(() => h.markers.get('child')?.depth === 2, 'marker put')
  h.emit('session/event', session, turnEnd({ kind: 'aborted', reason: { kind: 'user' } }))
  await waitFor(() => !h.markers.has('child'), 'marker cleared on user abort')
  h.emit('session/event', session, turnStart(2))
  await waitFor(() => h.markers.has('child'), 'second marker put')
  h.emit('session/event', session, turnEnd({ kind: 'aborted', reason: { kind: 'disposed' } }, 2))
  await sleep(30)
  assert.equal(h.markers.has('child'), true)
  return h
})

await test('root auto-resume message is rewritten only for the stale subagent sentence', async () => {
  const h = makeHarness({})
  await apply(h.ctx, {})
  const handlers = h.listeners.get('agent/pre-step') ?? []
  assert.equal(handlers.length, 1)
  const original = {
    id: 'm1', role: 'user', source: { kind: 'session-auto-resume' },
    content: [{ type: 'text', text: `Intro. ${BUILTIN_SENTENCE} Outro.` }],
  }
  const unrelated = { id: 'm2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: BUILTIN_SENTENCE }] }
  let rewritten
  const result = await handlers[0](
    { agent: { id: 'root' }, messages: [original, unrelated] },
    async () => ({ kind: 'enter', messages: [original, unrelated], startsRequestSeries: true }),
  )
  assert.equal(result.kind, 'enter')
  assert.equal(result.startsRequestSeries, true)
  rewritten = result.messages[0]
  assert.notEqual(rewritten, original)
  assert.equal(rewritten.content[0].text.includes(BUILTIN_SENTENCE), false)
  assert.match(rewritten.content[0].text, /interrupted continuable subagents are being resumed automatically/)
  assert.match(rewritten.content[0].text, /^Intro\. /)
  assert.match(rewritten.content[0].text, / Outro\.$/)
  assert.equal(result.messages[1], unrelated)
  return h
})

await test('activation capacity errors are retried without dropping the marker', async () => {
  let attempts = 0
  const h = makeHarness({
    markers: { child: { depth: 1 } },
    sessions: {
      child: subagentSession('child', 'root', 1, [turnStart()]),
      root: rootSession('root', [turnStart(), turnEnd(COMPLETED)]),
    },
    promptBehavior: async () => {
      attempts += 1
      if (attempts === 1) {
        const cause = Object.assign(new Error('limit'), { code: 'ACTIVATION_LIMIT_REACHED' })
        throw Object.assign(new Error('subagent follow-up is temporarily unavailable'), { code: 'subagent/delivery-unavailable', cause })
      }
      return { messageId: 'msg-2' }
    },
  })
  await apply(h.ctx, {})
  await waitFor(() => h.promptCalls.length === 1, 'first prompt attempt')
  await sleep(20)
  assert.equal(h.markers.has('child'), true)
  h.emit('subagent/end', { id: 'child' })
  await waitFor(() => h.promptCalls.length === 2, 'retry prompt attempt')
  assert.equal(h.markers.has('child'), true)
  return h
})

await test('a child turn started by someone else cancels the pending recovery', async () => {
  const h = makeHarness({
    markers: { child: { depth: 1 } },
    sessions: {
      child: subagentSession('child', 'root', 1, [turnStart()]),
      root: rootSession('root', [turnStart()]),
    },
  })
  await apply(h.ctx, {})
  await waitFor(() => h.logs.some(entry => entry.text.includes('waiting for its tree root "root"')), 'root wait')
  const session = { id: 'child', header: { id: 'child', origin: 'subagent', parentSession: 'root', delegationDepth: 1 } }
  h.emit('session/event', session, turnStart(2))
  await sleep(20)
  const rootAgent = { id: 'root', status: 'idle', session: { id: 'root', header: { id: 'root' } } }
  h.liveAgents.set('root', rootAgent)
  h.emit('agent/created', { agent: rootAgent })
  await sleep(40)
  assert.equal(h.promptCalls.length, 0)
  assert.equal(h.markers.get('child')?.depth, 1)
  return h
})

await test('plugin loaded mid-run marks already running subagents', async () => {
  const liveChild = {
    id: 'live', status: 'running',
    session: { id: 'live', header: { id: 'live', origin: 'subagent', parentSession: 'root', delegationDepth: 3 } },
  }
  const h = makeHarness({ liveAgents: { live: liveChild }, sessions: {} })
  await apply(h.ctx, {})
  await waitFor(() => h.markers.get('live')?.depth === 3, 'live marker')
  assert.equal(h.promptCalls.length, 0)
  return h
})

await test('policy off leaves markers untouched and does not prompt', async () => {
  const h = makeHarness({
    markers: { child: { depth: 1 } },
    sessions: {
      child: subagentSession('child', 'root', 1, [turnStart()]),
      root: rootSession('root', [turnStart(), turnEnd(COMPLETED)]),
    },
  })
  await apply(h.ctx, { policy: 'off' })
  await sleep(40)
  assert.equal(h.promptCalls.length, 0)
  assert.equal(h.markers.has('child'), true)
  assert.equal(h.listeners.has('agent/pre-step'), false)
  return h
})

await test('custom continuationText is delivered and rewriteRootMessage:false omits the pre-step hook', async () => {
  const h = makeHarness({
    markers: { child: { depth: 1 } },
    sessions: {
      child: subagentSession('child', 'root', 1, [turnStart()]),
      root: rootSession('root', [turnStart(), turnEnd(COMPLETED)]),
    },
  })
  await apply(h.ctx, { continuationText: 'CUSTOM_CONTINUE', rewriteRootMessage: false })
  await waitFor(() => h.promptCalls.length === 1, 'child prompt')
  assert.equal(h.promptCalls[0].request.content[0].text, 'CUSTOM_CONTINUE')
  assert.equal(h.listeners.has('agent/pre-step'), false)
  return h
})

await test('teardown stops marker writes and preserves the marker for graceful Host shutdown', async () => {
  const h = makeHarness({ sessions: { child: subagentSession('child', 'root', 1, []) } })
  await apply(h.ctx, {})
  const session = { id: 'child', header: { id: 'child', origin: 'subagent', parentSession: 'root', delegationDepth: 1 } }
  h.emit('session/event', session, turnStart())
  await waitFor(() => h.markers.has('child'), 'marker put')
  const disposing = h.dispose()
  // SubagentManager may drain after this plugin stops and close the child turn
  // with aborted:parent. The stopped listener must not remove the marker.
  h.emit('session/event', session, turnEnd({ kind: 'aborted', reason: { kind: 'parent' } }))
  await disposing
  assert.equal(h.markers.has('child'), true)
  return h
})

await test('invalid configuration is rejected', async () => {
  const h = makeHarness({})
  await assert.rejects(apply(h.ctx, { policy: 'nonsense' }), /policy must be/)
  await assert.rejects(apply(h.ctx, { concurrency: 0 }), /concurrency must be/)
  return h
})

console.log('ALL UNIT TESTS PASSED')
