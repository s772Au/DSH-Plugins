import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as zlib from 'node:zlib'
import {
  RecallCache,
  RecallError,
  defaultCacheDir,
  encodeSegment,
  formatReadResult,
  listHistory,
  readHistoryEvent,
  resolveCacheConfig,
  searchHistory,
} from '../lib/recall-core.mjs'
import {
  RISKY_CODE_POINTS,
  BloomSignature,
  bloomBitsForBytes,
  buildQuerySignature,
  containsRisky,
  foldText,
  signatureMayMatch,
} from '../lib/recall-signature.mjs'
import { createQueryMatcher } from '../lib/recall-events.mjs'
import { apply } from '../index.js'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(TEST_DIR, '..')
const CLI = path.join(PLUGIN_DIR, 'bin', 'recall.mjs')
const BASE = Date.UTC(2026, 11, 12, 0, 0, 0)

let tempRoot
let sessionsRoot
let cacheDir

function header(id, createdAt, extra = {}) {
  return { type: 'session', version: 4, id, createdAt, cwd: 'C:\\work\\alpha', isSeeded: false, ...extra }
}

function user(seq, time, text, extra = {}) {
  return {
    type: 'user/message',
    seq,
    time,
    data: { role: 'user', content: [{ type: 'text', text }] },
    surfaceOp: 'append',
    ...extra,
  }
}

function assistant(seq, time, content, extra = {}) {
  return {
    type: 'assistant/message',
    seq,
    time,
    data: { turn: 1, step: 1, message: { role: 'assistant', content }, stream: [] },
    surfaceOp: 'append',
    ...extra,
  }
}

function linesOf(logHeader, events) {
  return [JSON.stringify(logHeader), ...events.map((event) => JSON.stringify(event))]
}

function framesOf(lines, groups = 3) {
  const frames = []
  const size = Math.max(1, Math.ceil(lines.length / groups))
  for (let start = 0; start < lines.length; start += size) {
    const chunk = lines.slice(start, start + size)
    frames.push(zlib.zstdCompressSync(Buffer.from(`${chunk.join('\n')}\n`)))
  }
  return frames
}

function logPath(workspace, id, compressed = true, version = 4) {
  return path.join(sessionsRoot, workspace, encodeSegment(id), `session.v${version}.jsonl${compressed ? '.zstd' : ''}`)
}

async function writeSession({ workspace, id, logHeader, events, compressed = true, truncatedTail = false, version = 4, trailingNewline = true }) {
  const file = logPath(workspace, id, compressed, version)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const lines = linesOf(logHeader, events)
  if (!compressed) {
    await fs.writeFile(file, `${lines.join('\n')}${trailingNewline ? '\n' : ''}`, 'utf8')
    return file
  }
  const frames = framesOf(lines, 3)
  let data
  if (truncatedTail) {
    const last = frames[frames.length - 1]
    data = Buffer.concat([...frames.slice(0, -1), last.subarray(0, Math.max(5, Math.floor(last.length / 2)))])
  } else {
    data = Buffer.concat(frames)
  }
  await fs.writeFile(file, data)
  return file
}

/** Append more events to an existing compressed log as new frames. */
async function appendEvents(file, events) {
  const frames = events.map((event) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)))
  await fs.appendFile(file, Buffer.concat(frames))
}

async function snapshotTree(root) {
  const output = {}
  async function walk(directory) {
    let entries
    try {
      entries = await fs.readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) await walk(full)
      else {
        const stat = await fs.stat(full)
        const bytes = await fs.readFile(full)
        output[path.relative(root, full).replaceAll('\\', '/')] = {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        }
      }
    }
  }
  await walk(root)
  return output
}

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const ALPHABET = [
  'a', 'B', 'k', 'K', '\u212A', 's', '\u017F', 'i', '\u0130', '\u0131',
  '\u03c2', '\u03c3', '\u03a3', '\u00b5', '\u03d0', '\u1fbe', '\u00df', '\u1e9e',
  '插', '件', '桥', ' ', '\n', '\t', '\ud83d', 'x',
]

function randomText(random, maxLength) {
  const length = Math.floor(random() * maxLength)
  let text = ''
  for (let index = 0; index < length; index += 1) text += ALPHABET[Math.floor(random() * ALPHABET.length)]
  return text
}

