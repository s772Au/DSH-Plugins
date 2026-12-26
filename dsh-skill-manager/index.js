/**
 * Host half of @local/dsh-skill-manager.
 *
 * DSH's skill registry is one host-plane service with layers: host-plane
 * providers register into its global layer, while a plugin an agent preset
 * mounts (the `skill-filesystem` row that discovers user, project, bundled and
 * custom skills) registers into that preset's layer, and every agent reads the
 * merged catalog its scope chain selects. The registry exposes no way to
 * exclude a skill, and every consumer (`dsh-tool-skill` for the model catalog,
 * the `skill` tool and the `/name` gesture, and `sessionSkillCatalog` for the
 * composer's `/` menu) filters by the invocation policy the winning provider
 * reports. This plugin therefore
 *
 *  - registers one provider that re-lists every disabled skill at rank 0 with
 *    `modelInvocable: false, userInvocable: false` and never loads its body, in
 *    the global layer and in the layer of every live agent, so a disabled skill
 *    disappears from every consumer, whatever its source or preset;
 *  - lists what DSH can see by reading every view: the global layer, every
 *    agent preset's scope (with and without each workspace directory), and
 *    every live agent's own scope;
 *  - keeps the disabled set in `<DSH_HOME>/skill-manager/state.json`;
 *  - serves one owner-only JSON route the browser half calls to list, enable,
 *    disable, delete, create and import skills.
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Owner-only route the browser half POSTs `{ action, ... }` to. */
export const API_PATH = '/_dsh/skill-manager/api'

/** Provider name of the disabled-skill shadows. */
export const PROVIDER_NAME = 'skill-manager-disabled'

/** The Web server and the skill registry this plugin cannot work without. */
export const inject = ['webServer', 'skills']

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const FILE_SOURCES = new Set(['project-dsh', 'project-agents', 'user-dsh', 'user-agents', 'custom'])
const MAX_SMALL_BODY_BYTES = 256 * 1024
const MAX_UPLOAD_BODY_BYTES = 24 * 1024 * 1024
const MAX_UPLOAD_FILES = 2000
const MAX_UPLOAD_FILE_BYTES = 2 * 1024 * 1024
const MAX_UPLOAD_TOTAL_BYTES = 8 * 1024 * 1024
const MAX_URL_BYTES = 1024 * 1024
const MAX_READ_BYTES = 256 * 1024
const MAX_NAME_LENGTH = 64
const MAX_DESCRIPTION_LENGTH = 8000
const MAX_BODY_LENGTH = 200 * 1024
const MAX_VIEWS = 64
const UPLOAD_ACTIONS = new Set(['inspect', 'import'])
const IGNORED_BASENAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
const BASE64 = /^[A-Za-z0-9+/=\s]*$/

