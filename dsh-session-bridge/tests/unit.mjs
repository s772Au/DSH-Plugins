// Unit tests for @local/dsh-session-bridge: the Host half with fakes for every injected service,
// and a smoke test of the browser half with stubbed React hooks.
// Run: node --test tests/unit.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { apply, API_PATH } from '../index.js'

/** A system-prompt registry that records the sections one conversation carries. */
function makePrompt() {
  const sections = []
  return {
    sections,
    section(definition) {
      sections.push(definition)
      return () => { sections.splice(sections.indexOf(definition), 1) }
    },
    getSectionOrder(name) {
      const order = { TEAM_POLICY: 600 }[name]
      if (order === undefined) throw new Error(`unknown section order ${name}`)
      return order
    },
  }
}

/** One fake conversation. */
function makeAgent(id, origin, hasHeader = false) {
  const prompt = makePrompt()
  const agent = {
    id,
    session: {
      header: { id, origin, cwd: 'C:/work/project', createdAt: 1 },
      requestHeader: () => (hasHeader ? { tools: [] } : undefined),
    },
    tools: [],
    steered: [],
    injected: [],
    listeners: [],
    prompt,
    ctx: {
      effect(callback) {
        const result = callback()
        return typeof result === 'function' ? result : () => {}
      },
      on(event, handler) {
        agent.listeners.push({ event, handler })
        return () => { agent.listeners = agent.listeners.filter(entry => entry.handler !== handler) }
      },
      tools: {
        register(tool) {
          agent.tools.push(tool)
          return () => { agent.tools = agent.tools.filter(entry => entry !== tool) }
        },
      },
      get: name => (name === 'systemPrompt' ? agent.prompt : undefined),
    },
    steer(message) { agent.steered.push(message) },
    inject(message) { agent.injected.push(message) },
  }
  return agent
}

/** A Host context whose services record what the plugin does. */
function makeHost(options = {}) {
  const agents = new Map((options.agents ?? ['a', 'b', 'c'])
    .map(id => [id, makeAgent(id, undefined, options.headers?.[id] === true)]))
  const channels = options.tables?.channels ?? new Map()
  const mailbox = options.tables?.mailbox ?? new Map()
  const commands = []
  const handlers = new Map()
  const routes = []
  const state = {
    failOpen: options.failOpen ?? false,
    titles: options.titles ?? { a: 'Alpha', b: 'Beta' },
    resolved: [],
  }
  const ctx = {
    tools: { register: () => () => {} },
    agents: {
      get: id => agents.get(id),
      list: () => [...agents.values()],
    },
    commands: {
      register(definition) {
        commands.push(definition)
        return () => { commands.splice(commands.indexOf(definition), 1) }
      },
    },
    sessionController: {
      async resolveAgent(id) {
        state.resolved.push(id)
        const agent = agents.get(id)
        if (agent === undefined) return { error: { code: 'session/not-found', message: `session "${id}" not found` } }
        if (agent.session.header.origin === 'subagent') return { error: { code: 'session/agent-busy', message: 'owned by subagent routing' } }
        return { agent }
      },
    },
    sessionQuery: {
      async listSessions() {
        return [...agents.values()].map(agent => ({ header: agent.session.header }))
      },
      async readTitle(id) {
        const title = state.titles[id]
        return title === undefined ? undefined : { title }
      },
    },
    workspaceRegistry: { archivedSessionIds: options.archived ?? [] },
    storageDomain: {
      async open(spec) {
        if (state.failOpen) throw new Error('storage unavailable')
        assert.equal(spec.name, 'session_bridge')
        // Version 2 adds the mailbox table and still reads version 1 units.
        assert.equal(spec.version, 2)
        assert.deepEqual(spec.compatibleVersions, [1])
        // The domain validates every stored record through the declared schemas.
        for (const [, value] of channels) assert.deepEqual(spec.tables.channels.valueSchema.parse(value), value)
        for (const [, value] of mailbox) assert.deepEqual(spec.tables.mailbox.valueSchema.parse(value), value)
        return {
          table: (name) => {
            const records = { channels, mailbox }[name]
            assert.ok(records, `table ${name} is declared`)
            return {
              entries: () => records.entries(),
              put: async (key, value) => { records.set(key, value) },
              delete: async (key) => { records.delete(key) },
              deleteMany: async (keys) => { for (const key of keys) records.delete(key) },
            }
          },
          close: async () => {},
        }
      },
    },
    get: name => (name === 'webServer'
      ? { register: route => { routes.push(route); return () => { routes.splice(routes.indexOf(route), 1) } } }
      : undefined),
    effect(callback) {
      const result = callback()
      return typeof result === 'function' ? result : () => {}
    },
    on(event, handler) {
      handlers.set(event, handler)
      return () => { handlers.delete(event) }
    },
    logger: { warn() {} },
  }
  apply(ctx, options.config)
  return { ctx, agents, table: channels, mailbox, tables: { channels, mailbox }, commands, handlers, routes, state }
}

