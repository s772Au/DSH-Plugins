import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test, { after, before } from 'node:test'

import { API_PATH, PROVIDER_NAME, apply, parseFrontmatter } from '../index.js'

let home
let workspaceDir
let route
let registry
let harness

/** A layered registry with the real one's rules: nearest layer wins outright, rank decides within a layer. */
function createRegistry() {
  const GLOBAL = Symbol('global')
  const layers = new Map([[GLOBAL, []]])
  const parents = new Map()
  const layerOf = (key) => {
    const scope = key ?? GLOBAL
    let layer = layers.get(scope)
    if (layer === undefined) {
      layer = []
      layers.set(scope, layer)
    }
    return layer
  }
  const view = (scope) => ({
    registerProvider(create) {
      const provider = create({ signal: new AbortController().signal, invalidate() {} })
      const layer = layerOf(scope)
      if (layer.some(item => item.name === provider.name)) {
        throw new Error(`a skill provider named "${provider.name}" is already registered`)
      }
      layer.push(provider)
      return () => {
        const index = layer.indexOf(provider)
        if (index >= 0) layer.splice(index, 1)
      }
    },
    async snapshot(options = {}) {
      // Nearest layer first: the nearest layer's entry wins a name outright.
      const keys = []
      for (let key = options.scope; key !== undefined; key = parents.get(key)) keys.push(key)
      keys.push(GLOBAL)
      const seen = new Set()
      const skills = []
      for (const key of keys) {
        const candidates = []
        for (const provider of layerOf(key)) candidates.push(...await provider.list(options))
        candidates.sort((left, right) => left.rank - right.rank)
        for (const { rank, locator, ...summary } of candidates) {
          if (seen.has(summary.name)) continue
          seen.add(summary.name)
          skills.push(summary)
        }
      }
      return { skills, complete: true }
    },
  })
  return { view, parents, layerOf, GLOBAL }
}

/** The preset's filesystem provider: project roots of the looked-up directory, the user root and a bundled root. */
function filesystemProvider() {
  const scan = async (root, source, rank, candidates) => {
    let entries = []
    try {
      entries = await fs.readdir(root, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.name.endsWith('.md')) continue
      const file = entry.isDirectory() ? path.join(root, entry.name, 'SKILL.md') : path.join(root, entry.name)
      let text
      try {
        text = await fs.readFile(file, 'utf8')
      } catch {
        continue
      }
      const parsed = parseFrontmatter(text)
      if (parsed?.fields.name === undefined) continue
      candidates.push({
        name: parsed.fields.name,
        description: parsed.fields.description,
        invocation: { modelInvocable: true, userInvocable: true },
        source,
        provider: 'filesystem',
        rank,
        locator: file,
        path: file,
        resourceBase: { kind: 'directory', path: path.dirname(file) },
      })
    }
  }
  return {
    name: 'filesystem',
    async list(options = {}) {
      const candidates = []
      if (options.cwd !== undefined) await scan(path.join(options.cwd, '.dsh', 'skills'), 'project-dsh', 100, candidates)
      await scan(path.join(home, 'skills'), 'user-dsh', 400, candidates)
      await scan(path.join(home, 'bundled'), 'bundled', 600, candidates)
      return candidates
    },
    async get(candidate) {
      return { ...candidate, content: 'body' }
    },
  }
}

function createAgent(id, presetKey) {
  // As in DSH, the agent itself is its scope key, and a service is read through `ctx.get`.
  const agent = { id, session: { id } }
  registry.parents.set(agent, presetKey)
  agent.ctx = { get: name => name === 'skills' ? registry.view(agent) : undefined }
  return agent
}

function createHarness() {
  registry = createRegistry()
  const presetKey = {}
  registry.view(presetKey).registerProvider(() => filesystemProvider())
  registry.view(undefined).registerProvider(() => ({
    name: 'runtime-host',
    list: async () => [{
      name: 'host-skill',
      description: 'Host runtime skill',
      invocation: { modelInvocable: true, userInvocable: true },
      source: 'runtime',
      provider: 'runtime',
      rank: 250,
      locator: null,
    }],
    get: async () => undefined,
  }))
  const agents = [createAgent('session-1', presetKey)]
  const listeners = new Map()
  harness = {
    agents,
    presetKey,
    emit(event, payload) {
      for (const listener of listeners.get(event) ?? []) listener(payload)
    },
  }
  const ctx = {
    logger: { warn() {} },
    skills: registry.view(undefined),
    webServer: {
      register(registered) {
        route = registered
        return () => {}
      },
    },
    get(name) {
      if (name === 'workspaceRegistry') return { list: () => [{ id: 'ws', title: 'Workspace', path: workspaceDir }] }
      if (name === 'agentPresets') {
        return {
          list: async () => [{ id: 'standard', name: 'standard' }, { id: 'broken', broken: 'mount failed' }],
          acquireScope: async () => ({ key: presetKey, [Symbol.asyncDispose]: async () => {} }),
        }
      }
      if (name === 'agents') return { list: () => agents, get: id => agents.find(agent => agent.id === id) }
      if (name === 'workingDirectory') return { get: () => workspaceDir, host: () => undefined }
      return undefined
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => { listeners.set(event, list.filter(item => item !== listener)) }
    },
    effect(register) {
      register()
      return () => {}
    },
  }
  apply(ctx)
}

