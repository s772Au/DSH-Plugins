import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { promises as fs, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as zlib from 'node:zlib'
import {
  RecallError,
  classifySurfaces,
  createQueryMatcher,
  defaultSessionsRoot,
  encodeSegment,
  extractEventText,
  formatListResult,
  formatReadResult,
  formatSearchResult,
  listHistory,
  readHistoryEvent,
  readPersistedLog,
  searchHistory,
  splitZstdFrames,
} from '../lib/recall-core.mjs'
import { apply } from '../index.js'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(TEST_DIR, '..')
const CLI = path.join(PLUGIN_DIR, 'bin', 'recall.mjs')
const WRAPPER = path.join(PLUGIN_DIR, 'bin', process.platform === 'win32' ? 'recall.cmd' : 'recall')
const BASE = Date.UTC(2026, 11, 10, 0, 0, 0)

let tempRoot
let sessionsRoot
let snapshotBefore
let alphaHeader
let liveOnlyHeader

function header(id, createdAt, extra = {}) {
  return {
    type: 'session',
    version: 4,
    id,
    createdAt,
    cwd: 'C:\\work\\default',
    isSeeded: false,
    agentPreset: 'standard',
    ...extra,
  }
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

function zstdFrames(lines, groups = 3) {
  const frames = []
  const size = Math.max(1, Math.ceil(lines.length / groups))
  for (let start = 0; start < lines.length; start += size) {
    const chunk = lines.slice(start, start + size)
    frames.push(zlib.zstdCompressSync(Buffer.from(`${chunk.join('\n')}\n`)))
  }
  return frames
}

async function writeSession({ workspace, id, logHeader, events, compressed = true, truncatedTail = false, version = 4 }) {
  const directory = path.join(sessionsRoot, workspace, encodeSegment(id))
  await fs.mkdir(directory, { recursive: true })
  const extension = compressed ? '.zstd' : ''
  const file = path.join(directory, `session.v${version}.jsonl${extension}`)
  const lines = [JSON.stringify(logHeader), ...events.map((event) => JSON.stringify(event))]
  if (!compressed) {
    await fs.writeFile(file, `${lines.join('\n')}\n`, 'utf8')
    return file
  }
  const frames = zstdFrames(lines, 3)
  let data
  if (truncatedTail) {
    const last = frames[frames.length - 1]
    const complete = frames.slice(0, -1)
    data = Buffer.concat([...complete, last.subarray(0, Math.max(5, Math.floor(last.length / 2)))])
  } else {
    data = Buffer.concat(frames)
  }
  await fs.writeFile(file, data)
  return file
}

async function snapshotTree(root) {
  const output = {}
  async function walk(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true })
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else {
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

async function buildFixture() {
  const alphaEvents = [
    { type: 'turn/start', seq: 0, time: BASE + 100000, data: { turn: 1 } },
    user(1, BASE + 101000, '请记住 蓝鲸计划 的原始决定，代号 ZephyrLake。'),
    assistant(2, BASE + 102000, [{ type: 'text', text: '我们先尝试旧缓存方案 OldCache-缺页。' }]),
    {
      type: 'tool/call',
      seq: 3,
      time: BASE + 103000,
      data: { turn: 1, step: 1, callId: 'call_1', name: 'pwsh', arguments: '{"command":"Get-ChildItem"}' },
    },
    {
      type: 'tool/result',
      seq: 4,
      time: BASE + 104000,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'call_1',
          source: { kind: 'tool', callId: 'call_1' },
          content: [{ type: 'text', text: '工具输出 alpha-token-封存' }],
        },
      },
      surfaceOp: 'append',
    },
    user(5, BASE + 105000, '压缩摘要：蓝鲸计划 已归档为 QilinArchive。', {
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 },
      sourceEventSeqs: [1, 2],
    }),
    {
      type: 'todo/write',
      seq: 6,
      time: BASE + 106000,
      data: { todos: [{ content: '验证回滚方案', status: 'pending', id: 'todo_1' }] },
    },
    {
      type: 'turn/end',
      seq: 7,
      time: BASE + 107000,
      data: { turn: 1, reason: { kind: 'error', error: { message: 'SocketReset-7788' } } },
    },
    {
      type: 'session/title',
      seq: 8,
      time: BASE + 108000,
      data: { title: '蓝鲸计划回顾', messageSeqs: [1], source: { kind: 'user' } },
    },
    assistant(9, BASE + 109000, [{ type: 'text', text: '新会话尾：公开结论是保留 OrbitToken。' }]),
  ]
  alphaHeader = header('session-alpha', BASE, { cwd: 'C:\\work\\alpha' })
  await writeSession({ workspace: 'work-alpha', id: 'session-alpha', logHeader: alphaHeader, events: alphaEvents })

  await writeSession({
    workspace: 'work-beta',
    id: 'session-beta',
    logHeader: header('session-beta', BASE + 1000, {
      cwd: 'C:\\work\\beta',
      parentSession: 'session-alpha',
      origin: 'subagent',
      delegationDepth: 1,
    }),
    events: [
      user(0, BASE + 500000, '跨工作区提示：MelonFox 需要升级。'),
      assistant(1, BASE + 501000, [{ type: 'text', text: '已确认 MelonFox 流程。' }]),
      { type: 'turn/end', seq: 2, time: BASE + 502000, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
  })

  const gammaEvents = [
    user(0, BASE + 300000, '中文测试：只读检索可以命中这句话里的子串。'),
    assistant(1, BASE + 301000, [{ type: 'text', text: 'CaseInsensitive Needle混合大小写。' }]),
    {
      type: 'developer/message',
      seq: 2,
      time: BASE + 302000,
      data: { turn: 1, step: 1, message: { role: 'developer', content: [{ type: 'text', text: 'DeveloperMarker 不应被搜索' }] } },
    },
    assistant(3, BASE + 303000, [{ type: 'reasoning', text: 'ReasoningOnlyMarker' }, { type: 'text', text: 'FinalVisibleText' }]),
    { type: 'session/title', seq: 4, time: BASE + 304000, data: { title: '只读检索测试', messageSeqs: [0], source: { kind: 'user' } } },
  ]
  await writeSession({
    workspace: 'work-gamma',
    id: 'session-gamma',
    logHeader: header('session-gamma', BASE + 2000, { cwd: 'C:\\work\\gamma' }),
    events: gammaEvents,
    compressed: false,
  })

  await writeSession({
    workspace: 'work-weird',
    id: 'session/Ω~1.x',
    logHeader: header('session/Ω~1.x', BASE + 3000, { cwd: 'C:\\work\\weird' }),
    events: [user(0, BASE + 200000, 'SpecialIdToken 特殊标识')],
    compressed: false,
  })

  await writeSession({
    workspace: 'work-torn',
    id: 'session-torn',
    logHeader: header('session-torn', BASE + 4000, { cwd: 'C:\\work\\torn' }),
    events: [user(0, BASE + 100000, 'TornPrefixToken'), user(1, BASE + 100500, 'LostTailToken')],
    truncatedTail: true,
  })

  // A corrupted zstd file and an unsupported future generation are skipped with warnings.
  let brokenDir = path.join(sessionsRoot, 'work-alpha', encodeSegment('session-broken'))
  await fs.mkdir(brokenDir, { recursive: true })
  await fs.writeFile(path.join(brokenDir, 'session.v4.jsonl.zstd'), Buffer.from('this is not a zstd frame'))

  await writeSession({
    workspace: 'work-alpha',
    id: 'session-future',
    logHeader: { ...header('session-future', BASE + 5000), version: 5 },
    events: [user(0, BASE + 50, 'FutureOnlyToken')],
    version: 5,
  })
}

before(async () => {
  // This suite pins the pure full-scan behavior and asserts that nothing is
  // written anywhere under the fixture root, so the derived cache stays off.
  process.env.DSH_RECALL_NO_CACHE = '1'
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-recall-test-'))
  sessionsRoot = path.join(tempRoot, 'sessions')
  await buildFixture()
  liveOnlyHeader = header('session-live-only', BASE + 7000, { cwd: 'C:\\work\\live' })
  snapshotBefore = await snapshotTree(tempRoot)
})

after(async () => {
  if (tempRoot !== undefined) await fs.rm(tempRoot, { recursive: true, force: true })
  delete process.env.DSH_RECALL_NO_CACHE
})

test('zstd frame scanner handles concatenated frames, skips skippable frames, and reports a torn tail', async () => {
  const file = path.join(sessionsRoot, 'work-alpha', encodeSegment('session-alpha'), 'session.v4.jsonl.zstd')
  const bytes = await fs.readFile(file)
  const { frames, ignoredTailBytes } = splitZstdFrames(bytes)
  assert.ok(frames.length >= 3)
  assert.equal(ignoredTailBytes, 0)
  const decoded = Buffer.concat(frames.map((frame) => zlib.zstdDecompressSync(frame))).toString('utf8')
  assert.match(decoded, /ZephyrLake/)
  const skippable = Buffer.alloc(8)
  skippable.writeUInt32LE(0x184D2A50, 0)
  skippable.writeUInt32LE(0, 4)
  assert.equal(splitZstdFrames(Buffer.concat([skippable, bytes])).frames.length, frames.length)

  const torn = await readHistoryEvent({ sessionsRoot, sessionId: 'session-torn', seq: 0 })
  assert.match(JSON.stringify(torn.target.event), /TornPrefixToken/)
  assert.ok(torn.warnings.some((item) => item.includes('incomplete trailing Zstandard frame')))

  // Reserved frame-header bits are corruption (matching DSH's scanner), not a torn tail.
  const frame = zlib.zstdCompressSync(Buffer.from('{"type":"session"}\n'))
  const reserved = Buffer.from(frame)
  reserved[4] |= 0x08
  assert.throws(
    () => splitZstdFrames(reserved),
    (error) => error instanceof RecallError && error.code === 'INVALID_ZSTD',
  )
})

test('recovers complete JSONL records from a torn multi-block frame and handles an empty final frame', async () => {
  const recoveryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-recall-recovery-'))
  try {
    const id = 'session-recovered'
    const lines = []
    for (let index = 0; index < 20; index += 1) {
      lines.push(JSON.stringify({
        type: 'user/message',
        seq: index,
        time: BASE + index,
        data: { role: 'user', content: [{ type: 'text', text: `RecoverNeedle-${index} ${randomBytes(8000).toString('base64')}` }] },
        surfaceOp: 'append',
      }))
    }
    const frame = zlib.zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`))
    assert.ok(frame.length > 130000, 'fixture must span multiple zstd blocks')
    const headerFrame = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(header(id, BASE, { cwd: 'C:\\work\\recovered' }))}\n`))
    const directory = path.join(recoveryRoot, 'work-recovery', encodeSegment(id))
    await fs.mkdir(directory, { recursive: true })
    const file = path.join(directory, 'session.v4.jsonl.zstd')
    await fs.writeFile(file, Buffer.concat([headerFrame, frame.subarray(0, Math.floor(frame.length * 0.8))]))

    const parsed = await readPersistedLog(file)
    assert.ok(parsed.events.length > 0 && parsed.events.length < 20)
    assert.ok(parsed.warnings.some((item) => item.includes('recovered') && item.includes('incomplete trailing Zstandard frame')))
    const lastRecovered = parsed.events[parsed.events.length - 1].seq
    const found = await searchHistory({ sessionsRoot: recoveryRoot, query: `RecoverNeedle-${lastRecovered}`, limit: 5 })
    assert.ok(found.sessions.some((item) => item.session.id === id))
    const read = await readHistoryEvent({ sessionsRoot: recoveryRoot, sessionId: id, seq: lastRecovered })
    assert.match(JSON.stringify(read.target.event), new RegExp(`RecoverNeedle-${lastRecovered}`))

    // On runtimes that only decode the first frame in one shot, a valid empty
    // trailing frame must not make the whole-buffer fast path drop middle frames.
    const emptyLastFile = path.join(recoveryRoot, 'empty-last.v4.jsonl.zstd')
    const alpha = Buffer.from(`${JSON.stringify({ type: 'user/message', seq: 0, time: BASE, data: { content: [{ type: 'text', text: 'AlphaNeedle' }] }, surfaceOp: 'append' })}\n`)
    const beta = Buffer.from(`${JSON.stringify({ type: 'user/message', seq: 1, time: BASE + 1, data: { content: [{ type: 'text', text: 'BetaNeedle' }] }, surfaceOp: 'append' })}\n`)
    await fs.writeFile(emptyLastFile, Buffer.concat([
      zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(header('empty-last', BASE))}\n`)),
      zlib.zstdCompressSync(alpha),
      zlib.zstdCompressSync(beta),
      zlib.zstdCompressSync(Buffer.alloc(0)),
    ]))
    const emptyLast = await readPersistedLog(emptyLastFile)
    assert.deepEqual(emptyLast.events.map((event) => event.seq), [0, 1])
  } finally {
    await fs.rm(recoveryRoot, { recursive: true, force: true })
  }
})

test('listHistory lists all readable sessions by recent activity and reports skipped logs', async () => {
  const listed = await listHistory({ sessionsRoot, limit: 10 })
  const ids = listed.sessions.map((session) => session.id)
  assert.deepEqual(ids.slice(0, 5), ['session-beta', 'session-gamma', 'session/Ω~1.x', 'session-alpha', 'session-torn'])
  assert.equal(listed.total, 5)
  assert.equal(listed.shown, 5)
  assert.equal(listed.hasMore, false)
  assert.ok(!ids.includes('session-future'))
  assert.ok(!ids.includes('session-broken'))
  const gamma = listed.sessions.find((session) => session.id === 'session-gamma')
  assert.equal(gamma.title, '只读检索测试')
  assert.equal(gamma.eventCount, 5)
  const beta = listed.sessions.find((session) => session.id === 'session-beta')
  assert.equal(beta.origin, 'subagent')
  assert.equal(beta.parentSession, 'session-alpha')
  assert.ok(listed.warnings.some((item) => item.includes('unsupported log version 5')))
  assert.ok(listed.warnings.some((item) => item.includes('skipped unreadable session log')))

  const limited = await listHistory({ sessionsRoot, limit: 2 })
  assert.equal(limited.shown, 2)
  assert.equal(limited.hasMore, true)
})

test('literal search crosses workspaces, ignores case, is whitespace-flexible, and matches Chinese substrings', async () => {
  const chinese = await searchHistory({ sessionsRoot, query: '只读检索', limit: 5 })
  const gammaHit = chinese.sessions.find((item) => item.session.id === 'session-gamma')
  assert.ok(gammaHit)
  assert.match(gammaHit.bestMatch.snippet, /只读检索/)
  assert.equal(gammaHit.bestMatch.seq, 0)

  const flex = await searchHistory({ sessionsRoot, query: 'caseinsensitive   needle', limit: 5 })
  const flexHit = flex.sessions.find((item) => item.session.id === 'session-gamma')
  assert.ok(flexHit)
  assert.equal(flexHit.bestMatch.seq, 1)

  const crossWorkspace = await searchHistory({ sessionsRoot, query: 'melonfox', limit: 5 })
  assert.deepEqual(crossWorkspace.sessions.map((item) => item.session.id), ['session-beta'])
  assert.equal(crossWorkspace.sessions[0].session.cwd, 'C:\\work\\beta')

  const special = await searchHistory({ sessionsRoot, query: 'SpecialIdToken', limit: 5 })
  assert.deepEqual(special.sessions.map((item) => item.session.id), ['session/Ω~1.x'])

  // Regex syntax is treated literally rather than executed.
  const literalPunctuation = await searchHistory({ sessionsRoot, query: 'OldCache-缺页', limit: 5 })
  assert.deepEqual(literalPunctuation.sessions.map((item) => item.session.id), ['session-alpha'])
  const notSyntax = await searchHistory({ sessionsRoot, query: '.*', limit: 5 })
  assert.equal(notSyntax.eventsMatched, 0)

  // Quotes/backslashes are JSON-escaped in the raw log; the search must fall
  // back to full parsing and still match the decoded semantic text.
  const escaped = await searchHistory({ sessionsRoot, query: '"command":"Get-ChildItem"', limit: 5 })
  assert.deepEqual(escaped.sessions.map((item) => item.session.id), ['session-alpha'])
  const backslash = await searchHistory({ sessionsRoot, query: 'C:\\work\\alpha', sessionId: 'session-alpha', limit: 5 })
  assert.equal(backslash.eventsMatched, 0)
})

test('search retains shadowed history, searches structured events, and excludes non-searchable text', async () => {
  const shadowed = await searchHistory({ sessionsRoot, query: 'OldCache', limit: 5 })
  const alpha = shadowed.sessions.find((item) => item.session.id === 'session-alpha')
  assert.ok(alpha)
  assert.equal(alpha.bestMatch.seq, 2)
  assert.equal(alpha.bestMatch.surface, 'shadowed')

  const currentSummary = await searchHistory({ sessionsRoot, query: 'QilinArchive', limit: 5 })
  assert.equal(currentSummary.sessions[0].bestMatch.seq, 5)
  assert.equal(currentSummary.sessions[0].bestMatch.surface, 'current')

  for (const query of ['Get-ChildItem', '验证回滚方案', 'SocketReset-7788', 'alpha-token-封存', 'OrbitToken']) {
    const result = await searchHistory({ sessionsRoot, query, limit: 5 })
    assert.ok(result.sessions.some((item) => item.session.id === 'session-alpha'), `expected alpha hit for ${query}`)
  }
  for (const query of ['DeveloperMarker', 'ReasoningOnlyMarker', '蓝鲸计划回顾']) {
    const result = await searchHistory({ sessionsRoot, query, limit: 5 })
    assert.equal(result.eventsMatched, 0, `expected no semantic hit for ${query}`)
  }
  assert.equal(extractEventText({ type: 'session/title', data: { title: 'x' } }), '')

  const all = await searchHistory({ sessionsRoot, query: 'MelonFox', limit: 1 })
  assert.equal(all.sessionsMatched, 1)
  assert.equal(all.sessionsShown, 1)
  assert.equal(all.eventsMatched, 2)
  assert.equal(all.hasMore, true)

  const one = await searchHistory({ sessionsRoot, query: '蓝鲸计划', sessionId: 'session-alpha', limit: 1 })
  assert.equal(one.scope, 'session')
  assert.equal(one.eventsMatched, 2)
  assert.equal(one.hits.length, 1)
  assert.equal(one.hasMore, true)
  assert.ok(one.hits.every((hit) => hit.sessionId === 'session-alpha'))
  const both = await searchHistory({ sessionsRoot, query: '蓝鲸计划', sessionId: 'session-alpha', limit: 2 })
  assert.equal(both.hits.length, 2)
  assert.equal(both.hasMore, false)
  assert.deepEqual(both.hits.map((hit) => hit.seq).sort((a, b) => a - b), [1, 5])
})

test('classifySurfaces uses positional replacements without deleting shadowed events', () => {
  const surfaces = classifySurfaces([
    user(0, 1, 'a'),
    assistant(1, 2, [{ type: 'text', text: 'b' }]),
    user(2, 3, 'summary', { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 }, sourceEventSeqs: [0, 1] }),
    { type: 'turn/end', seq: 3, time: 4, data: { reason: { kind: 'completed' } } },
  ])
  assert.equal(surfaces.get(0), 'shadowed')
  assert.equal(surfaces.get(1), 'shadowed')
  assert.equal(surfaces.get(2), 'current')
  assert.equal(surfaces.get(3), 'log-only')
  assert.equal(createQueryMatcher('a.b[1]').source, 'a\\.b\\[1\\]')
})

test('readHistoryEvent returns the full target event plus bounded raw neighbors', async () => {
  const window = await readHistoryEvent({ sessionsRoot, sessionId: 'session-alpha', seq: 2, before: 1, after: 2 })
  assert.equal(window.target.event.seq, 2)
  assert.equal(window.target.surface, 'shadowed')
  assert.match(JSON.stringify(window.target.event), /OldCache-缺页/)
  assert.deepEqual(window.before.map((item) => item.event.seq), [1])
  assert.deepEqual(window.after.map((item) => item.event.seq), [3, 4])
  assert.equal(window.windowStartSeq, 1)
  assert.equal(window.windowEndSeq, 4)
  assert.equal(window.before[0].surface, 'shadowed')
  assert.equal(window.after[0].surface, 'log-only')

  const edge = await readHistoryEvent({ sessionsRoot, sessionId: 'session-gamma', seq: 0, before: 50, after: 0 })
  assert.equal(edge.before.length, 0)
  assert.equal(edge.after.length, 0)
  assert.equal(edge.target.event.type, 'user/message')
  await assert.rejects(
    readHistoryEvent({ sessionsRoot, sessionId: 'session-alpha', seq: 999 }),
    (error) => error instanceof RecallError && error.code === 'EVENT_NOT_FOUND',
  )
  await assert.rejects(
    readHistoryEvent({ sessionsRoot, sessionId: 'missing-session', seq: 0 }),
    (error) => error instanceof RecallError && error.code === 'SESSION_NOT_FOUND',
  )
})

test('live session snapshots override persisted duplicates and add live-only sessions', async () => {
  const liveSessions = [
    {
      header: alphaHeader,
      events: [user(0, BASE + 900000, 'Live版本覆盖 OriginalLiveMarker')],
    },
    {
      header: liveOnlyHeader,
      events: [user(0, BASE + 900500, '仅内存 LiveOnlyOrbit')],
    },
  ]
  const liveHit = await searchHistory({ sessionsRoot, query: 'OriginalLiveMarker', limit: 5, liveSessions })
  assert.deepEqual(liveHit.sessions.map((item) => item.session.id), ['session-alpha'])
  assert.equal(liveHit.sessions[0].session.live, true)
  assert.equal(liveHit.sessions[0].session.persisted, false)

  const liveOnly = await searchHistory({ sessionsRoot, query: 'LiveOnlyOrbit', limit: 5, liveSessions })
  assert.deepEqual(liveOnly.sessions.map((item) => item.session.id), ['session-live-only'])

  const stale = await searchHistory({ sessionsRoot, query: 'OldCache', limit: 5, liveSessions })
  assert.equal(stale.eventsMatched, 0)

  const listed = await listHistory({ sessionsRoot, limit: 10, liveSessions })
  const liveAlpha = listed.sessions.find((item) => item.id === 'session-alpha')
  assert.equal(liveAlpha.live, true)
  assert.ok(listed.sessions.some((item) => item.id === 'session-live-only'))
  assert.equal(listed.sessions[0].id, 'session-live-only')

  const readLive = await readHistoryEvent({ sessionsRoot, sessionId: 'session-live-only', seq: 0, liveSessions })
  assert.equal(readLive.live, true)
  assert.match(JSON.stringify(readLive.target.event), /LiveOnlyOrbit/)
})

test('formatters render readable, bounded guidance and warnings', async () => {
  const search = await searchHistory({ sessionsRoot, query: '只读检索', limit: 1 })
  const searchText = formatSearchResult(search)
  assert.match(searchText, /Recall "只读检索"/)
  assert.match(searchText, /session-gamma/)
  assert.doesNotMatch(searchText, /More matches are available/)

  const multi = await searchHistory({ sessionsRoot, query: 'MelonFox', limit: 1 })
  assert.match(formatSearchResult(multi), /More matches are available/)

  const sessionSearch = await searchHistory({ sessionsRoot, query: '蓝鲸计划', sessionId: 'session-alpha', limit: 1 })
  const sessionText = formatSearchResult(sessionSearch)
  assert.match(sessionText, /Matches for "蓝鲸计划"/)
  assert.match(sessionText, /seq \d+ \|/)

  const list = await listHistory({ sessionsRoot, limit: 2 })
  const listText = formatListResult(list)
  assert.match(listText, /Sessions: showing 2 of 5/)
  assert.match(listText, /raise limit/)
  assert.match(listText, /Warnings \(/)

  const read = await readHistoryEvent({ sessionsRoot, sessionId: 'session-alpha', seq: 2, before: 1, after: 1 })
  const readText = formatReadResult(read)
  assert.match(readText, /Target event: seq 2 \| assistant\/message \| shadowed/)
  assert.match(readText, /```json/)
  assert.match(readText, /Before:/)
  assert.match(readText, /After:/)
})

test('invalid arguments are rejected before reading the corpus', async () => {
  for (const query of ['', '   ', 'x\0y', 7]) {
    await assert.rejects(searchHistory({ sessionsRoot, query }), (error) => error instanceof RecallError && error.code === 'INVALID_ARGUMENT')
  }
  for (const limit of [0, -1, 51, 1.5]) {
    await assert.rejects(searchHistory({ sessionsRoot, query: 'a', limit }), (error) => error instanceof RecallError && error.code === 'INVALID_ARGUMENT')
  }
  await assert.rejects(listHistory({ sessionsRoot, limit: 101 }), (error) => error instanceof RecallError && error.code === 'INVALID_ARGUMENT')
  await assert.rejects(readHistoryEvent({ sessionsRoot, sessionId: 'session-alpha', seq: -1 }), (error) => error instanceof RecallError && error.code === 'INVALID_ARGUMENT')
  await assert.rejects(readHistoryEvent({ sessionsRoot, sessionId: 'session-alpha', seq: 1.5 }), (error) => error instanceof RecallError && error.code === 'INVALID_ARGUMENT')
  await assert.rejects(readHistoryEvent({ sessionsRoot, sessionId: 'session-alpha', seq: 1, before: 51 }), (error) => error instanceof RecallError && error.code === 'INVALID_ARGUMENT')
  await assert.rejects(searchHistory({ sessionsRoot, query: 'x', sessionId: 'missing' }), (error) => error instanceof RecallError && error.code === 'SESSION_NOT_FOUND')
  await assert.rejects(
    searchHistory({ sessionsRoot, query: 'FutureOnlyToken', sessionId: 'session-future' }),
    (error) => error instanceof RecallError && error.code === 'UNSUPPORTED_FORMAT',
  )
  await assert.rejects(
    readHistoryEvent({ sessionsRoot, sessionId: 'session-future', seq: 0 }),
    (error) => error instanceof RecallError && error.code === 'UNSUPPORTED_FORMAT',
  )
  assert.equal(defaultSessionsRoot({ DSH_HOME: 'C:\\dsh-home' }), path.join('C:\\dsh-home', 'sessions'))
  assert.equal(defaultSessionsRoot({ DSH_RECALL_SESSIONS_ROOT: 'C:\\custom' }), path.resolve('C:\\custom'))
})

test('CLI supports search, list, read, JSON, text, help, and stable errors', async () => {
  const env = { ...process.env, DSH_HOME: path.join(tempRoot, 'empty-home'), DSH_RECALL_SESSIONS_ROOT: sessionsRoot }
  const run = (args, extraEnv = {}) => spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...env, ...extraEnv },
    timeout: 30000,
  })

  const search = run(['search', '只读检索', '--limit', '2', '--json'])
  assert.equal(search.status, 0, search.stderr)
  const searchJson = JSON.parse(search.stdout)
  assert.equal(searchJson.sessions[0].session.id, 'session-gamma')

  const sessionSearch = run(['search', '蓝鲸计划', '--session', 'session-alpha', '--limit', '1', '--json'])
  assert.equal(sessionSearch.status, 0, sessionSearch.stderr)
  assert.equal(JSON.parse(sessionSearch.stdout).scope, 'session')

  const list = run(['list', '--limit', '2', '--json'])
  assert.equal(list.status, 0, list.stderr)
  const listJson = JSON.parse(list.stdout)
  assert.equal(listJson.shown, 2)
  assert.equal(listJson.hasMore, true)

  const read = run(['read', 'session-alpha', '2', '--before', '1', '--after', '1', '--json'])
  assert.equal(read.status, 0, read.stderr)
  const readJson = JSON.parse(read.stdout)
  assert.equal(readJson.target.event.seq, 2)
  assert.equal(readJson.target.surface, 'shadowed')

  const text = run(['search', 'caseinsensitive needle', '--limit', '1'])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /Recall "caseinsensitive needle"/)
  assert.match(text.stdout, /CaseInsensitive Needle/)

  const help = run(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /Recall — read-only search/)
  assert.match(help.stdout, /DSH_HOME/)

  const badCommand = run(['explode'])
  assert.equal(badCommand.status, 2)
  const missing = run(['read', 'missing-session', '0'])
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /SESSION_NOT_FOUND/)
  const badSeq = run(['read', 'session-alpha', 'not-a-number'])
  assert.equal(badSeq.status, 2)
  const consumedFlag = run(['search', 'x', '--root', '--json'])
  assert.equal(consumedFlag.status, 2)
  assert.match(consumedFlag.stderr, /--root requires a value/)
  const emptyRoot = run(['list', '--root', ''])
  assert.equal(emptyRoot.status, 2)
  assert.match(emptyRoot.stderr, /--root requires a non-empty value/)
})