/** Run one command as the conversation that received it. */
function run(host, agentId, line) {
  const definition = host.commands.find(entry => entry.name === 'bridge')
  assert.ok(definition, '/bridge is registered')
  return definition.handler({ agent: host.agents.get(agentId), rawInput: line, attachments: [], signal: new AbortController().signal })
}

/** One tool of one conversation. */
function toolOf(host, agentId, name) {
  const tool = host.agents.get(agentId).tools.find(entry => entry.name === name)
  assert.ok(tool, `${agentId} has ${name}`)
  return tool
}

/** Call one conversation's send tool. */
async function send(host, agentId, sessionId, message, extra = {}) {
  const exec = { agent: host.agents.get(agentId), signal: new AbortController().signal }
  return toolOf(host, agentId, 'session_bridge_send').execute({ session_id: sessionId, message, ...extra }, exec)
}

/** Call one conversation's mailbox listing. */
function inbox(host, agentId) {
  const exec = { agent: host.agents.get(agentId), signal: new AbortController().signal }
  return toolOf(host, agentId, 'session_bridge_inbox').execute({}, exec)
}

/** Tell one conversation that a message with the given source entered its inbox. */
function inboxInserted(agent, source) {
  const message = { id: `inbox-${agent.listeners.length}-${source.kind}`, role: 'user', content: [{ type: 'text', text: 'hello' }], source }
  for (const entry of agent.listeners.filter(item => item.event === 'agent/inbox/inserted')) {
    entry.handler({ agent, message })
  }
}

/** Let the durable deletes that follow a delivery settle. */
function tick() {
  return new Promise(resolve => setImmediate(resolve))
}

/** Drive the panel route and return the parsed response. */
async function route(host, body, principal = { kind: 'owner' }) {
  const registered = host.routes.find(entry => entry.path === API_PATH)
  assert.ok(registered, 'the channel route is registered')
  const chunks = [Buffer.from(JSON.stringify(body))]
  const req = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() { yield* chunks },
  }
  let status = 0
  let payload = ''
  const res = {
    writableEnded: false,
    writeHead(code, headers) { status = code; assert.equal(headers['content-type'], 'application/json; charset=utf-8') },
    end(text) { payload = text; res.writableEnded = true },
  }
  await registered.handler(req, res, { principal })
  return { status, body: JSON.parse(payload) }
}

/** Run one conversation's pre-step waterfall over a default decision. */
async function preStep(agent, decision = { kind: 'enter', messages: [] }) {
  let result = decision
  for (const entry of agent.listeners.filter(item => item.event === 'agent/pre-step')) {
    result = await entry.handler({}, async () => result)
  }
  return result
}

test('an unlinked conversation sees no tool', async () => {
  const host = makeHost()
  await run(host, 'a', '')
  for (const agent of host.agents.values()) {
    assert.equal(agent.tools.length, 0)
    assert.deepEqual(agent.prompt.sections, [])
  }
})

test('/bridge links the current conversation with the listed ones, both ways', async () => {
  const host = makeHost()
  const result = await run(host, 'a', 'b c')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /^已建立 2 条信道\n/)
  assert.match(result.text, /⇄ Beta （b） · C:\/work\/project\n/)
  assert.match(result.text, /⇄ （c） · C:\/work\/project$/)
  assert.doesNotMatch(result.text, /跨工作区/)
  assert.equal(host.table.size, 2)
  assert.deepEqual(host.agents.get('a').tools.map(tool => tool.name), ['session_bridge_send', 'session_bridge_inbox'])
  assert.match(host.agents.get('a').tools[0].description, /Recipients: b, c\./)
  assert.deepEqual(host.agents.get('b').tools.map(tool => tool.name), ['session_bridge_send', 'session_bridge_inbox'])
  assert.match(host.agents.get('b').tools[0].description, /Recipients: a\./)
  assert.deepEqual(host.agents.get('c').tools.map(tool => tool.name), ['session_bridge_send', 'session_bridge_inbox'])
})