let fuzzTexts = []

async function buildFixture() {
  const alpha = [
    { type: 'turn/start', seq: 0, time: BASE + 100, data: { turn: 1 } },
    user(1, BASE + 200, '请记住 蓝鲸计划 的原始决定，代号 ZephyrLake。'),
    assistant(2, BASE + 300, [{ type: 'text', text: '旧缓存方案 OldCache-缺页。' }]),
    {
      type: 'tool/call',
      seq: 3,
      time: BASE + 400,
      data: { turn: 1, step: 1, callId: 'call_1', name: 'pwsh', arguments: '{"command":"Get-ChildItem"}' },
    },
    {
      type: 'tool/result',
      seq: 4,
      time: BASE + 500,
      data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'ToolOutputToken 蓝鲸' }] }, error: { name: 'ToolErrorName', code: 'E_TOOL' } },
    },
    { type: 'todo/write', seq: 5, time: BASE + 600, data: { todos: [{ status: 'pending', content: 'TodoNeedle 待办' }] } },
    { type: 'turn/end', seq: 6, time: BASE + 700, data: { turn: 1, reason: { kind: 'error', error: { message: 'TurnFailureText', code: 'E_TURN' } } } },
    assistant(7, BASE + 800, [{ type: 'text', text: '被压缩的旧结论 ShadowedVerdict。' }], { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 } }),
    { type: 'session/title', seq: 8, time: BASE + 900, data: { title: '蓝鲸计划会话', messageSeqs: [1], source: { kind: 'user' } } },
    assistant(9, BASE + 1000, [{ type: 'reasoning', text: 'ReasoningOnlyMarker' }, { type: 'text', text: 'FinalVisibleText' }]),
  ]
  await writeSession({ workspace: 'ws-a', id: 'session-a', logHeader: header('session-a', BASE), events: alpha })

  const tricky = [
    user(0, BASE + 2000, '大小写 CaseInsensitive Needle；混合 MIXED。'),
    user(1, BASE + 2100, '希腊字母 \u03c2 \u03c3 \u03a3 与微符号 \u00b5 贝塔 \u03d0 词尾 \u1fbe。'),
    user(2, BASE + 2200, '开尔文 K kelvin k；点 i \u0130 \u0131；长 s \u017F。'),
    user(3, BASE + 2300, '孤立代理项 \ud83d 结尾。'),
    assistant(4, BASE + 2400, [{ type: 'text', text: '跨\n行 空白\t灵活 whitespace flexible。' }]),
    { type: 'developer/message', seq: 5, time: BASE + 2500, data: { turn: 1, step: 1, message: { role: 'developer', content: [{ type: 'text', text: 'DeveloperMarker' }] } } },
  ]
  await writeSession({
    workspace: 'ws-a',
    id: 'session-b',
    logHeader: header('session-b', BASE + 10, { cwd: 'C:\\work\\beta' }),
    events: tricky,
    compressed: false,
  })

  const big = `BigFrameNeedle ${'0123456789'.repeat(40000)}`
  await writeSession({
    workspace: 'ws-b',
    id: 'session-c',
    logHeader: header('session-c', BASE + 20, { cwd: 'C:\\work\\gamma', origin: 'subagent', parentSession: 'session-a', delegationDepth: 1 }),
    events: [
      user(0, BASE + 3000, '子代理会话 SubagentNeedle。'),
      { type: 'tool/result', seq: 1, time: BASE + 3100, data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: big }] } } },
    ],
  })

  const random = mulberry32(20261218)
  const fuzzEvents = []
  for (let index = 0; index < 160; index += 1) {
    const text = randomText(random, 40)
    fuzzTexts.push(text)
    fuzzEvents.push(index % 3 === 0
      ? user(index, BASE + 5000 + index * 10, text)
      : assistant(index, BASE + 5000 + index * 10, [{ type: 'text', text }]))
  }
  await writeSession({ workspace: 'ws-b', id: 'session-fuzz', logHeader: header('session-fuzz', BASE + 30), events: fuzzEvents })

  await writeSession({
    workspace: 'ws-torn',
    id: 'session-torn',
    logHeader: header('session-torn', BASE + 40),
    events: [user(0, BASE + 7000, 'TornPrefixToken'), user(1, BASE + 7100, 'LostTailToken')],
    truncatedTail: true,
  })
  await writeSession({
    workspace: 'ws-plain',
    id: 'session-noline',
    logHeader: header('session-noline', BASE + 50),
    events: [user(0, BASE + 8000, 'NoTrailingNewlineToken')],
    compressed: false,
    trailingNewline: false,
  })
  await writeSession({
    workspace: 'ws-future',
    id: 'session-future',
    logHeader: { ...header('session-future', BASE + 60), version: 5 },
    events: [user(0, BASE + 9000, 'FutureOnlyToken')],
    version: 5,
  })
  const brokenDir = path.join(sessionsRoot, 'ws-a', encodeSegment('session-broken'))
  await fs.mkdir(brokenDir, { recursive: true })
  await fs.writeFile(path.join(brokenDir, 'session.v4.jsonl.zstd'), Buffer.from('this is not a zstd frame'))
}