test('terminal wrapper forwards DSH_RECALL_BIN invocation, UTF-8 arguments, JSON, and exit codes', async () => {
  const env = { ...process.env, DSH_NODE_EXECUTABLE: process.execPath, DSH_HOME: path.join(tempRoot, 'empty-home'), DSH_RECALL_SESSIONS_ROOT: sessionsRoot }
  if (process.platform === 'win32') {
    // Batch files require the Windows command processor. Use the same shell path through a single command line.
    const okLine = `"${WRAPPER}" search "只读检索" --limit 1 --json`
    const ok = spawnSync(okLine, { encoding: 'utf8', env, timeout: 30000, shell: true })
    assert.equal(ok.status, 0, ok.stderr)
    assert.equal(JSON.parse(ok.stdout).sessions[0].session.id, 'session-gamma')
    const failLine = `"${WRAPPER}" read missing-session 0`
    const failed = spawnSync(failLine, { encoding: 'utf8', env, timeout: 30000, shell: true })
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, /SESSION_NOT_FOUND/)
  } else {
    const ok = spawnSync(WRAPPER, ['search', '只读检索', '--limit', '1', '--json'], { encoding: 'utf8', env, timeout: 30000 })
    assert.equal(ok.status, 0, ok.stderr)
    assert.equal(JSON.parse(ok.stdout).sessions[0].session.id, 'session-gamma')
  }
})