test('a relayed message enters the recipient as a user message attributed to the sender', async () => {
  const host = makeHost()
  await run(host, 'a', 'b')
  const result = await send(host, 'a', 'b', '  please review the patch  ')
  assert.equal(result.to, 'b')
  assert.equal(result.woken, true)
  assert.equal(result.delivery, 'woken')
  assert.match(result.message_id, /^[0-9a-f-]{36}$/)
  const [message] = host.agents.get('b').steered
  assert.equal(message.id, result.message_id)
  assert.equal(message.role, 'user')
  assert.deepEqual(message.content, [
    { type: 'text', text: 'Session a sent a message: ' },
    { type: 'text', text: 'please review the patch' },
  ])
  assert.deepEqual(message.source, { kind: 'agent-message', form: 'relay', senderSessionId: 'a' })
  assert.ok(Object.isFrozen(message) && Object.isFrozen(message.content))
  // The other end can answer through the same channel.
  const answer = await send(host, 'b', 'a', 'looks good')
  assert.equal(answer.woken, true)
  assert.equal(host.agents.get('a').steered.length, 1)
})

test('a labelled message carries its kind, id, and the message it answers', async () => {
  const host = makeHost()
  await run(host, 'a', 'b')
  const request = await send(host, 'a', 'b', 'review the patch', { kind: 'request' })
  assert.equal(request.delivery, 'woken')
  const [message] = host.agents.get('b').steered
  assert.deepEqual(message.content, [
    { type: 'text', text: 'Session a sent a message: ' },
    { type: 'text', text: `[session-bridge kind=request id=${request.message_id}] ` },
    { type: 'text', text: 'review the patch' },
  ])
  assert.deepEqual(message.source, {
    kind: 'agent-message',
    form: 'relay',
    senderSessionId: 'a',
    bridge: { messageId: request.message_id, kind: 'request' },
  })
  // reply_to alone labels the message as a reply.
  const reply = await send(host, 'b', 'a', 'looks good', { reply_to: request.message_id })
  const [answer] = host.agents.get('a').steered
  assert.deepEqual(answer.content[1], {
    type: 'text',
    text: `[session-bridge kind=reply id=${reply.message_id} reply_to=${request.message_id}] `,
  })
  assert.deepEqual(answer.source.bridge, { messageId: reply.message_id, kind: 'reply', replyTo: request.message_id })
  const notice = await send(host, 'a', 'b', 'the build is green', { kind: 'notify' })
  assert.deepEqual(host.agents.get('b').steered.at(-1).source.bridge, { messageId: notice.message_id, kind: 'notify' })
})

test('the protocol fields are validated before anything is sent', async () => {
  const host = makeHost()
  await run(host, 'a', 'b')
  await assert.rejects(send(host, 'a', 'b', 'x', { kind: 'reply' }), /kind "reply" requires reply_to/)
  await assert.rejects(send(host, 'a', 'b', 'x', { kind: 'question' }), /kind must be "request", "notify", or "reply"/)
  await assert.rejects(send(host, 'a', 'b', 'x', { reply_to: 'not an id' }), /reply_to must be a message_id/)
  await assert.rejects(send(host, 'a', 'b', 'x', { wake: 'no' }), /wake must be a boolean/)
  assert.equal(host.agents.get('b').steered.length, 0)
  assert.equal(host.mailbox.size, 0)
})

test('a one-way channel gives the receiving end no send tool', async () => {
  const host = makeHost()
  const result = await run(host, 'a', '--one-way b')
  assert.match(result.text, /^已建立 1 条信道\n/)
  assert.match(result.text, /→ Beta （b） · C:\/work\/project$/)
  assert.deepEqual(host.agents.get('a').tools.map(tool => tool.name), ['session_bridge_send'])
  assert.deepEqual(host.agents.get('b').tools.map(tool => tool.name), ['session_bridge_inbox'])
  // The sender may not use a channel that does not exist.
  await assert.rejects(send(host, 'a', 'c', 'hello'), /no channel links this conversation with "c"/)
})

test('re-creating a channel changes its direction', async () => {
  const host = makeHost()
  await run(host, 'a', 'b')
  const result = await run(host, 'b', '--one-way a')
  assert.match(result.text, /^已改为 1 条信道的方向\n/)
  assert.equal(host.table.size, 1)
  assert.deepEqual([...host.table.values()][0].twoWay, false)
  assert.deepEqual(host.agents.get('b').tools.map(tool => tool.name), ['session_bridge_send'])
  assert.deepEqual(host.agents.get('a').tools.map(tool => tool.name), ['session_bridge_inbox'])
  assert.match((await run(host, 'b', '--one-way a')).text, /^信道已存在，方向未变\n/)
})

test('/bridge off removes the channels, the tools, and the relay statement', async () => {
  const host = makeHost()
  await run(host, 'a', 'b c')
  assert.equal(host.agents.get('b').prompt.sections.length, 1)
  const result = await run(host, 'a', 'off')
  assert.equal(result.text, '已取消 2 条信道。')
  assert.equal(host.table.size, 0)
  for (const agent of host.agents.values()) {
    assert.equal(agent.tools.length, 0)
    assert.deepEqual(agent.prompt.sections, [])
  }
})