before(async () => {
  delete process.env.DSH_RECALL_NO_CACHE
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-recall-cache-test-'))
  sessionsRoot = path.join(tempRoot, 'sessions')
  cacheDir = path.join(tempRoot, 'recall-cache')
  await buildFixture()
})

after(async () => {
  if (tempRoot !== undefined) await fs.rm(tempRoot, { recursive: true, force: true })
})

function withoutCache(result) {
  const { cache, ...rest } = result
  return rest
}

async function searchBoth(query, extra = {}) {
  const direct = await searchHistory({ sessionsRoot, query, cache: false, ...extra })
  const cached = await searchHistory({ sessionsRoot, query, cache: { dir: cacheDir, budgetMs: Number.POSITIVE_INFINITY }, ...extra })
  assert.deepEqual(withoutCache(cached), withoutCache(direct))
  return cached
}

test('cached search and list equal the full scan on the first and later runs', async () => {
  const before = await snapshotTree(sessionsRoot)
  let built = false
  for (const query of ['蓝鲸', 'zephyrlake', 'OldCache 缺页', 'ShadowedVerdict', 'ToolOutputToken', 'TodoNeedle', 'TurnFailureText', 'SubagentNeedle', 'NoTrailingNewlineToken', 'TornPrefixToken', 'BigFrameNeedle', 'nothing-here']) {
    const first = await searchBoth(query)
    if (!built) {
      assert.equal(first.cache.rebuilt, 4, 'the first run builds every cacheable entry')
      built = true
    } else {
      assert.equal(first.cache.rebuilt, 0)
      assert.equal(first.cache.appended, 0)
    }
    const second = await searchBoth(query)
    assert.equal(second.cache.rebuilt, 0)
    assert.equal(second.cache.appended, 0)
    assert.equal(second.cache.fresh, 4)
  }
  const directList = await listHistory({ sessionsRoot, cache: false })
  const cachedList = await listHistory({ sessionsRoot, cache: { dir: cacheDir } })
  assert.deepEqual(withoutCache(cachedList), withoutCache(directList))
  assert.equal(cachedList.cache.rebuilt, 0)
  assert.deepEqual(await snapshotTree(sessionsRoot), before, 'session logs stay untouched')
})

test('search hits keep type, surface, occurrence count, and snippet through the cache', async () => {
  const result = await searchHistory({ sessionsRoot, query: '蓝鲸', cache: { dir: cacheDir } })
  const alpha = result.sessions.find((item) => item.session.id === 'session-a')
  assert.ok(alpha)
  assert.equal(alpha.session.title, '蓝鲸计划会话')
  assert.equal(alpha.session.turnCount, 1)
  assert.equal(alpha.session.eventCount, 10)
  const inSession = await searchHistory({ sessionsRoot, query: '蓝鲸', sessionId: 'session-a', cache: false })
  const bySeq = new Map(inSession.hits.map((hit) => [hit.seq, hit]))
  assert.equal(bySeq.get(1).type, 'user/message')
  assert.equal(bySeq.get(4).type, 'tool/result')
  assert.equal(bySeq.get(1).score, 1)
  assert.match(bySeq.get(1).snippet, /蓝鲸计划/)
  assert.equal(inSession.eventsMatched, 2)
  const shadowed = await searchHistory({ sessionsRoot, query: 'OldCache', sessionId: 'session-a', cache: { dir: cacheDir } })
  assert.equal(shadowed.hits[0].seq, 2)
  assert.equal(shadowed.hits[0].surface, 'shadowed')
  const current = await searchHistory({ sessionsRoot, query: 'FinalVisibleText', sessionId: 'session-a', cache: { dir: cacheDir } })
  assert.equal(current.hits[0].seq, 9)
  assert.equal(current.hits[0].surface, 'current')
})

