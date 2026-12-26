import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'

const root = process.cwd()
if (!root || !existsSync(join(root, 'awk-webkit', 'host', 'index.js'))) {
  console.error('usage: npm test')
  process.exit(2)
}
const url = (rel) => pathToFileURL(join(root, rel)).href

const failures = []
import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
const plugins = readdirSync(root).filter(n => n.startsWith('dsh-') || n === 'awk-webkit')
assert.equal(plugins.length, 7)
for (const dir of plugins) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@local/' + dir)
  const host = await import(url(join(dir, pkg.exports['.'])))
  assert.equal(typeof host.apply, 'function', dir)
  assert.ok(existsSync(join(dir, pkg.dsh.bundle.patch)), dir)
  for (const spec of Object.values(pkg.exports)) {
    if (spec.includes('*')) continue
    assert.ok(existsSync(join(dir, spec)), spec)
    if (spec.endsWith('.js')) assert.equal(spawnSync(process.execPath, ['--check', join(dir, spec)], {stdio:'inherit'}).status,0)
  }
  console.log('Host loaded',dir)
}
await import(url('awk-webkit/vendor/node_modules/@deepseek-ai/schemastery/lib/index.mjs'))

const ok = (name, cond, extra = '') => {
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra ? ' :: ' + extra : ''))
  if (!cond) failures.push(name)
}

// 0) the release must not depend on anything outside itself
const nodeModules = join(root, 'node_modules')
let leaked = []
for (const pkg of ['awk-core', 'awk-security', 'awk-extract', 'awk-script', 'awk-facade', 'awk-search']) {
  const dist = join(root, 'packages', pkg, 'dist')
  if (!existsSync(dist)) leaked.push(`missing dist: ${pkg}`)
}
for (const dep of ['axios', 'linkedom', 'turndown', 'pino', 'js-yaml', 'zod', '@mozilla/readability', 'playwright-core']) {
  if (!existsSync(join(nodeModules, dep))) leaked.push(`missing runtime dep: ${dep}`)
}
ok('release tree carries dist + runtime deps', leaked.length === 0, leaked.join('; '))

// 1) every package entry point imports (deps resolve inside the release)
const entries = {}
for (const pkg of ['awk-core', 'awk-security', 'awk-extract', 'awk-script', 'awk-facade', 'awk-search']) {
  try {
    entries[pkg] = await import(url(`packages/${pkg}/dist/index.js`))
    ok(`import ${pkg}`, Object.keys(entries[pkg]).length > 0, `${Object.keys(entries[pkg]).length} exports`)
  } catch (error) {
    ok(`import ${pkg}`, false, String(error).slice(0, 200))
  }
}

// 2) bundle host modules load (they are what DSH imports)
for (const file of ['tools.js', 'config.js', 'log.js', 'schema.js']) {
  try {
    const mod = await import(url(`awk-webkit/host/${file}`))
    ok(`import awk-webkit/host/${file}`, typeof mod === 'object' && Object.keys(mod).length > 0, Object.keys(mod).slice(0, 4).join(','))
  } catch (error) {
    ok(`import awk-webkit/host/${file}`, false, String(error).slice(0, 200))
  }
}

// 3) security: the SSRF guard blocks loopback and metadata, allows a public name
try {
  const { createSsrfGuard } = entries['awk-security']
  const guard = createSsrfGuard({})
  const blocked = []
  for (const target of ['http://127.0.0.1/', 'http://169.254.169.254/', 'file:///C:/Windows/win.ini']) {
    blocked.push((await guard.check(target)).ok === false)
  }
  ok('SSRF guard blocks loopback / metadata / file:', blocked.every(Boolean), JSON.stringify(blocked))
  ok('SSRF guard allows a public URL', (await guard.check('https://example.com/')).ok === true)
} catch (error) {
  ok('SSRF guard', false, String(error).slice(0, 200))
}

// 4) extract: HTML -> markdown, and a JSON body passes through
try {
  const { createPipeline } = entries['awk-extract']
  const html = '<html><head><title>Demo</title></head><body><article><p>Hello from the release package.</p></article></body></html>'
  const pipeline = createPipeline({
    fetcher: {
      name: 'stub',
      async fetch() {
        return { ok: true, value: { html, status: 200, headers: { 'content-type': 'text/html' } } }
      },
    },
  })
  const out = await pipeline.run('https://e.example/page', {})
  ok('extract HTML -> markdown', out.ok === true && out.value.content.includes('Hello from the release package'), out.ok ? '' : out.error.code)

  const jsonPipeline = createPipeline({
    fetcher: {
      name: 'stub',
      async fetch() {
        return { ok: true, value: { html: '{"a":1}', status: 200, headers: { 'content-type': 'application/json' } } }
      },
    },
  })
  const jsonOut = await jsonPipeline.run('https://api.example/json', { formats: ['markdown', 'json'] })
  ok('extract JSON -> pass-through + structured json', jsonOut.ok === true && jsonOut.value.json && jsonOut.value.json.a === 1, jsonOut.ok ? '' : jsonOut.error.code)
} catch (error) {
  ok('extract pipeline', false, String(error).slice(0, 300))
}