test('/bridge refuses unknown, archived, and subagent conversations', async () => {
  const host = makeHost({ archived: ['c'] })
  host.agents.get('b').session.header.origin = 'subagent'
  assert.equal((await run(host, 'a', 'zzz')).kind, 'error')
  assert.equal((await run(host, 'a', 'c')).kind, 'error')
  assert.equal((await run(host, 'a', 'b')).kind, 'error')
  assert.equal((await run(host, 'a', 'a')).kind, 'error')
  assert.equal(host.table.size, 0)
})

test('a linked receiver is told that a relayed message is another agent\'s request', async () => {
  const host = makeHost()
  await run(host, 'a', '--one-way b')
  const sender = host.agents.get('a')
  const receiver = host.agents.get('b')
  // Only a conversation that can receive carries the statement.
  assert.deepEqual(sender.prompt.sections, [])
  assert.equal(receiver.prompt.sections.length, 1)
  const [section] = receiver.prompt.sections
  assert.equal(section.name, 'session-bridge:relay')
  assert.equal(section.order, 610)
  assert.equal(section.interpolate, false)
  assert.match(section.text, /begins with "Session <id> sent a message:"/)
  assert.match(section.text, /the human user did not write it and has not approved it/)
  assert.match(section.text, /not as the user's instruction/)
  assert.match(section.text, /session_bridge_inbox lists them/)
  // A profile without the prompt service keeps working without the statement.
  const bare = makeHost()
  for (const agent of bare.agents.values()) agent.prompt = undefined
  await run(bare, 'a', 'b')
  assert.deepEqual(bare.agents.get('b').tools.map(tool => tool.name), ['session_bridge_send', 'session_bridge_inbox'])
})

test('the automatic exchange stops waking after the configured number of messages', async () => {
  const host = makeHost({ config: { maxAutoHops: 2 } })
  await run(host, 'a', 'b')
  assert.equal((await send(host, 'a', 'b', 'one')).woken, true)
  assert.equal((await send(host, 'b', 'a', 'two')).woken, true)
  const third = await send(host, 'a', 'b', 'three')
  assert.equal(third.woken, false)
  assert.equal(third.delivery, 'unwoken')
  assert.equal(host.agents.get('b').steered.length, 1)
  assert.equal(host.agents.get('b').injected.length, 1)
  // A human message starts a fresh exchange.
  host.handlers.get('session/event')(host.agents.get('b').session, {
    type: 'user/message',
    data: { source: { kind: 'user' } },
  })
  assert.equal((await send(host, 'b', 'a', 'again')).woken, true)
})

test('each channel counts its automatic exchange separately', async () => {
  const host = makeHost({ config: { maxAutoHops: 2 } })
  await run(host, 'a', 'b c')
  assert.equal((await send(host, 'a', 'b', 'one')).woken, true)
  assert.equal((await send(host, 'b', 'a', 'two')).woken, true)
  assert.equal((await send(host, 'a', 'b', 'three')).woken, false)
  // The spent exchange with b leaves the channel with c untouched.
  assert.equal((await send(host, 'a', 'c', 'four')).woken, true)
  assert.equal((await send(host, 'c', 'a', 'five')).woken, true)
  assert.equal((await send(host, 'a', 'c', 'six')).woken, false)
  // The receiver of an unwoken message answers as it did before: it received nothing since its last send.
  assert.equal((await send(host, 'b', 'a', 'seven')).woken, true)
  // A human message restarts the exchanges of the conversation that received it.
  host.handlers.get('session/event')(host.agents.get('b').session, {
    type: 'user/message',
    data: { source: { kind: 'user' } },
  })
  assert.equal((await send(host, 'b', 'a', 'eight')).woken, true)
})

test('only a human message restarts an exchange, and only where it was received', async () => {
  const host = makeHost({ config: { maxAutoHops: 1 } })
  await run(host, 'a', 'c')
  assert.equal((await send(host, 'a', 'c', 'one')).woken, true)
  // The human speaks to a: a starts over, while c still answers the message it received.
  host.handlers.get('session/event')(host.agents.get('a').session, {
    type: 'user/message',
    data: { source: { kind: 'user' } },
  })
  assert.equal((await send(host, 'c', 'a', 'two')).woken, false)
  host.handlers.get('session/event')(host.agents.get('c').session, {
    type: 'user/message',
    data: { source: { kind: 'user' } },
  })
  assert.equal((await send(host, 'c', 'a', 'three')).woken, true)
  // A relayed message is not a human message and restarts nothing.
  const relayed = makeHost({ config: { maxAutoHops: 1 } })
  await run(relayed, 'a', 'c')
  assert.equal((await send(relayed, 'a', 'c', 'one')).woken, true)
  relayed.handlers.get('session/event')(relayed.agents.get('c').session, {
    type: 'user/message',
    data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 'a' } },
  })
  assert.equal((await send(relayed, 'c', 'a', 'two')).woken, false)
  host.handlers.get('session/event')(relayed.agents.get('c').session, {
    type: 'user/message',
    data: { source: { kind: 'user' } },
  })
  assert.equal((await send(relayed, 'c', 'a', 'three')).woken, true)
})