test('the signature prunes sessions without dropping matches, including risky characters', async () => {
  const pruned = await searchHistory({ sessionsRoot, query: 'ZephyrLake', cache: { dir: cacheDir } })
  assert.equal(pruned.sessionsMatched, 1)
  assert.equal(pruned.cache.pruned, 3, 'the three sessions without the trigrams are skipped')
  const micro = await searchBoth('\u00b5')
  // session-b and the fuzz session both contain the micro sign.
  assert.equal(micro.sessionsMatched, 2)
  assert.equal(micro.cache.pruned, 0, 'a one-character query has no n-gram to prune with')
  const greekMu = await searchBoth('\u03bc')
  assert.equal(greekMu.sessionsMatched, 2, 'the micro sign is in the class of mu')
  const twoAscii = await searchBoth('id')
  assert.equal(twoAscii.cache.pruned, 0, 'a two-character ASCII token cannot be pruned')
  const riskyText = await searchBoth('CaseInsensitive')
  assert.equal(riskyText.sessionsMatched, 1)
  const random = mulberry32(7)
  const queries = new Set()
  for (const text of fuzzTexts) {
    if (text.length === 0) continue
    const start = Math.floor(random() * text.length)
    queries.add(text.slice(start, start + 1 + Math.floor(random() * 5)))
    queries.add(text.slice(start, start + 3).toUpperCase())
  }
  for (const char of ['\u03c2', '\u03c3', '\u03a3', '\u00b5', '\u03d0', '\u1fbe', '\u212A', '\u0130', '\u0131', '\u017F', '\u00df', '\u1e9e', '\ud83d', '插件', '空白 灵活']) {
    queries.add(char)
    queries.add(`x${char}`)
  }
  for (const query of queries) {
    if (query.trim().length === 0) continue
    await searchBoth(query)
  }
})

test('signature folding is constant on the regex engine\'s case-insensitive classes', () => {
  const escape = (value) => value.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
  const cased = new Set()
  let haystack = ''
  for (let codePoint = 0; codePoint <= 0x10FFFF; codePoint += 1) {
    if (codePoint >= 0xD800 && codePoint <= 0xDFFF) continue
    const char = String.fromCodePoint(codePoint)
    if (char.toUpperCase() === char && char.toLowerCase() === char) continue
    cased.add(char)
    haystack += char
  }
  assert.ok(cased.size > 3000)
  // Ask the engine itself which characters `i` + `u` treats as equal. Every
  // class has a cased member, so scanning from the cased characters and from
  // the uncased characters of the scripts that have case reaches every member.
  const inconsistent = []
  const scan = (char) => {
    const folded = foldText(char)
    const pattern = new RegExp(escape(char), 'giu')
    let match
    while ((match = pattern.exec(haystack)) !== null) {
      if (foldText(match[0]) !== folded) inconsistent.push(`${char}~${match[0]}`)
    }
  }
  for (const char of cased) scan(char)
  for (let codePoint = 0; codePoint <= 0x2FFF; codePoint += 1) {
    if (codePoint >= 0xD800 && codePoint <= 0xDFFF) continue
    const char = String.fromCodePoint(codePoint)
    if (!cased.has(char)) scan(char)
  }
  assert.deepEqual(inconsistent, [])
  assert.deepEqual([...RISKY_CODE_POINTS], [])
  assert.equal(containsRisky('plain ascii'), false)
  assert.equal(containsRisky('with \u1fbe'), false)
  const bloom = new BloomSignature(bloomBitsForBytes(1024))
  bloom.addFolded(foldText('蓝鲸计划 ZephyrLake'))
  assert.equal(signatureMayMatch(bloom, buildQuerySignature([createQueryMatcher('zephyrlake')])), true)
  assert.equal(signatureMayMatch(bloom, buildQuerySignature([createQueryMatcher('蓝鲸')])), true)
  assert.equal(signatureMayMatch(bloom, buildQuerySignature([createQueryMatcher('nothing')])), false)
  assert.equal(buildQuerySignature([createQueryMatcher('a')]).usable, false)
  assert.equal(buildQuerySignature([createQueryMatcher('id')]).usable, false)
  assert.equal(buildQuerySignature([createQueryMatcher('\u00b5')]).usable, false, 'one character has no n-gram')
  assert.equal(buildQuerySignature([createQueryMatcher('\u00b5x')]).usable, true)
  const greek = new BloomSignature(bloomBitsForBytes(1024))
  greek.addFolded(foldText('\u00b5x \u03c2y'))
  assert.equal(signatureMayMatch(greek, buildQuerySignature([createQueryMatcher('\u03bcx')])), true)
  assert.equal(signatureMayMatch(greek, buildQuerySignature([createQueryMatcher('\u03c3y')])), true)
})