test('Host plugin registers recall and DSH_RECALL_BIN, then executes against live plus persisted history', async () => {
  const registeredTools = []
  const envContributors = []
  const disposers = []
  liveOnlyHeader = header('session-live-only', BASE + 7000, { cwd: 'C:\\work\\live' })
  const liveSession = {
    id: 'session-live-only',
    header: liveOnlyHeader,
    async readEvents() {
      return [
        user(0, BASE + 900500, '仅内存 PluginRuntimeOrbit'),
        {
          type: 'tool/call',
          seq: 1,
          time: BASE + 900600,
          data: { turn: 1, step: 1, callId: 'call_previous', name: 'recall', arguments: '{"action":"search","query":"LegacyCallMarker"}' },
        },
        {
          type: 'assistant/message',
          seq: 2,
          time: BASE + 900650,
          data: {
            turn: 1,
            step: 1,
            message: {
              role: 'assistant',
              content: [
                { type: 'text', text: '实时助手文本 AssistantStepText' },
                { type: 'tool-call', id: 'call_active', name: 'recall', arguments: '{"action":"search","query":"OnlyInActiveCallProbe"}' },
              ],
            },
            stream: [],
          },
          surfaceOp: 'append',
        },
        {
          type: 'tool/call',
          seq: 3,
          time: BASE + 900700,
          data: { turn: 1, step: 1, callId: 'call_active', name: 'recall', arguments: '{"action":"search","query":"OnlyInActiveCallProbe"}' },
        },
      ]
    },
  }
  const ctx = {
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    inject(dependencies, callback) {
      if (!dependencies.includes('shellEnv')) return
      callback({
        effect(factory) {
          const dispose = factory()
          if (typeof dispose === 'function') disposers.push(dispose)
          return dispose
        },
        shellEnv: {
          register(contributor) {
            envContributors.push(contributor)
            return () => {}
          },
        },
      })
    },
    tools: {
      register(tool) {
        registeredTools.push(tool)
        return () => {}
      },
    },
    sessions: { list: () => [liveSession] },
  }
  apply(ctx)
  assert.equal(registeredTools.length, 1)
  const tool = registeredTools[0]
  assert.equal(tool.name, 'recall')
  assert.deepEqual(tool.parameters.required, ['action'])
  assert.equal(tool.parameters.additionalProperties, false)
  assert.match(tool.description, /Read-only recall/)
  assert.match(tool.description, /DSH_RECALL_BIN/)
  assert.equal(tool.host, 'independent')
  assert.equal(tool.isConcurrencySafe({}), true)
  assert.equal(typeof tool.execute, 'function')
  assert.equal(tool.output.render({}, 'hello')[0].text, 'hello')

  assert.equal(envContributors.length, 1)
  const contributor = envContributors[0]
  assert.ok(Object.hasOwn(contributor.variables, 'DSH_RECALL_BIN'))
  const resolved = contributor.resolve({})
  assert.equal(resolved.DSH_RECALL_BIN, WRAPPER)
  assert.equal(existsSync(resolved.DSH_RECALL_BIN), true)
  assert.equal(contributor.resolve({ DSH_RECALL_BIN: 'bad' }).DSH_RECALL_BIN, WRAPPER)

  const previousRoot = process.env.DSH_RECALL_SESSIONS_ROOT
  process.env.DSH_RECALL_SESSIONS_ROOT = sessionsRoot
  try {
    const signal = new AbortController().signal
    const liveSearch = await tool.execute({ action: 'search', query: 'PluginRuntimeOrbit' }, { signal, callId: 'call_active' })
    assert.match(liveSearch, /session-live-only/)
    assert.match(liveSearch, /live/)
    const legacySearch = await tool.execute({ action: 'search', query: 'LegacyCallMarker' }, { signal, callId: 'call_active' })
    assert.match(legacySearch, /session-live-only/)
    const selfOnly = await tool.execute({ action: 'search', query: 'OnlyInActiveCallProbe' }, { signal, callId: 'call_active' })
    assert.match(selfOnly, /No match in \d+ scanned session/)
    assert.doesNotMatch(selfOnly, /Session session-live-only/)
    const assistantText = await tool.execute({ action: 'search', query: 'AssistantStepText' }, { signal, callId: 'call_active' })
    assert.match(assistantText, /session-live-only/)
    const liveRead = await tool.execute({ action: 'read', session_id: 'session-live-only', seq: 0 }, { signal, callId: 'call_active' })
    assert.match(liveRead, /PluginRuntimeOrbit/)
    const list = await tool.execute({ action: 'list', limit: 2 }, { signal, callId: 'call_active' })
    assert.match(list, /Sessions: showing 2 of 6/)
    assert.match(list, /session-live-only/)
    await assert.rejects(tool.execute({ action: 'search', query: 'x', limit: 0 }, { signal }), /limit must be an integer/)
    await assert.rejects(tool.execute({ action: 'explode' }, { signal }), /action must be/)
    await assert.rejects(tool.execute({ action: 'search', query: 'x', session_id: 'no-such' }, { signal }), /Session not found/)
  } finally {
    if (previousRoot === undefined) delete process.env.DSH_RECALL_SESSIONS_ROOT
    else process.env.DSH_RECALL_SESSIONS_ROOT = previousRoot
  }
})

test('all operations leave every persisted fixture byte-, mtime-, and path-identical', async () => {
  const snapshotAfter = await snapshotTree(tempRoot)
  assert.deepEqual(snapshotAfter, snapshotBefore)
})