// 5) search: backend construction, payload, and the AwkResult envelope
try {
  const { SearchService } = entries['awk-search']
  const { TavilyBackend } = await import(url('packages/awk-search/dist/backends/tavily.js'))
  const tavily = new TavilyBackend({ id: 'tavily', name: 't', priority: 1, costPerRequest: 1, enabled: true, config: { type: 'tavily', apiKey: 'tvly-smoke-test' } })
  const payload = tavily.buildSearchPayload({ query: 'q', options: { timeRange: 'week', timeRangeWindow: { from: '2026-08-01', to: '2026-08-31' } } })
  ok('tavily sends the absolute window', payload.start_date === '2026-08-01' && payload.filter_by_published_date === true, JSON.stringify(payload))

  const service = new SearchService({ backends: [], logLevel: 'silent' })
  service.addBackend({
    id: 'fake', name: 'fake', priority: 1, costPerRequest: 0, enabled: true,
    capabilities: { maxResultsPerCall: 10, supportsTimeRange: true, supportsLanguage: true, supportsSafeSearch: false, supportsDomainFilter: false, requiresApiKey: false },
    async search() {
      return { results: [{ id: 'r1', title: 't', url: 'https://e.example/1', snippet: 's', source: 'fake', sources: ['fake'], score: 1 }], metadata: { query: 'q', fromCache: false }, source: 'fake', latencyMs: 1, fromCache: false }
    },
    async healthCheck() { return { backendId: 'fake', healthy: true, checkedAt: Date.now() } },
    getConfig() { return { id: 'fake', name: 'fake', priority: 1, costPerRequest: 0, enabled: true, config: {} } },
  })
  const out = await service.search({ query: 'q' })
  ok('search returns an AwkResult envelope with results', out.ok === true && out.value.results.length === 1)
} catch (error) {
  ok('search service', false, String(error).slice(0, 300))
}

// 6) script: navigation policy rejects file:/loopback, allows https
try {
  const { assertNavigableUrl } = await import(url('packages/awk-script/dist/api/navigation-guard.js'))
  const blocked =
    assertNavigableUrl('file:///C:/Windows/win.ini').ok === false &&
    assertNavigableUrl('http://127.0.0.1:1/').ok === false &&
    assertNavigableUrl('http://169.254.169.254/').ok === false
  ok('script navigation policy blocks file:/loopback/metadata', blocked)
  ok('script navigation policy allows https', assertNavigableUrl('https://example.com/').ok === true)
} catch (error) {
  ok('script navigation policy', false, String(error).slice(0, 300))
}

// 7) facade sandbox: runs a script and returns realm-local arrays
try {
  const { runUserScript } = entries['awk-facade']
  const fakePage = {
    async text() { return { ok: true, value: 'Hello' } },
    async evaluate() { return { ok: true, value: [1, 2, 3] } },
    async snapshot() { return { ok: true, value: { url: 'https://e.example/', title: 't', text: 'x', interactive: [], consoleErrors: [], networkFailures: [] } } },
  }
  const result = await runUserScript(`
    const r = await page.text('h1');
    const arr = (await page.evaluate('x')).value;
    return { text: r.value, len: arr.length, hasMap: typeof arr.map === 'function', sum: arr.map((n) => n * 2).reduce((a, b) => a + b, 0) };
  `, { page: fakePage })
  ok('sandbox runs a script and returns usable arrays', result.ok === true && result.output.text === 'Hello' && result.output.hasMap === true && result.output.sum === 12, JSON.stringify(result.output ?? result.error?.code))
} catch (error) {
  ok('sandbox', false, String(error).slice(0, 300))
}

// 8) bundle tool catalogue: three tools, raw/json mapping present
try {
  const tools = await import(url('awk-webkit/host/tools.js'))
  const config = await import(url('awk-webkit/host/config.js'))
  const specs = tools.buildToolSpecs({ getAwk: () => null, config: config.resolveConfig({}), log: () => {} })
  const script = specs.find(s => s.name === 'web_script')
  const denied = await script.definition.execute({mode:'run', script:'return 1'})
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'NOT_IMPLEMENTED')
  console.log('PASS browser script requires explicit opt-in')
  const names = specs.map((spec) => spec.name).sort()
  ok('bundle exposes web_search / web_fetch / web_script', JSON.stringify(names) === JSON.stringify(['web_fetch', 'web_script', 'web_search']), names.join(','))
  const raw = tools.renderFetch({}, { ok: true, url: 'https://e.example/', content: '<p>raw body</p>', warnings: [], truncated: false })
  ok('raw fetch renders its body', raw.map((p) => p.text).join('\n').includes('raw body'))
} catch (error) {
  ok('bundle tool catalogue', false, String(error).slice(0, 300))
}

// 9) the release carries no operator config / credentials
const forbidden = ['awk-config.yaml', '.vps-tokens', 'clash.yaml']
const found = forbidden.filter((name) => existsSync(join(root, name)) || existsSync(join(root, 'awk-webkit', name)))
ok('no operator config bundled', found.length === 0, found.join(','))

if (failures.length) throw Error(failures.join(', '))
const tests = ['dsh-session-bridge/tests/unit.mjs','dsh-subagent-auto-resume/tests/unit.mjs',
  'dsh-skill-manager/test/host.test.mjs', 'dsh-skill-manager/test/host-integration.test.mjs',
  'scripts/delete.test.mjs','dsh-recall/tests/recall.test.mjs','dsh-recall/tests/recall-cache.test.mjs']
const result = spawnSync(process.execPath,['--test', ...tests],{stdio:'inherit'})
process.exitCode = result.status ?? 1