test('appended log frames update the entry incrementally', async () => {
  const file = logPath('ws-a', 'session-a')
  const before = await snapshotTree(sessionsRoot)
  await appendEvents(file, [
    user(10, BASE + 1100, '追加的新事件 AppendedNeedle。'),
    assistant(11, BASE + 1200, [{ type: 'text', text: 'ZephyrLake 再次出现。' }]),
  ])
  const direct = await searchHistory({ sessionsRoot, query: 'AppendedNeedle', cache: false })
  assert.equal(direct.sessionsMatched, 1)
  const cached = await searchBoth('AppendedNeedle')
  assert.equal(cached.cache.appended, 1)
  assert.equal(cached.cache.rebuilt, 0)
  assert.equal(cached.sessions[0].bestMatch.seq, 10)
  const again = await searchBoth('ZephyrLake')
  assert.equal(again.cache.appended, 0)
  assert.equal(again.cache.fresh, 4)
  const list = await searchBoth('蓝鲸')
  assert.equal(list.sessions.find((item) => item.session.id === 'session-a').session.eventCount, 12)
  assert.notDeepEqual(await snapshotTree(sessionsRoot), before)
})

test('a rewritten log, a corrupt entry, and a held lock fall back to the full scan', async () => {
  const file = logPath('ws-a', 'session-a')
  const original = await fs.readFile(file)
  const rewritten = Buffer.concat([original, zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(user(12, BASE + 1300, '重写后的日志 RewrittenNeedle。'))}\n`))])
  const swapped = Buffer.concat([zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(header('session-a', BASE))}\n${JSON.stringify(user(0, BASE + 100, '完全不同的内容 DifferentNeedle。'))}\n`)), rewritten.subarray(original.length)])
  await fs.writeFile(file, swapped)
  const rewrittenResult = await searchBoth('DifferentNeedle')
  assert.equal(rewrittenResult.sessionsMatched, 1)
  assert.ok(rewrittenResult.cache.rebuilt >= 1, 'a rewritten prefix forces a rebuild')
  await fs.writeFile(file, original)
  await searchBoth('ZephyrLake')

  const metaFile = path.join(cacheDir, 'v1', 'ws-a', `${encodeSegment('session-a')}.meta`)
  const cacheFiles = await fs.readdir(path.join(cacheDir, 'v1', 'ws-a'))
  const datName = cacheFiles.find((name) => name.startsWith(`${encodeSegment('session-a')}.dat.`))
  assert.ok(datName, 'the entry has a data file')
  const datFile = path.join(cacheDir, 'v1', 'ws-a', datName)
  await fs.writeFile(datFile, Buffer.alloc(4))
  const corruptDat = await searchBoth('ZephyrLake')
  assert.equal(corruptDat.sessionsMatched, 1)
  const rebuiltDat = await searchBoth('ZephyrLake')
  assert.ok(rebuiltDat.cache.rebuilt >= 1, JSON.stringify(rebuiltDat.cache))

  await fs.writeFile(metaFile, Buffer.from('not a recall cache entry'))
  const corruptMeta = await searchBoth('ZephyrLake')
  assert.equal(corruptMeta.sessionsMatched, 1)

  const lockFile = path.join(cacheDir, 'v1', 'ws-a', `${encodeSegment('session-a')}.lock`)
  await fs.writeFile(lockFile, 'held by a test\n')
  await appendEvents(file, [user(13, BASE + 1400, '持锁期间追加 LockedAppendNeedle。')])
  const locked = await searchBoth('LockedAppendNeedle')
  assert.equal(locked.sessionsMatched, 1)
  assert.equal(locked.cache.locked, 1)
  assert.equal(locked.cache.appended, 0)
  await fs.rm(lockFile, { force: true })
  const unlocked = await searchBoth('LockedAppendNeedle')
  assert.equal(unlocked.cache.appended, 1)
})