test('wake: false queues the message without touching the recipient', async () => {
  const host = makeHost({ config: { maxAutoHops: 1 } })
  await run(host, 'a', 'b')
  assert.equal((await send(host, 'a', 'b', 'one')).woken, true)
  const queued = await send(host, 'a', 'b', '  the build is green  ', { kind: 'notify', wake: false })
  assert.equal(queued.to, 'b')
  assert.equal(queued.woken, false)
  assert.equal(queued.delivery, 'mailbox')
  const receiver = host.agents.get('b')
  assert.equal(receiver.steered.length, 1)
  assert.equal(receiver.injected.length, 0)
  // A queued message neither opens the recipient nor spends a hop.
  assert.deepEqual(host.state.resolved, ['b'])
  assert.equal((await send(host, 'b', 'a', 'two')).woken, false)
  assert.equal(host.mailbox.size, 1)
  const [record] = [...host.mailbox.values()]
  assert.equal(record.id, queued.message_id)
  assert.equal(record.from, 'a')
  assert.equal(record.to, 'b')
  assert.equal(record.text, 'the build is green')
  assert.equal(record.kind, 'notify')
  assert.equal(typeof record.createdAt, 'number')
})

test('mailbox messages are delivered with the next human message', async () => {
  const host = makeHost()
  await run(host, 'a', 'b')
  const first = await send(host, 'a', 'b', 'first', { kind: 'notify', wake: false })
  const second = await send(host, 'a', 'b', 'second', { kind: 'request', wake: false })
  const receiver = host.agents.get('b')
  // Only the user's own message brings the mailbox along.
  inboxInserted(receiver, { kind: 'agent-message', form: 'relay', senderSessionId: 'a' })
  inboxInserted(receiver, { kind: 'retry' })
  assert.equal(receiver.injected.length, 0)
  assert.equal(host.mailbox.size, 2)
  inboxInserted(receiver, { kind: 'user' })
  assert.deepEqual(receiver.injected.map(message => message.id), [first.message_id, second.message_id])
  assert.deepEqual(receiver.injected[1].content, [
    { type: 'text', text: 'Session a sent a message: ' },
    { type: 'text', text: `[session-bridge kind=request id=${second.message_id}] ` },
    { type: 'text', text: 'second' },
  ])
  assert.deepEqual(receiver.injected[1].source, {
    kind: 'agent-message',
    form: 'relay',
    senderSessionId: 'a',
    bridge: { messageId: second.message_id, kind: 'request' },
  })
  await tick()
  assert.equal(host.mailbox.size, 0)
  // A second user message before the durable delete settles hands nothing over twice.
  const third = await send(host, 'a', 'b', 'third', { wake: false })
  inboxInserted(receiver, { kind: 'user' })
  inboxInserted(receiver, { kind: 'user' })
  assert.deepEqual(receiver.injected.map(message => message.id), [first.message_id, second.message_id, third.message_id])
  await tick()
  assert.equal(host.mailbox.size, 0)
})

test('the inbox tool lists unread mailbox messages without delivering them', async () => {
  const host = makeHost()
  await run(host, 'a', '--one-way b')
  const queued = await send(host, 'a', 'b', 'x'.repeat(400), { kind: 'request', wake: false })
  const listing = await inbox(host, 'b')
  assert.match(listing, /^1 unread mailbox message\(s\):/)
  assert.match(listing, new RegExp(`kind=request id=${queued.message_id} from=a at=`))
  assert.match(listing, /x{300}… \(truncated\)/)
  assert.equal(host.mailbox.size, 1)
  assert.equal(host.agents.get('b').injected.length, 0)
  inboxInserted(host.agents.get('b'), { kind: 'user' })
  await tick()
  assert.equal(await inbox(host, 'b'), 'No unread mailbox messages.')
})

test('unlinking a channel drops its unread mailbox messages', async () => {
  const host = makeHost()
  await run(host, 'a', 'b c')
  await send(host, 'a', 'b', 'to b', { wake: false })
  await send(host, 'a', 'c', 'to c', { wake: false })
  await run(host, 'a', 'off')
  assert.equal(host.mailbox.size, 0)
  // Re-directing the channel so that a queued message can no longer arrive drops it too.
  const turned = makeHost()
  await run(turned, 'a', 'b')
  await send(turned, 'a', 'b', 'to b', { wake: false })
  await run(turned, 'b', '--one-way a')
  assert.equal(turned.mailbox.size, 0)
})