/** A failure with an HTTP status and a stable code for the browser half. */
class ManagerFailure extends Error {
  constructor(code, status, message) {
    super(message)
    this.name = 'ManagerFailure'
    this.code = code
    this.status = status
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function isAbsent(error) {
  const code = error?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

async function exists(target) {
  try {
    await fs.stat(target)
    return true
  } catch (error) {
    if (isAbsent(error)) return false
    throw error
  }
}

function resolveHome(envName, fallbackName) {
  const configured = process.env[envName]
  const selected = configured !== undefined && configured.trim().length > 0
    ? configured
    : path.join(os.homedir(), fallbackName)
  if (selected === '~') return os.homedir()
  if (selected.startsWith('~/') || selected.startsWith('~\\')) return path.join(os.homedir(), selected.slice(2))
  return path.resolve(selected)
}

/** The DeepSeek Harness home, matching the filesystem skill provider. */
export function dshHome() {
  return resolveHome('DSH_HOME', '.dsh')
}

/** The directory imported and created skills are written to. */
export function userSkillDir() {
  return path.join(dshHome(), 'skills')
}

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

const KEY_LINE = /^([A-Za-z0-9_.-]+)[ \t]*:(?:[ \t]+(.*))?$/
const NESTED_KEY_LINE = /^[ \t]+[A-Za-z0-9_.-]+[ \t]*:/
const SEQUENCE_LINE = /^[ \t]*-[ \t]/
const PLAIN_CONTINUATION = /^[ \t]+\S/

function stripComment(value) {
  return value.replace(/\s+#.*$/, '').trim()
}

function foldBlock(block) {
  let out = ''
  for (let index = 0; index < block.length; index += 1) {
    const line = block[index]
    if (index === 0) out = line
    else if (line === '') out += '\n'
    else if (block[index - 1] === '') out += line
    else out += ` ${line}`
  }
  return out
}

function decodeScalar(parts) {
  const first = parts[0]
  if (parts.length === 1) {
    if (first.length >= 2 && first.startsWith('"') && first.endsWith('"')) {
      try {
        const parsed = JSON.parse(first)
        if (typeof parsed === 'string') return parsed
      } catch {
        // A YAML escape JSON does not know; fall through to the plain reading.
      }
      return first.slice(1, -1)
    }
    if (first.length >= 2 && first.startsWith("'") && first.endsWith("'")) {
      return first.slice(1, -1).replaceAll("''", "'")
    }
    return stripComment(first)
  }
  return parts.map(stripComment).join(' ')
}

/**
 * Read the top-level scalar fields of a YAML mapping. This is deliberately a
 * small reader for `name`, `description` and `whenToUse`: DSH's own provider
 * still parses the file with a full YAML parser when the skill is discovered.
 * @param lines - mapping lines between the frontmatter fences.
 * @returns the top-level fields whose value is a scalar or a block scalar.
 */
function parseYamlFields(lines) {
  const fields = {}
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const match = KEY_LINE.exec(line)
    if (match === null) continue
    const key = match[1]
    const inline = (match[2] ?? '').trim()
    if (/^[|>][+-]?\d*$/.test(inline)) {
      const folded = inline[0] === '>'
      const keep = inline.includes('+')
      const block = []
      let indent
      while (index + 1 < lines.length) {
        const next = lines[index + 1]
        if (next.trim() === '') {
          block.push('')
          index += 1
          continue
        }
        const lead = next.length - next.trimStart().length
        if (lead === 0) break
        if (indent === undefined) indent = lead
        block.push(lead > indent ? next.slice(indent) : next.trimStart())
        index += 1
      }
      if (!keep) while (block.length > 0 && block[block.length - 1] === '') block.pop()
      fields[key] = folded ? foldBlock(block) : block.join('\n')
      continue
    }
    const parts = inline === '' ? [] : [inline]
    while (index + 1 < lines.length) {
      const next = lines[index + 1]
      if (next.trim() === '' || !PLAIN_CONTINUATION.test(next)) break
      if (NESTED_KEY_LINE.test(next) || SEQUENCE_LINE.test(next)) break
      parts.push(next.trim())
      index += 1
    }
    fields[key] = decodeScalar(parts)
  }
  return fields
}

/**
 * Split a SKILL.md text into its frontmatter fields and body.
 * @param raw - the complete file text.
 * @returns the parsed fields and body, or `undefined` without a frontmatter block.
 */
export function parseFrontmatter(raw) {
  const text = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw
  const lines = text.split(/\r?\n/)
  if (lines[0] !== '---') return undefined
  let closing = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === '---') {
      closing = index
      break
    }
  }
  if (closing < 0) return undefined
  return { fields: parseYamlFields(lines.slice(1, closing)), body: lines.slice(closing + 1).join('\n') }
}

/**
 * Render a SKILL.md with a JSON-quoted description, which YAML reads as a double-quoted scalar.
 * @param input - the skill's name, description, optional routing hint and instructions.
 * @returns the complete file text.
 */
export function renderSkillFile({ name, description, whenToUse, body }) {
  const lines = ['---', `name: ${name}`, `description: ${JSON.stringify(description)}`]
  if (whenToUse !== undefined) lines.push(`whenToUse: ${JSON.stringify(whenToUse)}`)
  lines.push('---', '')
  const text = body.replace(/\r\n/g, '\n').trim()
  return `${lines.join('\n')}\n${text.length > 0 ? `${text}\n` : ''}`
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Split one uploaded relative path into safe segments.
 * @param raw - the client-supplied path.
 * @returns the segments, or `undefined` for an absolute, traversing or malformed path.
 */
export function normalizeUploadPath(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) return undefined
  if (raw.includes('\0')) return undefined
  const parts = raw.split(/[\\/]+/)
  if (parts.some(part => part === '' || part === '.' || part === '..')) return undefined
  if (/^[A-Za-z]:/.test(parts[0])) return undefined
  if (parts.length > 16) return undefined
  return parts
}

function isInside(base, target) {
  const resolvedBase = path.resolve(base)
  const resolvedTarget = path.resolve(target)
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(resolvedBase + path.sep)
}

/** One spelling of a directory for comparing two paths. */
function pathKey(target) {
  const resolved = path.resolve(target)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * The directory or file one discovered skill file owns.
 * @param file - absolute path of a discovered `SKILL.md` or flat `.md` skill.
 * @returns the path to remove, or `undefined` when the file does not sit in a `skills` root.
 */
export function deleteTargetOf(file) {
  if (typeof file !== 'string' || file.length === 0) return undefined
  const resolved = path.resolve(file)
  const base = path.basename(resolved)
  const parent = path.dirname(resolved)
  if (base === 'SKILL.md') {
    return path.basename(path.dirname(parent)) === 'skills' ? parent : undefined
  }
  if (base.endsWith('.md') && path.basename(parent) === 'skills') return resolved
  return undefined
}

/** The stable row key of one skill definition: its name and the file that holds it. */
function definitionId(name, file, provider, source) {
  return file !== undefined
    ? `${name}\u0000${path.resolve(file)}`
    : `${name}\u0000${provider}\u0000${source}`
}

// ---------------------------------------------------------------------------
// Uploads
// ---------------------------------------------------------------------------

function decodeUploads(rawFiles) {
  if (!Array.isArray(rawFiles)) throw new ManagerFailure('invalid-request', 400, 'files must be an array')
  if (rawFiles.length > MAX_UPLOAD_FILES) {
    throw new ManagerFailure('too-many-files', 413, `at most ${MAX_UPLOAD_FILES} files can be imported at once`)
  }
  let total = 0
  const files = []
  for (const raw of rawFiles) {
    const parts = raw === null || typeof raw !== 'object' ? undefined : normalizeUploadPath(raw.path)
    if (parts === undefined) throw new ManagerFailure('invalid-path', 400, 'every file needs a safe relative path')
    if (typeof raw.base64 !== 'string' || !BASE64.test(raw.base64)) {
      throw new ManagerFailure('invalid-request', 400, 'every file needs base64 content')
    }
    const buffer = Buffer.from(raw.base64, 'base64')
    if (buffer.byteLength > MAX_UPLOAD_FILE_BYTES) {
      throw new ManagerFailure('file-too-large', 413, `"${parts.join('/')}" exceeds ${MAX_UPLOAD_FILE_BYTES} bytes`)
    }
    total += buffer.byteLength
    if (total > MAX_UPLOAD_TOTAL_BYTES) {
      throw new ManagerFailure('import-too-large', 413, `an import may total ${MAX_UPLOAD_TOTAL_BYTES} bytes`)
    }
    files.push({ parts, buffer })
  }
  return files
}

function isIgnored(parts) {
  return parts.some(part => part === '__MACOSX') || IGNORED_BASENAMES.has(parts.at(-1))
}

function describeSkillFile(buffer) {
  if (buffer.includes(0)) return { error: 'not-text' }
  const parsed = parseFrontmatter(buffer.toString('utf8'))
  if (parsed === undefined) return { error: 'missing-frontmatter' }
  const name = parsed.fields.name
  const description = parsed.fields.description
  if (typeof name !== 'string' || name.length === 0) return { error: 'missing-name' }
  if (!SKILL_NAME.test(name)) return { error: 'invalid-name' }
  if (typeof description !== 'string' || description.trim().length === 0) return { error: 'missing-description' }
  return { name, description: description.trim() }
}

/**
 * Group uploaded files into the skills they form: every directory holding a
 * `SKILL.md` (with the files below it) and every other Markdown file.
 * @param files - decoded uploads with safe relative path segments.
 * @returns the detected skills and the number of ignored files.
 */
export function detectSkills(files) {
  const usable = files.filter(file => !isIgnored(file.parts))
  const directories = new Set()
  for (const file of usable) {
    if (file.parts.at(-1).toLowerCase() === 'skill.md') directories.add(file.parts.slice(0, -1).join('/'))
  }
  const groups = new Map()
  for (const file of usable) {
    let owner
    for (let depth = file.parts.length - 1; depth >= 0; depth -= 1) {
      const key = file.parts.slice(0, depth).join('/')
      if (directories.has(key)) {
        owner = key
        break
      }
    }
    if (owner !== undefined) {
      const key = `dir:${owner}`
      const group = groups.get(key) ?? { key, kind: 'directory', dir: owner === '' ? [] : owner.split('/'), files: [] }
      group.files.push(file)
      groups.set(key, group)
      continue
    }
    if (file.parts.at(-1).toLowerCase().endsWith('.md')) {
      const key = `file:${file.parts.join('/')}`
      groups.set(key, { key, kind: 'flat', dir: [], files: [file] })
    }
  }
  const skills = []
  for (const group of groups.values()) {
    const main = group.kind === 'directory'
      ? group.files.find(file => file.parts.at(-1).toLowerCase() === 'skill.md')
      : group.files[0]
    const described = describeSkillFile(main.buffer)
    skills.push({
      ...group,
      main,
      bytes: group.files.reduce((sum, file) => sum + file.buffer.byteLength, 0),
      ...described,
    })
  }
  return { skills, ignoredCount: files.length - usable.length }
}

async function writeSkill(skill, name, overwrite) {
  const root = userSkillDir()
  if (skill.kind === 'flat') {
    const target = path.join(root, `${name}.md`)
    if (!overwrite && await exists(target)) throw new ManagerFailure('exists', 409, `"${name}" already exists`)
    await fs.mkdir(root, { recursive: true })
    if (overwrite) await fs.rm(target, { force: true })
    await fs.writeFile(target, skill.main.buffer)
    return target
  }
  const directory = path.join(root, name)
  if (!isInside(root, directory)) throw new ManagerFailure('invalid-path', 400, 'the skill name leaves the user skill directory')
  if (await exists(directory)) {
    if (!overwrite) throw new ManagerFailure('exists', 409, `"${name}" already exists`)
    await fs.rm(directory, { recursive: true, force: true })
  }
  for (const file of skill.files) {
    const relative = file.parts.slice(skill.dir.length).map(part => part.toLowerCase() === 'skill.md' && file === skill.main ? 'SKILL.md' : part)
    const target = path.join(directory, ...relative)
    if (!isInside(directory, target)) throw new ManagerFailure('invalid-path', 400, 'a file leaves the skill directory')
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, file.buffer)
  }
  return path.join(directory, 'SKILL.md')
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** The disabled set, persisted as one JSON file under the DSH home. */
class DisabledState {
  constructor(file) {
    this.file = file
    this.records = new Map()
    this.loaded = false
    this.loading = undefined
  }

  async load(logger) {
    if (this.loaded) return
    this.loading ??= this.read(logger)
    try {
      await this.loading
    } finally {
      this.loading = undefined
    }
  }

  async read(logger) {
    let text
    try {
      text = await fs.readFile(this.file, 'utf8')
    } catch (error) {
      if (!isAbsent(error)) throw error
      this.loaded = true
      return
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      const backup = `${this.file}.corrupt-${Date.now()}`
      logger?.warn?.('skill-manager: %s is not valid JSON (%s); kept a copy at %s', this.file, errorMessage(error), backup)
      await fs.rename(this.file, backup).catch(() => {})
      this.loaded = true
      return
    }
    const disabled = parsed?.disabled
    if (disabled !== null && typeof disabled === 'object' && !Array.isArray(disabled)) {
      for (const [name, record] of Object.entries(disabled)) {
        if (!SKILL_NAME.test(name) || record === null || typeof record !== 'object') continue
        if (typeof record.description !== 'string' || record.description.length === 0) continue
        this.records.set(name, {
          description: record.description,
          ...typeof record.path === 'string' ? { path: record.path } : {},
          ...typeof record.source === 'string' ? { source: record.source } : {},
          ...typeof record.provider === 'string' ? { provider: record.provider } : {},
          ...typeof record.whenToUse === 'string' ? { whenToUse: record.whenToUse } : {},
          invocation: {
            modelInvocable: record.invocation?.modelInvocable !== false,
            userInvocable: record.invocation?.userInvocable !== false,
          },
          disabledAt: typeof record.disabledAt === 'number' ? record.disabledAt : 0,
        })
      }
    }
    this.loaded = true
  }

  async save() {
    const disabled = {}
    for (const [name, record] of this.records) disabled[name] = record
    const text = `${JSON.stringify({ version: 1, disabled }, null, 2)}\n`
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    const temporary = `${this.file}.${process.pid}.${Date.now()}.tmp`
    await fs.writeFile(temporary, text, 'utf8')
    try {
      await fs.rename(temporary, this.file)
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }
}

async function disabledCandidates(state) {
  await state.load()
  const candidates = []
  for (const [name, record] of state.records) {
    if (record.path !== undefined && !(await exists(record.path))) continue
    candidates.push({
      name,
      description: record.description,
      ...record.whenToUse !== undefined ? { whenToUse: record.whenToUse } : {},
      invocation: { modelInvocable: false, userInvocable: false },
      source: PROVIDER_NAME,
      provider: PROVIDER_NAME,
      rank: 0,
      locator: null,
      ...record.path !== undefined ? { path: record.path } : {},
    })
  }
  return candidates
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

function finishRow(row) {
  const file = row.path
  const deletable = typeof file === 'string' && FILE_SOURCES.has(row.source) && deleteTargetOf(file) !== undefined
  row.deletable = deletable
  if (!deletable && !row.missing) {
    row.readOnly = row.source === 'bundled' ? 'bundled' : row.provider === 'runtime' ? 'runtime' : 'virtual'
  }
  return row
}

function addScope(scopes, scope) {
  if (!scopes.some(item => item.kind === scope.kind && item.label === scope.label)) scopes.push(scope)
}

function addWorkspace(workspaces, workspace) {
  const target = pathKey(workspace.path)
  if (!workspaces.some(item => pathKey(item.path) === target)) {
    workspaces.push({ id: workspace.id, title: workspace.title, path: workspace.path })
  }
}

/**
 * Read every view DSH can see: the global layer, each live agent's scope, and
 * each agent preset's scope with and without every workspace directory.
 * @param ctx - Host Cordis context.
 * @param state - the disabled set.
 * @returns one row per visible skill definition, plus coverage and completeness.
 */
async function listRows(ctx, state) {
  const skills = ctx.skills
  const rows = new Map()
  let incomplete = false

  const absorb = (summary, scope, workspace) => {
    const shadow = summary.provider === PROVIDER_NAME
    const record = state.records.get(summary.name)
    const source = shadow ? record?.source ?? summary.source : summary.source
    const file = shadow ? record?.path ?? summary.path : summary.path
    const id = definitionId(summary.name, file, summary.provider, source)
    let row = rows.get(id)
    if (row === undefined) {
      row = {
        id,
        name: summary.name,
        description: summary.description,
        ...summary.whenToUse !== undefined ? { whenToUse: summary.whenToUse } : {},
        enabled: record === undefined,
        missing: false,
        source,
        provider: shadow ? record?.provider ?? summary.provider : summary.provider,
        ...file !== undefined ? { path: file } : {},
        modelInvocable: shadow ? record?.invocation?.modelInvocable !== false : summary.invocation.modelInvocable,
        userInvocable: shadow ? record?.invocation?.userInvocable !== false : summary.invocation.userInvocable,
        scopes: [],
        workspaces: [],
      }
      rows.set(id, row)
    }
    addScope(row.scopes, scope)
    if (workspace !== undefined) addWorkspace(row.workspaces, workspace)
  }

  const read = async (options, scope, workspace) => {
    try {
      const snapshot = await skills.snapshot(options)
      if (!snapshot.complete) incomplete = true
      for (const summary of snapshot.skills) absorb(summary, scope, workspace)
    } catch (error) {
      incomplete = true
      ctx.logger?.warn?.('skill-manager: reading one skill view failed: %s', errorMessage(error))
    }
  }

  const registry = ctx.get('workspaceRegistry')
  const allWorkspaces = registry === undefined ? [] : registry.list()
  const workspaces = allWorkspaces.slice(0, MAX_VIEWS)
  if (allWorkspaces.length > workspaces.length) incomplete = true
  const workspaceByPath = new Map(allWorkspaces.map(workspace => [pathKey(workspace.path), workspace]))
  const directoryOf = (cwd) => {
    const known = workspaceByPath.get(pathKey(cwd))
    return known === undefined
      ? { id: cwd, title: path.basename(cwd), path: cwd }
      : { id: known.id, title: known.title, path: known.path }
  }

  await read({}, { kind: 'global', label: 'global' })
  for (const workspace of workspaces) await read({ cwd: workspace.path }, { kind: 'global', label: 'global' }, workspace)

  const directories = ctx.get('workingDirectory')
  const allAgents = ctx.get('agents')?.list?.() ?? []
  const agents = allAgents.slice(0, MAX_VIEWS)
  if (allAgents.length > agents.length) incomplete = true
  for (const agent of agents) {
    let options = { scope: agent }
    let directory
    try {
      const host = directories?.host?.(agent.session)
      if (host !== undefined) {
        options = { cwd: host.cwd, host: host.id, scope: agent }
        directory = directoryOf(host.cwd)
      } else {
        const cwd = directories?.get?.(agent.session)
        if (cwd !== undefined) {
          options = { cwd, scope: agent }
          directory = directoryOf(cwd)
        }
      }
    } catch (error) {
      ctx.logger?.warn?.('skill-manager: reading the directory of session %s failed: %s', agent.id, errorMessage(error))
    }
    await read(options, { kind: 'session', label: String(agent.id) }, directory)
  }

  const presets = ctx.get('agentPresets')
  let roster = []
  if (presets !== undefined) {
    try {
      roster = await presets.list()
    } catch (error) {
      incomplete = true
      ctx.logger?.warn?.('skill-manager: listing agent presets failed: %s', errorMessage(error))
    }
  }
  const usable = roster.filter(preset => preset.broken === undefined).slice(0, MAX_VIEWS)
  if (roster.filter(preset => preset.broken === undefined).length > usable.length) incomplete = true
  await Promise.all(usable.map(async (preset) => {
    let lease
    try {
      lease = await presets.acquireScope(preset.id)
    } catch (error) {
      incomplete = true
      ctx.logger?.warn?.('skill-manager: acquiring the scope of preset %s failed: %s', preset.id, errorMessage(error))
      return
    }
    try {
      const scope = { kind: 'preset', label: preset.name ?? preset.id }
      await read({ scope: lease.key }, scope)
      for (const workspace of workspaces) await read({ cwd: workspace.path, scope: lease.key }, scope, workspace)
    } finally {
      await lease[Symbol.asyncDispose]?.()
    }
  }))

  for (const [name, record] of state.records) {
    if ([...rows.values()].some(row => row.name === name)) continue
    const source = record.source ?? 'unknown'
    const provider = record.provider ?? PROVIDER_NAME
    const id = definitionId(name, record.path, provider, source)
    rows.set(id, {
      id,
      name,
      description: record.description,
      ...record.whenToUse !== undefined ? { whenToUse: record.whenToUse } : {},
      enabled: false,
      missing: true,
      source,
      provider,
      ...record.path !== undefined ? { path: record.path } : {},
      modelInvocable: record.invocation.modelInvocable,
      userInvocable: record.invocation.userInvocable,
      scopes: [],
      workspaces: [],
    })
  }

  const sorted = [...rows.values()].map(finishRow).sort((left, right) => {
    if (left.name !== right.name) return left.name < right.name ? -1 : 1
    return (left.path ?? '') < (right.path ?? '') ? -1 : (left.path ?? '') > (right.path ?? '') ? 1 : 0
  })
  return {
    rows: sorted,
    incomplete,
    coverage: { presets: usable.map(preset => preset.name ?? preset.id), workspaces: workspaces.length, sessions: agents.length },
  }
}

function nameList(value) {
  if (!Array.isArray(value)) throw new ManagerFailure('invalid-request', 400, 'names must be an array')
  if (value.length > 500) throw new ManagerFailure('invalid-request', 400, 'too many names')
  return value
}

function idList(value) {
  if (!Array.isArray(value)) throw new ManagerFailure('invalid-request', 400, 'ids must be an array')
  if (value.length > 500) throw new ManagerFailure('invalid-request', 400, 'too many ids')
  return value
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

async function setEnabled(ctx, state, invalidate, input) {
  const enabled = input.enabled === true
  const { rows } = await listRows(ctx, state)
  const byName = new Map()
  for (const row of rows) if (!byName.has(row.name)) byName.set(row.name, row)
  const changed = []
  const failed = []
  for (const name of nameList(input.names)) {
    if (typeof name !== 'string' || !SKILL_NAME.test(name)) {
      failed.push({ name: String(name), code: 'invalid-name' })
      continue
    }
    const row = byName.get(name)
    if (row === undefined) {
      failed.push({ name, code: 'not-found' })
      continue
    }
    if (enabled) {
      if (state.records.delete(name)) changed.push(name)
      continue
    }
    if (row.missing) {
      failed.push({ name, code: 'missing' })
      continue
    }
    if (state.records.has(name)) continue
    state.records.set(name, {
      description: row.description,
      ...row.path !== undefined ? { path: row.path } : {},
      source: row.source,
      provider: row.provider,
      ...row.whenToUse !== undefined ? { whenToUse: row.whenToUse } : {},
      invocation: { modelInvocable: row.modelInvocable, userInvocable: row.userInvocable },
      disabledAt: Date.now(),
    })
    changed.push(name)
  }
  if (changed.length > 0) {
    await state.save()
    invalidate()
  }
  return { changed, failed }
}

async function deleteSkills(ctx, state, invalidate, input) {
  const { rows } = await listRows(ctx, state)
  const byId = new Map(rows.map(row => [row.id, row]))
  const deleted = []
  const failed = []
  const done = new Set()
  let dirty = false
  for (const id of idList(input.ids)) {
    if (typeof id !== 'string' || id.length === 0) {
      failed.push({ name: String(id), code: 'invalid-name' })
      continue
    }
    // A name is accepted for every definition that carries it.
    const targets = byId.has(id) ? [byId.get(id)] : rows.filter(row => row.name === id)
    if (targets.length === 0) {
      failed.push({ name: id, code: 'not-found' })
      continue
    }
    for (const row of targets) {
      if (done.has(row.id)) continue
      done.add(row.id)
      if (row.missing) {
        state.records.delete(row.name)
        dirty = true
        deleted.push(row.name)
        continue
      }
      const target = row.path === undefined ? undefined : deleteTargetOf(row.path)
      if (target === undefined) {
        failed.push({ name: row.name, code: row.readOnly ?? 'not-deletable' })
        continue
      }
      try {
        await fs.rm(target, { recursive: true, force: true })
      } catch (error) {
        failed.push({ name: row.name, code: 'delete-failed', message: errorMessage(error) })
        continue
      }
      if (state.records.delete(row.name)) dirty = true
      deleted.push(row.name)
    }
  }
  if (dirty) await state.save()
  if (deleted.length > 0) invalidate()
  return { deleted, failed }
}

function requireName(value) {
  if (typeof value !== 'string' || !SKILL_NAME.test(value)) {
    throw new ManagerFailure('invalid-name', 400, 'the name must be lowercase words joined by single hyphens')
  }
  if (value.length > MAX_NAME_LENGTH) throw new ManagerFailure('invalid-name', 400, 'the name is too long')
  return value
}

function requireDescription(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ManagerFailure('invalid-description', 400, 'a description is required')
  }
  if (value.length > MAX_DESCRIPTION_LENGTH) throw new ManagerFailure('invalid-description', 400, 'the description is too long')
  return value.trim()
}

async function createSkill(invalidate, input) {
  const name = requireName(input.name)
  const description = requireDescription(input.description)
  const whenToUse = typeof input.whenToUse === 'string' && input.whenToUse.trim().length > 0
    ? input.whenToUse.trim().slice(0, MAX_DESCRIPTION_LENGTH)
    : undefined
  const body = typeof input.body === 'string' ? input.body.slice(0, MAX_BODY_LENGTH) : ''
  const directory = path.join(userSkillDir(), name)
  const file = path.join(directory, 'SKILL.md')
  await fs.mkdir(directory, { recursive: true })
  try {
    await fs.writeFile(file, renderSkillFile({ name, description, whenToUse, body }), { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    if (error?.code === 'EEXIST') throw new ManagerFailure('exists', 409, `"${name}" already exists`)
    throw error
  }
  invalidate()
  return { name, path: file }
}

function inspectUploads(input) {
  const { skills, ignoredCount } = detectSkills(decodeUploads(input.files))
  return {
    skills: skills.map(skill => ({
      key: skill.key,
      kind: skill.kind,
      name: skill.name,
      description: skill.description,
      error: skill.error,
      fileCount: skill.files.length,
      bytes: skill.bytes,
    })),
    ignoredCount,
  }
}

async function importUploads(invalidate, input) {
  const { skills } = detectSkills(decodeUploads(input.files))
  const wanted = new Set()
  for (const selection of Array.isArray(input.skills) ? input.skills : []) {
    if (selection !== null && typeof selection === 'object' && typeof selection.key === 'string') wanted.add(selection.key)
  }
  if (wanted.size === 0) throw new ManagerFailure('nothing-selected', 400, 'select at least one skill to import')
  const overwrite = input.overwrite === true
  const imported = []
  const failed = []
  for (const skill of skills) {
    if (!wanted.has(skill.key)) continue
    if (skill.error !== undefined) {
      failed.push({ key: skill.key, code: skill.error })
      continue
    }
    try {
      const written = await writeSkill(skill, skill.name, overwrite)
      imported.push({ key: skill.key, name: skill.name, path: written })
    } catch (error) {
      failed.push({ key: skill.key, name: skill.name, code: error?.code ?? 'write-failed', message: errorMessage(error) })
    }
  }
  if (imported.length > 0) invalidate()
  return { imported, failed }
}

function rewriteGitHubUrl(url) {
  if (url.hostname !== 'github.com') return url
  const blob = /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(url.pathname)
  if (blob !== null) return new URL(`https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}`)
  const tree = /^\/([^/]+)\/([^/]+)\/tree\/([^/]+)\/(.+)$/.exec(url.pathname)
  if (tree !== null) return new URL(`https://raw.githubusercontent.com/${tree[1]}/${tree[2]}/${tree[3]}/${tree[4]}/SKILL.md`)
  return url
}

function nameFromUrl(url) {
  const segments = url.pathname.split('/').filter(segment => segment !== '')
  const last = segments.at(-1)
  const candidate = last !== undefined && last.toLowerCase() === 'skill.md' ? segments.at(-2) : last?.replace(/\.md$/i, '')
  return typeof candidate === 'string' ? candidate.toLowerCase() : undefined
}

async function readLimitedText(response, limit) {
  const reader = response.body?.getReader()
  if (reader === undefined) return (await response.text()).slice(0, limit)
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => {})
      throw new ManagerFailure('too-large', 413, `the download exceeds ${limit} bytes`)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function importFromUrl(invalidate, input) {
  const raw = typeof input.url === 'string' ? input.url.trim() : ''
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new ManagerFailure('invalid-url', 400, 'enter an http(s) URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ManagerFailure('invalid-url', 400, 'enter an http(s) URL')
  }
  url = rewriteGitHubUrl(url)
  let response
  try {
    response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20_000) })
  } catch (error) {
    throw new ManagerFailure('fetch-failed', 502, `the download failed: ${errorMessage(error)}`)
  }
  if (!response.ok) throw new ManagerFailure('fetch-failed', 502, `the download failed with HTTP ${response.status}`)
  const text = await readLimitedText(response, MAX_URL_BYTES)
  const parsed = parseFrontmatter(text)
  if (parsed === undefined) throw new ManagerFailure('missing-frontmatter', 422, 'the download has no YAML frontmatter')
  const description = typeof parsed.fields.description === 'string' ? parsed.fields.description.trim() : ''
  if (description.length === 0) throw new ManagerFailure('missing-description', 422, 'the frontmatter has no description')
  const declared = typeof parsed.fields.name === 'string' ? parsed.fields.name : undefined
  const name = declared !== undefined && SKILL_NAME.test(declared) ? declared : nameFromUrl(url)
  if (name === undefined || !SKILL_NAME.test(name)) {
    throw new ManagerFailure('invalid-name', 422, 'the frontmatter has no valid name and none can be derived from the URL')
  }
  const content = declared === name ? text : text.replace(/^---\r?\n/, `---\nname: ${name}\n`)
  const directory = path.join(userSkillDir(), name)
  const file = path.join(directory, 'SKILL.md')
  if (await exists(directory)) {
    if (input.overwrite !== true) throw new ManagerFailure('exists', 409, `"${name}" already exists`)
    await fs.rm(directory, { recursive: true, force: true })
  }
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(file, content, 'utf8')
  invalidate()
  return { name, path: file, description }
}

async function readSkill(ctx, state, input) {
  const { rows } = await listRows(ctx, state)
  const row = typeof input.id === 'string' && rows.some(item => item.id === input.id)
    ? rows.find(item => item.id === input.id)
    : rows.find(item => item.name === input.name)
  if (row === undefined) throw new ManagerFailure('not-found', 404, 'the skill is not a known skill')
  if (row.path === undefined) return { name: row.name, path: null, content: null, truncated: false }
  try {
    const text = await fs.readFile(row.path, 'utf8')
    return { name: row.name, path: row.path, content: text.slice(0, MAX_READ_BYTES), truncated: text.length > MAX_READ_BYTES }
  } catch (error) {
    if (isAbsent(error)) return { name: row.name, path: row.path, content: null, truncated: false }
    throw error
  }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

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

async function readBody(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > limit) throw new ManagerFailure('invalid-request', 413, 'request body is too large')
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function handle(ctx, runtime, req, res, peer) {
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
      sendJson(res, 415, { ok: false, code: 'unsupported-media-type', message: 'content-type must be application/json' })
      return
    }
    let body
    try {
      body = JSON.parse(await readBody(req, MAX_UPLOAD_BODY_BYTES))
    } catch (error) {
      if (error instanceof ManagerFailure) throw error
      throw new ManagerFailure('invalid-request', 400, 'request body must be a JSON object')
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new ManagerFailure('invalid-request', 400, 'request body must be a JSON object')
    }
    const action = body.action
    const operation = typeof action === 'string' && Object.hasOwn(runtime.actions, action) ? runtime.actions[action] : undefined
    if (operation === undefined) throw new ManagerFailure('unknown-action', 400, 'unknown action')
    if (!UPLOAD_ACTIONS.has(action) && Buffer.byteLength(JSON.stringify(body)) > MAX_SMALL_BODY_BYTES) {
      throw new ManagerFailure('invalid-request', 413, 'request body is too large')
    }
    await runtime.state.load(ctx.logger)
    const value = await runtime.serialize(() => operation(body))
    sendJson(res, 200, { ok: true, ...value })
  } catch (error) {
    if (error instanceof ManagerFailure) {
      sendJson(res, error.status, { ok: false, code: error.code, message: error.message })
      return
    }
    ctx.logger?.warn?.('skill-manager: unexpected failure: %s', error)
    sendJson(res, 500, { ok: false, code: 'internal', message: 'The skill manager operation failed' })
  }
}

/**
 * Mount the disabled-skill providers and the owner-only API route. Everything
 * belongs to this plugin's fiber, so disabling the plugin removes it.
 * @param ctx - Host Cordis context.
 */
export function apply(ctx) {
  const state = new DisabledState(path.join(dshHome(), 'skill-manager', 'state.json'))
  const invalidators = new Set()
  const createProvider = (control) => {
    const notify = () => { control.invalidate() }
    invalidators.add(notify)
    control.signal.addEventListener('abort', () => { invalidators.delete(notify) }, { once: true })
    return {
      name: PROVIDER_NAME,
      list: async () => await disabledCandidates(state),
      get: async () => undefined,
    }
  }
  const invalidate = () => {
    for (const notify of [...invalidators]) {
      try {
        notify()
      } catch (error) {
        ctx.logger?.warn?.('skill-manager: invalidating a skill catalog failed: %s', errorMessage(error))
      }
    }
  }

  // The global layer, and the nearest layer of every live agent: a preset's
  // own layer outranks the global one, so each agent needs its own shadow.
  ctx.skills.registerProvider(createProvider)
  const agentDisposers = new Map()
  const attach = (agent) => {
    const id = agent?.id
    if (id === undefined || agentDisposers.has(id)) return
    // `get`, not `ctx.skills`: the agent's fiber does not declare this plugin's inject list.
    const context = agent?.ctx
    const skills = typeof context?.get === 'function' ? context.get('skills') : undefined
    if (skills === undefined || typeof skills.registerProvider !== 'function') return
    try {
      agentDisposers.set(id, skills.registerProvider(createProvider))
    } catch (error) {
      ctx.logger?.warn?.('skill-manager: attaching to session %s failed: %s', id, errorMessage(error))
    }
  }
  const detach = (id) => {
    const dispose = agentDisposers.get(id)
    if (dispose === undefined) return
    agentDisposers.delete(id)
    try {
      dispose()
    } catch (error) {
      ctx.logger?.warn?.('skill-manager: detaching from session %s failed: %s', id, errorMessage(error))
    }
  }
  ctx.effect(() => ctx.on('agent/created', (payload) => {
    try {
      attach(payload?.agent)
    } catch (error) {
      ctx.logger?.warn?.('skill-manager: attaching to a new session failed: %s', errorMessage(error))
    }
  }), 'skill-manager: agent/created')
  ctx.effect(() => ctx.on('agent/disposed', (payload) => { detach(payload?.agent?.id) }), 'skill-manager: agent/disposed')
  ctx.effect(() => () => {
    for (const id of [...agentDisposers.keys()]) detach(id)
  }, 'skill-manager: agent shadows')
  for (const agent of ctx.get('agents')?.list?.() ?? []) attach(agent)

  let queue = Promise.resolve()
  const serialize = (operation) => {
    const result = queue.then(operation, operation)
    queue = result.then(() => {}, () => {})
    return result
  }

  const actions = {
    list: async () => {
      const { rows, incomplete, coverage } = await listRows(ctx, state)
      return { skills: rows, incomplete, coverage, userDir: userSkillDir() }
    },
    setEnabled: async input => await setEnabled(ctx, state, invalidate, input),
    delete: async input => await deleteSkills(ctx, state, invalidate, input),
    create: async input => await createSkill(invalidate, input),
    inspect: async input => inspectUploads(input),
    import: async input => await importUploads(invalidate, input),
    importUrl: async input => await importFromUrl(invalidate, input),
    read: async input => await readSkill(ctx, state, input),
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: API_PATH,
    auth: 'required',
    handler: (req, res, peer) => handle(ctx, { state, actions, serialize }, req, res, peer),
  }), 'skill-manager: POST route')
}