test('a zero budget and a disabled cache leave the cache directory alone', async () => {
  const fresh = path.join(tempRoot, 'recall-cache-budget')
  const budget = await searchBoth('蓝鲸', { cache: { dir: fresh, budgetMs: 0 } })
  assert.equal(budget.cache.deferred >= 5, true)
  assert.equal(budget.cache.rebuilt, 0)
  await assert.rejects(fs.stat(fresh), (error) => error.code === 'ENOENT')
  const disabled = await searchHistory({ sessionsRoot, query: '蓝鲸', cache: false })
  assert.equal(disabled.cache, null)
  assert.equal(disabled.sessionsMatched, 1)
  assert.equal(resolveCacheConfig({ sessionsRoot }, { DSH_RECALL_NO_CACHE: '1' }), null)
  assert.equal(resolveCacheConfig({ sessionsRoot, cache: { dir: 'X' } }, { DSH_RECALL_NO_CACHE: '1' }), null)
  assert.equal(resolveCacheConfig({ sessionsRoot }, {}).dir, defaultCacheDir(sessionsRoot))
  assert.equal(
    resolveCacheConfig({ sessionsRoot, sessionsRootIsDefault: true }, { DSH_RECALL_CACHE_DIR: 'C:\\other' }).dir,
    path.resolve('C:\\other'),
  )
  assert.equal(resolveCacheConfig({ sessionsRoot, sessionsRootIsDefault: false }, { DSH_RECALL_CACHE_DIR: 'C:\\other' }).dir, defaultCacheDir(sessionsRoot))
})

test('torn, broken, unsupported, and mid-line logs are never cached', async () => {
  const entries = await fs.readdir(path.join(cacheDir, 'v1', 'ws-torn')).catch(() => [])
  assert.equal(entries.length, 0)
  assert.equal((await fs.readdir(path.join(cacheDir, 'v1', 'ws-plain')).catch(() => [])).length, 0)
  assert.equal((await fs.readdir(path.join(cacheDir, 'v1', 'ws-future')).catch(() => [])).length, 0)
  const broken = await fs.readdir(path.join(cacheDir, 'v1', 'ws-a')).catch(() => [])
  assert.equal(broken.some((name) => name.startsWith(`${encodeSegment('session-broken')}.`)), false)
  const torn = await searchBoth('TornPrefixToken')
  assert.ok(torn.warnings.some((item) => item.includes('session-torn')))
  const noLine = await searchBoth('NoTrailingNewlineToken')
  assert.equal(noLine.sessionsMatched, 1)
})