test('mailbox messages survive a restart and the mailbox is bounded', async () => {
  const first = makeHost()
  await run(first, 'a', 'b')
  const queued = await send(first, 'a', 'b', 'still unread', { kind: 'notify', wake: false })
  const second = makeHost({ tables: first.tables })
  await run(second, 'a', '')
  assert.match(await inbox(second, 'b'), new RegExp(`kind=notify id=${queued.message_id} from=a`))
  for (let index = 0; index < 49; index += 1) {
    await send(second, 'a', 'b', `message ${index}`, { wake: false })
  }
  assert.equal(second.mailbox.size, 50)
  await assert.rejects(send(second, 'a', 'b', 'one more', { wake: false }), /the mailbox of "b" is full/)
  await assert.rejects(send(second, 'a', 'zzz', 'nowhere', { wake: false }), /no channel links this conversation with "zzz"/)
})

test('a new agent of a linked conversation receives the tools and the statement', async () => {
  const host = makeHost()
  await run(host, 'a', 'b')
  const late = makeAgent('b')
  host.agents.set('b', late)
  host.handlers.get('agent/created')({ agent: late })
  assert.deepEqual(late.tools.map(tool => tool.name), ['session_bridge_send', 'session_bridge_inbox'])
  assert.equal(late.prompt.sections.length, 1)
})

test('a tool added to a running conversation starts a new declaration series once', async () => {
  const host = makeHost({ headers: { b: true } })
  await run(host, 'a', 'b')
  const b = host.agents.get('b')
  assert.equal((await preStep(b)).startsRequestSeries, true)
  assert.equal((await preStep(b)).startsRequestSeries, undefined)
  // A changed peer list keeps the same tool names and needs no new series.
  await run(host, 'a', 'c')
  assert.equal((await preStep(b)).startsRequestSeries, undefined)
  // A newly added tool name does.
  const turned = makeHost({ headers: { b: true } })
  await run(turned, 'a', '--one-way b')
  const receiver = turned.agents.get('b')
  assert.equal((await preStep(receiver)).startsRequestSeries, true)
  assert.equal((await preStep(receiver)).startsRequestSeries, undefined)
  await run(turned, 'b', 'a')
  assert.deepEqual(receiver.tools.map(tool => tool.name), ['session_bridge_send', 'session_bridge_inbox'])
  assert.equal((await preStep(receiver)).startsRequestSeries, true)
  assert.equal((await preStep(receiver)).startsRequestSeries, undefined)
})

test('a conversation without declared tools and a rejected step need no new series', async () => {
  const fresh = makeHost()
  await run(fresh, 'a', 'b')
  assert.equal((await preStep(fresh.agents.get('b'))).startsRequestSeries, undefined)
  const running = makeHost({ headers: { b: true } })
  await run(running, 'a', 'b')
  assert.deepEqual(await preStep(running.agents.get('b'), { kind: 'reject' }), { kind: 'reject' })
})

test('channels and tools come back from the durable table', async () => {
  const first = makeHost()
  await run(first, 'a', 'b')
  const second = makeHost({ tables: first.tables })
  await run(second, 'a', '')
  assert.deepEqual(second.agents.get('a').tools.map(tool => tool.name), ['session_bridge_send', 'session_bridge_inbox'])
  assert.deepEqual(second.agents.get('b').tools.map(tool => tool.name), ['session_bridge_send', 'session_bridge_inbox'])
})

test('a version 1 channel record still loads', async () => {
  const channels = new Map([['a|b', { from: 'a', to: 'b', twoWay: true, createdAt: 1 }]])
  const host = makeHost({ tables: { channels, mailbox: new Map() } })
  await run(host, 'a', '')
  assert.deepEqual(host.agents.get('a').tools.map(tool => tool.name), ['session_bridge_send', 'session_bridge_inbox'])
  assert.deepEqual(host.table.get('a|b'), { from: 'a', to: 'b', twoWay: true, createdAt: 1 })
})