async function invoke(body, { principal = 'owner', method = 'POST', contentType = 'application/json' } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  req.method = method
  req.headers = { 'content-type': contentType }
  const res = {
    status: 0,
    headers: {},
    body: '',
    writableEnded: false,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    end(text) {
      this.body = text
      this.writableEnded = true
    },
  }
  await route.handler(req, res, { principal: { kind: principal } })
  return { status: res.status, data: JSON.parse(res.body) }
}

const upload = (relativePath, text) => ({ path: relativePath, base64: Buffer.from(text, 'utf8').toString('base64') })
const shadowsOf = (scope) => registry.layerOf(scope).filter(provider => provider.name === PROVIDER_NAME)
const shadowNames = async (scope) => (await shadowsOf(scope)[0]?.list() ?? []).map(candidate => candidate.name)
const skillFile = (name, description) => `---\nname: ${name}\ndescription: ${description}\n---\n${name} body\n`

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-skill-manager-'))
  workspaceDir = path.join(home, 'workspace')
  process.env.DSH_HOME = home
  await fs.mkdir(path.join(home, 'skills', 'alpha'), { recursive: true })
  await fs.writeFile(path.join(home, 'skills', 'alpha', 'SKILL.md'), skillFile('alpha', 'First skill'))
  await fs.writeFile(path.join(home, 'skills', 'beta.md'), skillFile('beta', 'Flat skill'))
  await fs.mkdir(path.join(home, 'bundled', 'office'), { recursive: true })
  await fs.writeFile(path.join(home, 'bundled', 'office', 'SKILL.md'), skillFile('office', 'Bundled office skill'))
  await fs.mkdir(path.join(workspaceDir, '.dsh', 'skills', 'gamma'), { recursive: true })
  await fs.writeFile(path.join(workspaceDir, '.dsh', 'skills', 'gamma', 'SKILL.md'), skillFile('gamma', 'Project skill'))
  createHarness()
})

after(async () => {
  delete process.env.DSH_HOME
  await fs.rm(home, { recursive: true, force: true })
})

test('the route is owner-only and POST-only', async () => {
  assert.equal(route.path, API_PATH)
  assert.equal(route.kind, 'exact')
  assert.equal(route.auth, 'required')
  assert.equal((await invoke({ action: 'list' }, { principal: 'viewer' })).status, 403)
  assert.equal((await invoke({ action: 'list' }, { method: 'GET' })).status, 405)
  assert.equal((await invoke({ action: 'list' }, { contentType: 'text/plain' })).status, 415)
  assert.equal((await invoke({ action: 'nope' })).status, 400)
})

test('list covers every view: the global layer, each preset scope, each workspace and each live session', async () => {
  const { status, data } = await invoke({ action: 'list' })
  assert.equal(status, 200)
  assert.equal(data.ok, true)
  assert.equal(data.incomplete, false)
  assert.deepEqual(data.coverage, { presets: ['standard'], workspaces: 1, sessions: 1 })
  assert.deepEqual(data.skills.map(row => row.name), ['alpha', 'beta', 'gamma', 'host-skill', 'office'])
  const byName = new Map(data.skills.map(row => [row.name, row]))
  const alpha = byName.get('alpha')
  assert.equal(alpha.description, 'First skill')
  assert.equal(alpha.source, 'user-dsh')
  assert.equal(alpha.enabled, true)
  assert.equal(alpha.deletable, true)
  assert.deepEqual(alpha.scopes.map(scope => scope.kind).sort(), ['preset', 'session'])
  assert.equal(byName.get('gamma').source, 'project-dsh')
  assert.deepEqual(byName.get('gamma').workspaces.map(item => item.title), ['Workspace'])
  assert.deepEqual(byName.get('host-skill').scopes.map(scope => scope.kind).sort(), ['global', 'preset', 'session'])
  assert.equal(byName.get('host-skill').readOnly, 'runtime')
  assert.equal(byName.get('office').deletable, false)
  assert.equal(byName.get('office').readOnly, 'bundled')
  assert.ok(data.skills.every(row => typeof row.id === 'string' && row.id.includes('\u0000')))
})