test('alternative queries combine with OR and respect limits', async () => {
  const single = await searchBoth('ZephyrLake')
  const combined = await searchBoth(['ZephyrLake', 'SubagentNeedle'])
  assert.equal(single.sessionsMatched, 1)
  assert.equal(combined.sessionsMatched, 2)
  assert.equal(combined.query, 'ZephyrLake | SubagentNeedle')
  const duplicate = await searchBoth(['ZephyrLake', 'zephyrlake  '])
  assert.equal(duplicate.query, 'ZephyrLake')
  const sameEvent = await searchHistory({ sessionsRoot, query: ['蓝鲸', '蓝鲸计划'], sessionId: 'session-a', cache: false })
  assert.equal(sameEvent.hits[0].score, 2)
  for (const query of [[], ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'], [7], ['ok', '']]) {
    await assert.rejects(searchHistory({ sessionsRoot, query, cache: false }), (error) => error instanceof RecallError && error.code === 'INVALID_ARGUMENT')
  }
})

test('workspace scope limits search and list to one working directory', async () => {
  const scoped = await searchBoth('Needle', { workspace: 'C:\\work\\beta' })
  assert.equal(scoped.sessionsMatched, 1)
  assert.equal(scoped.sessions[0].session.id, 'session-b')
  assert.equal(scoped.workspace, path.resolve('C:\\work\\beta'))
  assert.equal(scoped.scannedSessions, 1)
  const otherCase = await searchBoth('Needle', { workspace: 'c:\\WORK\\beta\\' })
  assert.equal(otherCase.sessionsMatched, process.platform === 'win32' ? 1 : 0)
  const list = await listHistory({ sessionsRoot, workspace: 'C:\\work\\alpha', cache: false })
  assert.deepEqual(list.sessions.map((session) => session.id).sort(), ['session-a', 'session-fuzz', 'session-noline', 'session-torn'])
  await assert.rejects(searchHistory({ sessionsRoot, query: 'x', workspace: '  ', cache: false }), /workspace must be/)
})

test('text-mode read shows searchable text within a budget', async () => {
  const result = await readHistoryEvent({ sessionsRoot, sessionId: 'session-a', seq: 1, cache: false })
  const text = formatReadResult(result, { format: 'text' })
  assert.match(text, /Text \(\d+ character\(s\)\):/)
  assert.match(text, /请记住 蓝鲸计划/)
  assert.doesNotMatch(text, /"surfaceOp"/)
  const clipped = formatReadResult(result, { format: 'text', maxChars: 4 })
  assert.match(clipped, /showing the first 4/)
  const empty = await readHistoryEvent({ sessionsRoot, sessionId: 'session-a', seq: 0, cache: false })
  assert.match(formatReadResult(empty, { format: 'text' }), /no searchable text/)
  assert.match(formatReadResult(result), /```json/)
})

test('CLI supports alternatives, workspace, text read, cache control, and index', async () => {
  const env = { ...process.env, DSH_RECALL_SESSIONS_ROOT: sessionsRoot, DSH_RECALL_CACHE_DIR: path.join(tempRoot, 'recall-cache-cli') }
  delete env.DSH_RECALL_NO_CACHE
  const run = (args, extraEnv = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...env, ...extraEnv }, timeout: 60000 })

  const index = run(['index', '--json'])
  assert.equal(index.status, 0, index.stderr)
  const indexJson = JSON.parse(index.stdout)
  assert.equal(indexJson.logs, 8)
  assert.equal(indexJson.indexed, 4, JSON.stringify(indexJson))
  assert.equal(indexJson.stats.rebuilt, 4, JSON.stringify(indexJson))
  assert.equal(indexJson.stats.failed, 1, 'the broken log is reported, not cached')
  const again = run(['index', '--json'])
  assert.equal(again.status, 0, again.stderr)
  assert.equal(JSON.parse(again.stdout).stats.rebuilt, 0)

  const alternatives = run(['search', 'ZephyrLake', '--or', 'SubagentNeedle', '--json'])
  assert.equal(alternatives.status, 0, alternatives.stderr)
  assert.equal(JSON.parse(alternatives.stdout).sessionsMatched, 2)

  const scoped = run(['search', 'Needle', '--cwd', 'C:\\work\\beta', '--json'])
  assert.equal(scoped.status, 0, scoped.stderr)
  assert.equal(JSON.parse(scoped.stdout).sessions[0].session.id, 'session-b')

  const text = run(['read', 'session-a', '1', '--text', '--max-chars', '6'])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /请记住 蓝/)
  assert.doesNotMatch(text.stdout, /"role": "user"/)

  const stats = run(['search', 'ZephyrLake', '--stats'])
  assert.equal(stats.status, 0, stats.stderr)
  assert.match(stats.stderr, /recall: \d+ms; cache fresh=/)

  const noCache = run(['search', 'ZephyrLake', '--no-cache', '--stats', '--json'])
  assert.equal(noCache.status, 0, noCache.stderr)
  assert.match(noCache.stderr, /cache off/)
  assert.equal(JSON.parse(noCache.stdout).sessionsMatched, 1)

  const disabled = run(['index'], { DSH_RECALL_NO_CACHE: '1' })
  assert.equal(disabled.status, 2)
  assert.match(disabled.stderr, /cache is disabled/)

  const pruned = run(['index', '--json', '--cache-dir', path.join(tempRoot, 'recall-cache-prune')])
  assert.equal(pruned.status, 0, pruned.stderr)
  const prunedJson = JSON.parse(pruned.stdout)
  assert.equal(prunedJson.cacheDir, path.join(tempRoot, 'recall-cache-prune'))
  await fs.rm(path.dirname(logPath('ws-b', 'session-fuzz')), { recursive: true, force: true })
  const afterPrune = run(['index', '--json', '--cache-dir', path.join(tempRoot, 'recall-cache-prune')])
  assert.equal(afterPrune.status, 0, afterPrune.stderr)
  assert.equal(JSON.parse(afterPrune.stdout).pruned, 1)

  const badFlag = run(['list', '--text'])
  assert.equal(badFlag.status, 2)
  const badOr = run(['list', '--or', 'x'])
  assert.equal(badOr.status, 2)
})

test('Host plugin reads only the requested live session and resolves workspace scope', async () => {
  const registeredTools = []
  const readCounts = new Map()
  const makeLive = (id, cwd, text) => ({
    id,
    header: header(id, BASE + 100000, { cwd }),
    async readEvents() {
      readCounts.set(id, (readCounts.get(id) ?? 0) + 1)
      return [user(0, BASE + 100100, text)]
    },
  })
  const liveA = makeLive('live-a', 'C:\\work\\alpha', 'LiveAlphaNeedle')
  const liveB = makeLive('live-b', 'C:\\work\\beta', 'LiveBetaNeedle')
  const ctx = {
    effect(factory) {
      const dispose = factory()
      return dispose
    },
    inject() {},
    tools: { register(tool) { registeredTools.push(tool); return () => {} } },
    sessions: { list: () => [liveA, liveB], get: (id) => (id === 'live-a' ? liveA : id === 'live-b' ? liveB : undefined) },
  }
  apply(ctx, { warmUp: false, cache: false })
  const tool = registeredTools[0]
  const exec = { signal: new AbortController().signal, callId: 'call_1', agent: { session: { header: { cwd: 'C:\\work\\alpha' } } } }
  const previousRoot = process.env.DSH_RECALL_SESSIONS_ROOT
  process.env.DSH_RECALL_SESSIONS_ROOT = sessionsRoot
  try {
    const read = await tool.execute({ action: 'read', session_id: 'live-b', seq: 0 }, exec)
    assert.match(read, /LiveBetaNeedle/)
    assert.deepEqual([...readCounts.entries()], [['live-b', 1]])
    const scoped = await tool.execute({ action: 'search', query: 'Needle', scope: 'workspace' }, exec)
    assert.match(scoped, /live-a/)
    assert.match(scoped, /session-a/)
    assert.doesNotMatch(scoped, /live-b/)
    assert.doesNotMatch(scoped, /Session session-b/)
    const everything = await tool.execute({ action: 'search', query: ['LiveBetaNeedle', 'SubagentNeedle'] }, exec)
    assert.match(everything, /live-b/)
    assert.match(everything, /session-c/)
    await assert.rejects(tool.execute({ action: 'search', query: 'x', scope: 'other' }, exec), /scope must be/)
    await assert.rejects(tool.execute({ action: 'search', query: 'x', scope: 'workspace' }, { signal: exec.signal }), /working directory/)
    await assert.rejects(tool.execute({ action: 'read', session_id: 'session-a', seq: 1, format: 'xml' }, exec), /format must be/)
    await assert.rejects(tool.execute({ action: 'read', session_id: 'session-a', seq: 1, format: 'text', max_chars: 0 }, exec), /max_chars must be/)
    const textRead = await tool.execute({ action: 'read', session_id: 'session-a', seq: 1, format: 'text', max_chars: 5 }, exec)
    assert.match(textRead, /请记住 蓝/)
  } finally {
    if (previousRoot === undefined) delete process.env.DSH_RECALL_SESSIONS_ROOT
    else process.env.DSH_RECALL_SESSIONS_ROOT = previousRoot
  }
})

test('the index command lock keeps concurrent runs apart', async () => {
  const dir = path.join(tempRoot, 'recall-cache-lock')
  const first = new RecallCache({ dir })
  const release = await first.acquireIndexLock()
  assert.equal(typeof release, 'function')
  const second = new RecallCache({ dir })
  assert.equal(await second.acquireIndexLock(), null)
  await release()
  const third = await second.acquireIndexLock()
  assert.equal(typeof third, 'function')
  await third()
})