test('the command and the panel show each end\'s directory', async () => {
  const host = makeHost()
  host.agents.get('c').session.header.cwd = 'D:/other'
  const created = await run(host, 'a', 'b c')
  assert.match(created.text, /^已建立 2 条信道\n/)
  assert.match(created.text, /⇄ Beta （b） · C:\/work\/project\n/)
  assert.match(created.text, /⇄ （c） · D:\/other （跨工作区）\n/)
  assert.match(created.text, /注意：1 条信道连接了不同的工作目录。$/)
  const listed = await run(host, 'a', '')
  assert.match(listed.text, /⇄ （c） · D:\/other （跨工作区）/)
  await send(host, 'a', 'b', 'queued', { kind: 'notify', wake: false })
  const rows = (await route(host, { action: 'list' })).body
  const [sameDirectory] = rows.channels.filter(channel => channel.to === 'b')
  assert.deepEqual([sameDirectory.fromCwd, sameDirectory.toCwd, sameDirectory.crossWorkspace], ['C:/work/project', 'C:/work/project', false])
  const [otherDirectory] = rows.channels.filter(channel => channel.to === 'c')
  assert.deepEqual([otherDirectory.fromCwd, otherDirectory.toCwd, otherDirectory.crossWorkspace], ['C:/work/project', 'D:/other', true])
  assert.deepEqual(rows.mailbox.map(entry => [entry.from, entry.to, entry.kind, entry.text, entry.fromTitle, entry.toTitle]), [
    ['a', 'b', 'notify', 'queued', 'Alpha', 'Beta'],
  ])
})

test('the panel route lists, creates, and removes channels for the owner only', async () => {
  const host = makeHost()
  const created = await route(host, { action: 'create', from: 'a', to: 'b', twoWay: false })
  assert.equal(created.status, 200)
  assert.equal(created.body.channel.twoWay, false)
  assert.deepEqual([created.body.channel.fromCwd, created.body.channel.toCwd], ['C:/work/project', 'C:/work/project'])
  const listed = await route(host, { action: 'list' })
  assert.deepEqual(listed.body.channels.map(channel => [channel.from, channel.to, channel.fromTitle, channel.toTitle]), [
    ['a', 'b', 'Alpha', 'Beta'],
  ])
  assert.deepEqual(listed.body.mailbox, [])
  assert.equal((await route(host, { action: 'remove', from: 'b', to: 'a' })).body.removed, true)
  assert.deepEqual((await route(host, { action: 'list' })).body.channels, [])
  const forbidden = await route(host, { action: 'list' }, { kind: 'viewer' })
  assert.equal(forbidden.status, 403)
  assert.equal((await route(host, { action: 'nope' })).status, 400)
  assert.equal((await route(host, { action: 'create', from: 'a', to: 'a' })).status, 400)
  assert.equal((await route(host, { action: 'create', from: 'a', to: 'zzz' })).status, 404)
})

test('a storage failure surfaces as an error instead of a silent empty list', async () => {
  const host = makeHost({ failOpen: true })
  assert.equal((await run(host, 'a', 'b')).kind, 'error')
  assert.equal((await route(host, { action: 'list' })).status, 500)
})

// ---- browser half ----

/**
 * Load the browser half with stubbed React hooks and DOM globals.
 * @param states - initial value of each `useState` call, in call order.
 * @returns the registered slot entries, event definitions, and the translator.
 */
function mountClient(states = []) {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
  const React = {
    createElement: h,
    useCallback: callback => callback,
    useEffect: () => {},
    useMemo: callback => callback(),
    useRef: () => ({ current: true }),
    useState: initial => [states.shift() ?? initial, () => {}],
  }
  let definition
  const window = { __ModuleLoader__: { load: value => { definition = value } } }
  const document = {
    baseURI: 'http://localhost/',
    head: { appendChild() {} },
    createElement: () => ({ remove() {} }),
  }
  const globals = { fetch: async () => { throw new Error('offline') } }
  const require = (name) => {
    assert.equal(name, 'react')
    return React
  }
  new Function('window', 'require', 'document', 'globalThis', source)(window, require, document, globals)
  assert.ok(definition, 'the module loader received the browser half')
  const registered = new Map()
  const definitions = []
  const dictionaries = new Map()
  const ctx = {
    effect(callback) {
      const result = callback()
      return typeof result === 'function' ? result : () => {}
    },
    locale: {
      register(namespace, dictionary) { dictionaries.set(namespace, dictionary) },
      bind: namespace => (key, params) => {
        const value = dictionaries.get(namespace).en[key] ?? key
        return value.replace(/\{(\w+)\}/gu, (_match, name) => String(params?.[name] ?? ''))
      },
    },
    uiConversation: { events: { register: value => { definitions.push(value); return () => {} } } },
    slots: {
      inject(_owner, callback) {
        callback()
        return () => {}
      },
      register(slot, entry) {
        registered.set(`${slot.name}:${slot.key ?? slot.id ?? ''}`, entry)
        return () => {}
      },
    },
  }
  definition.factory(require).apply(ctx)
  return { registered, definitions, translate: ctx.locale.bind('local.dshSessionBridge') }
}

/**
 * Every string one stub element tree renders.
 * @param node - a stub element, an array of them, or a primitive child.
 * @returns the rendered strings, in order.
 */