test('disabling hides a preset-layer skill from live sessions and enabling restores it', async () => {
  const disabled = await invoke({ action: 'setEnabled', names: ['alpha', 'office', 'host-skill'], enabled: false })
  assert.equal(disabled.status, 200)
  assert.deepEqual(disabled.data.changed, ['alpha', 'office', 'host-skill'])
  assert.deepEqual(disabled.data.failed, [])

  // The global shadow and one shadow per live session are registered.
  assert.deepEqual((await shadowNames(undefined)).sort(), ['alpha', 'host-skill', 'office'])
  assert.deepEqual((await shadowNames(harness.agents[0])).sort(), ['alpha', 'host-skill', 'office'])
  for (const scope of [undefined, harness.agents[0]]) {
    const candidates = await shadowsOf(scope)[0].list()
    for (const candidate of candidates) {
      assert.equal(candidate.rank, 0)
      assert.deepEqual(candidate.invocation, { modelInvocable: false, userInvocable: false })
      assert.equal(await shadowsOf(scope)[0].get(candidate), undefined)
    }
  }

  // A preset's own layer outranks the global one, so the session's own layer is what hides the skill.
  const presetView = await registry.view(harness.presetKey).snapshot({ scope: harness.presetKey })
  assert.equal(presetView.skills.find(skill => skill.name === 'alpha').invocation.modelInvocable, true)
  const sessionView = await registry.view(harness.agents[0]).snapshot({ scope: harness.agents[0] })
  assert.equal(sessionView.skills.find(skill => skill.name === 'alpha').invocation.modelInvocable, false)
  assert.equal(sessionView.skills.find(skill => skill.name === 'host-skill').invocation.modelInvocable, false)

  const listed = await invoke({ action: 'list' })
  const byName = new Map(listed.data.skills.map(row => [row.name, row]))
  assert.equal(byName.get('alpha').enabled, false)
  assert.equal(byName.get('alpha').description, 'First skill')
  assert.equal(byName.get('office').readOnly, 'bundled')

  const again = await invoke({ action: 'setEnabled', names: ['alpha'], enabled: false })
  assert.deepEqual(again.data.changed, [])

  const enabled = await invoke({ action: 'setEnabled', names: ['alpha'], enabled: true })
  assert.deepEqual(enabled.data.changed, ['alpha'])
  assert.deepEqual((await shadowNames(undefined)).sort(), ['host-skill', 'office'])

  const missing = await invoke({ action: 'setEnabled', names: ['nope'], enabled: false })
  assert.deepEqual(missing.data.failed, [{ name: 'nope', code: 'not-found' }])
  await invoke({ action: 'setEnabled', names: ['host-skill'], enabled: true })
})

test('a session created later gets its own shadow, and a disposed one releases it', async () => {
  const agent = createAgent('session-2', harness.presetKey)
  harness.agents.push(agent)
  assert.equal(shadowsOf(agent).length, 0)
  harness.emit('agent/created', { agent })
  assert.deepEqual(await shadowNames(agent), ['office'])
  const view = await registry.view(agent).snapshot({ scope: agent })
  assert.equal(view.skills.find(skill => skill.name === 'office').invocation.modelInvocable, false)

  harness.emit('agent/disposed', { agent })
  assert.equal(shadowsOf(agent).length, 0)
  harness.agents.pop()
})

test('the disabled set survives a restart', async () => {
  createHarness()
  assert.deepEqual(await shadowNames(undefined), ['office'])
  assert.deepEqual(await shadowNames(harness.agents[0]), ['office'])
  const state = JSON.parse(await fs.readFile(path.join(home, 'skill-manager', 'state.json'), 'utf8'))
  assert.equal(state.version, 1)
  assert.equal(state.disabled.office.source, 'bundled')
})

test('create writes a SKILL.md and refuses a duplicate', async () => {
  const created = await invoke({ action: 'create', name: 'delta', description: 'Third: skill', whenToUse: 'sometimes', body: 'Step one\n' })
  assert.equal(created.status, 200)
  const text = await fs.readFile(path.join(home, 'skills', 'delta', 'SKILL.md'), 'utf8')
  const parsed = parseFrontmatter(text)
  assert.equal(parsed.fields.name, 'delta')
  assert.equal(parsed.fields.description, 'Third: skill')
  assert.equal(parsed.fields.whenToUse, 'sometimes')
  assert.equal(parsed.body.trim(), 'Step one')

  assert.equal((await invoke({ action: 'create', name: 'delta', description: 'x' })).status, 409)
  assert.equal((await invoke({ action: 'create', name: 'Bad Name', description: 'x' })).status, 400)
  assert.equal((await invoke({ action: 'create', name: 'ok-name', description: ' ' })).status, 400)
})