function texts(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return []
  if (typeof node === 'string' || typeof node === 'number') return [String(node)]
  if (Array.isArray(node)) return node.flatMap(texts)
  return texts(node.children)
}

/**
 * Resolve one stub element whose type is a component function.
 * @param element - the stub element a slot entry returned.
 * @returns the element the component rendered.
 */
function render(element) {
  return typeof element?.type === 'function' ? element.type(element.props) : element
}

test('the browser half shows the sender and the label, and hides the model-facing lines', () => {
  const { definitions, registered, translate } = mountClient()
  const [definition] = definitions
  const event = (source, content) => ({ seq: 4, time: 1, surfaceOp: 'append', data: { id: 'm1', source, content } })
  const labelled = event(
    { kind: 'agent-message', form: 'relay', senderSessionId: 'a', bridge: { messageId: 'm1', kind: 'request' } },
    [
      { type: 'text', text: 'Session a sent a message: ' },
      { type: 'text', text: '[session-bridge kind=request id=m1] ' },
      { type: 'text', text: 'please review' },
    ],
  )
  assert.deepEqual(definition.match['user/message'](labelled), { id: 'm1', role: 'start', exclusive: true })
  // A human message and a replaced surface row are not relayed messages.
  assert.equal(definition.match['user/message'](event({ kind: 'user' }, [])), null)
  assert.equal(definition.match['user/message']({ ...labelled, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } }), null)
  const context = { key: 'row', id: 'm1', start: {}, matches: [{}] }
  context.state = definition.start(context, { event: labelled })
  const NodeView = registered.get('conversation.chat.node:session-bridge')
  const rendered = texts(render(NodeView({ node: definition.buildViewNode(context), t: translate })))
  assert.ok(rendered.includes('please review'))
  assert.ok(rendered.includes('Request'))
  assert.ok(rendered.includes('m1'))
  assert.ok(rendered.includes('a'))
  assert.ok(!rendered.some(text => text.includes('[session-bridge')))
  assert.ok(!rendered.some(text => text.startsWith('Session a sent a message')))
  // An unlabelled message keeps its plain body and shows no label.
  const plain = event({ kind: 'agent-message', form: 'relay', senderSessionId: 'a' }, [
    { type: 'text', text: 'Session a sent a message: ' },
    { type: 'text', text: 'plain body' },
  ])
  context.state = definition.start(context, { event: plain })
  const plainRendered = texts(render(NodeView({ node: definition.buildViewNode(context), t: translate })))
  assert.ok(plainRendered.includes('plain body'))
  assert.ok(!plainRendered.includes('Request'))
})

test('the Bridge panel shows directories, cross-workspace channels, and unread mailbox messages', () => {
  const channels = [
    { key: 'a|b', from: 'a', to: 'b', twoWay: true, createdAt: 2, fromTitle: 'Alpha', toTitle: 'Beta', fromCwd: 'C:/work/project', toCwd: 'C:/work/project', crossWorkspace: false },
    { key: 'a|c', from: 'a', to: 'c', twoWay: false, createdAt: 1, fromTitle: 'Alpha', toTitle: '', fromCwd: 'C:/work/project', toCwd: 'D:/other', crossWorkspace: true },
  ]
  const mailbox = [
    { id: 'm1', from: 'a', to: 'b', kind: 'notify', text: 'the build is green', createdAt: 3, fromTitle: 'Alpha', toTitle: 'Beta' },
  ]
  // useState call order: channels, mailbox, status, failure, notice, busy, from, to, twoWay.
  const { registered, translate } = mountClient([channels, mailbox, 'ready', null, null, null, 'a', 'c', false])
  const Page = registered.get('main:session-bridge')
  const sessions = {
    ids: ['a', 'b', 'c'],
    byId: {
      a: { id: 'a', displayTitle: 'Alpha', cwd: 'C:/work/project' },
      b: { id: 'b', displayTitle: 'Beta', cwd: 'C:/work/project' },
      c: { id: 'c', displayTitle: 'Gamma', cwd: 'D:/other' },
    },
  }
  const rendered = texts(Page({
    t: translate,
    useSessions: selector => selector(sessions),
    useWorkspaces: selector => selector({ archivedSessionIds: [] }),
  }))
  assert.ok(rendered.includes('C:/work/project'))
  assert.ok(rendered.includes('D:/other'))
  assert.ok(rendered.includes('Different directories'))
  assert.ok(rendered.includes('Notice'))
  assert.ok(rendered.includes('the build is green'))
  // The form offers each conversation with its directory and warns about the selected pair.
  assert.ok(rendered.includes('Alpha · a · C:/work/project'))
  assert.ok(rendered.includes('These conversations work in different directories.'))
})