test('inspect describes uploads and import writes the selected skills', async () => {
  const files = [
    upload('pack/epsilon/SKILL.md', skillFile('epsilon', 'Fourth skill')),
    upload('pack/epsilon/references/table.md', '# table\n'),
    upload('pack/loose.md', skillFile('loose', 'Flat upload')),
    upload('pack/broken/SKILL.md', '---\nname: Bad\ndescription: x\n---\n'),
    upload('pack/epsilon/.DS_Store', 'junk'),
  ]
  const inspected = await invoke({ action: 'inspect', files })
  assert.equal(inspected.status, 200)
  assert.equal(inspected.data.ignoredCount, 1)
  const byKey = new Map(inspected.data.skills.map(skill => [skill.key, skill]))
  assert.equal(byKey.get('dir:pack/epsilon').name, 'epsilon')
  assert.equal(byKey.get('dir:pack/epsilon').fileCount, 2)
  assert.equal(byKey.get('file:pack/loose.md').kind, 'flat')
  assert.equal(byKey.get('dir:pack/broken').error, 'invalid-name')

  const imported = await invoke({
    action: 'import',
    files,
    skills: [{ key: 'dir:pack/epsilon' }, { key: 'file:pack/loose.md' }, { key: 'dir:pack/broken' }],
    overwrite: false,
  })
  assert.equal(imported.status, 200)
  assert.deepEqual(imported.data.imported.map(item => item.name), ['epsilon', 'loose'])
  assert.deepEqual(imported.data.failed.map(item => item.code), ['invalid-name'])
  assert.equal(await fs.readFile(path.join(home, 'skills', 'epsilon', 'SKILL.md'), 'utf8'), skillFile('epsilon', 'Fourth skill'))
  assert.equal(await fs.readFile(path.join(home, 'skills', 'epsilon', 'references', 'table.md'), 'utf8'), '# table\n')
  assert.match(await fs.readFile(path.join(home, 'skills', 'loose.md'), 'utf8'), /name: loose/)

  const conflict = await invoke({ action: 'import', files, skills: [{ key: 'dir:pack/epsilon' }], overwrite: false })
  assert.deepEqual(conflict.data.failed.map(item => item.code), ['exists'])
  const overwritten = await invoke({ action: 'import', files, skills: [{ key: 'dir:pack/epsilon' }], overwrite: true })
  assert.deepEqual(overwritten.data.imported.map(item => item.name), ['epsilon'])
  assert.equal((await invoke({ action: 'import', files, skills: [], overwrite: false })).status, 400)
  assert.equal((await invoke({ action: 'import', files: [{ path: '../escape/SKILL.md', base64: 'eA==' }], skills: [{ key: 'x' }] })).status, 400)
})

test('read returns the file and delete removes the selected definitions but refuses bundled skills', async () => {
  const listed = await invoke({ action: 'list' })
  const byName = new Map(listed.data.skills.map(row => [row.name, row]))
  const read = await invoke({ action: 'read', id: byName.get('alpha').id })
  assert.equal(read.status, 200)
  assert.match(read.data.content, /alpha body/)
  assert.match((await invoke({ action: 'read', name: 'office' })).data.content, /Bundled office skill/)

  const deleted = await invoke({
    action: 'delete',
    ids: [byName.get('beta').id, byName.get('delta').id, byName.get('gamma').id, byName.get('office').id, 'nope'],
  })
  assert.equal(deleted.status, 200)
  assert.deepEqual(deleted.data.deleted, ['beta', 'delta', 'gamma'])
  assert.deepEqual(deleted.data.failed, [{ name: 'office', code: 'bundled' }, { name: 'nope', code: 'not-found' }])
  await assert.rejects(fs.stat(path.join(home, 'skills', 'beta.md')))
  await assert.rejects(fs.stat(path.join(home, 'skills', 'delta', 'SKILL.md')))
  await assert.rejects(fs.stat(path.join(workspaceDir, '.dsh', 'skills', 'gamma', 'SKILL.md')))
  assert.ok(await fs.stat(path.join(home, 'skills', 'alpha', 'SKILL.md')))
})

test('a disabled skill whose file is gone is reported as missing and can be forgotten', async () => {
  await invoke({ action: 'setEnabled', names: ['alpha'], enabled: false })
  await fs.rm(path.join(home, 'skills', 'alpha'), { recursive: true, force: true })
  assert.deepEqual(await shadowNames(undefined), ['office'])
  const listed = await invoke({ action: 'list' })
  const alpha = listed.data.skills.find(row => row.name === 'alpha')
  assert.equal(alpha.enabled, false)
  assert.equal(alpha.missing, true)
  const deleted = await invoke({ action: 'delete', ids: [alpha.id] })
  assert.deepEqual(deleted.data.deleted, ['alpha'])
  assert.deepEqual(await shadowNames(undefined), ['office'])
})
