import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { deleteTargetOf, detectSkills, normalizeUploadPath, parseFrontmatter, renderSkillFile } from '../index.js'

const file = (relativePath, text) => ({ parts: normalizeUploadPath(relativePath), buffer: Buffer.from(text, 'utf8') })

test('parseFrontmatter reads plain, quoted and multi-line scalars', () => {
  const parsed = parseFrontmatter([
    '---',
    'name: my-skill',
    'description: "Quoted: with # hash and \\"quotes\\""',
    'whenToUse: >',
    '  first line',
    '  second line',
    '---',
    '',
    'Body text',
  ].join('\n'))
  assert.equal(parsed.fields.name, 'my-skill')
  assert.equal(parsed.fields.description, 'Quoted: with # hash and "quotes"')
  assert.equal(parsed.fields.whenToUse, 'first line second line')
  assert.equal(parsed.body.trim(), 'Body text')
})

test('parseFrontmatter reads literal blocks, comments and folded plain scalars', () => {
  const parsed = parseFrontmatter([
    '---',
    '# a comment',
    'name: other-skill # trailing comment',
    'description: |',
    '  line one',
    '  line two',
    'metadata:',
    '  author: someone',
    'user-invocable: false',
    '---',
    'body',
  ].join('\r\n'))
  assert.equal(parsed.fields.name, 'other-skill')
  assert.equal(parsed.fields.description, 'line one\nline two')
  assert.equal(parsed.fields['user-invocable'], 'false')
})

test('parseFrontmatter joins a plain scalar continued on indented lines', () => {
  const parsed = parseFrontmatter('---\nname: x\ndescription: one\n  two\n  three\n---\n')
  assert.equal(parsed.fields.description, 'one two three')
})

test('parseFrontmatter returns undefined without a closed frontmatter block', () => {
  assert.equal(parseFrontmatter('no frontmatter'), undefined)
  assert.equal(parseFrontmatter('---\nname: x\n'), undefined)
})

test('renderSkillFile round-trips through parseFrontmatter', () => {
  const description = 'Handles: "quotes", # hashes, \\ backslashes\nand newlines'
  const text = renderSkillFile({ name: 'round-trip', description, whenToUse: 'when needed', body: 'Step one\n\nStep two\n' })
  const parsed = parseFrontmatter(text)
  assert.equal(parsed.fields.name, 'round-trip')
  assert.equal(parsed.fields.description, description)
  assert.equal(parsed.fields.whenToUse, 'when needed')
  assert.equal(parsed.body.trim(), 'Step one\n\nStep two')
})

test('normalizeUploadPath rejects absolute and traversing paths', () => {
  assert.deepEqual(normalizeUploadPath('folder/a/SKILL.md'), ['folder', 'a', 'SKILL.md'])
  assert.deepEqual(normalizeUploadPath('folder\\a\\SKILL.md'), ['folder', 'a', 'SKILL.md'])
  assert.deepEqual(normalizeUploadPath('a//b'), ['a', 'b'])
  for (const bad of ['', '/abs/SKILL.md', '../x', 'a/../b', 'a/', 'C:\\x', 'a/./b', 'a\0b', 42, undefined]) {
    assert.equal(normalizeUploadPath(bad), undefined, String(bad))
  }
})

test('deleteTargetOf only accepts skill files inside a skills root', () => {
  const root = path.resolve(path.join(path.sep, 'home', 'me', '.dsh', 'skills'))
  assert.equal(deleteTargetOf(path.join(root, 'foo', 'SKILL.md')), path.join(root, 'foo'))
  assert.equal(deleteTargetOf(path.join(root, 'flat.md')), path.join(root, 'flat.md'))
  assert.equal(deleteTargetOf(path.join(root, 'foo', 'reference', 'SKILL.md')), undefined)
  assert.equal(deleteTargetOf(path.join(path.sep, 'home', 'me', 'other', 'foo', 'SKILL.md')), undefined)
  assert.equal(deleteTargetOf(path.join(root, 'foo', 'notes.md')), undefined)
  assert.equal(deleteTargetOf(undefined), undefined)
})

test('detectSkills groups directories, resources, flat files and rejects bad skills', () => {
  const { skills, ignoredCount } = detectSkills([
    file('pack/alpha/SKILL.md', '---\nname: alpha\ndescription: First skill\n---\nAlpha body'),
    file('pack/alpha/references/table.md', '# table'),
    file('pack/beta/skill.md', '---\nname: beta\ndescription: Second skill\n---\nBeta body'),
    file('pack/loose.md', '---\nname: loose\ndescription: Flat skill\n---\nLoose body'),
    file('pack/broken/SKILL.md', '---\nname: Bad Name\ndescription: x\n---\n'),
    file('pack/nameless/SKILL.md', '---\ndescription: x\n---\n'),
    file('pack/README.md', 'not a skill'),
    file('pack/alpha/.DS_Store', 'junk'),
    file('__MACOSX/pack/._SKILL.md', 'junk'),
  ])
  const byKey = new Map(skills.map(skill => [skill.key, skill]))
  assert.equal(ignoredCount, 2)
  assert.equal(skills.length, 6)
  assert.deepEqual(
    { name: byKey.get('dir:pack/alpha').name, files: byKey.get('dir:pack/alpha').files.length, error: byKey.get('dir:pack/alpha').error },
    { name: 'alpha', files: 2, error: undefined },
  )
  assert.equal(byKey.get('dir:pack/beta').name, 'beta')
  assert.equal(byKey.get('file:pack/loose.md').kind, 'flat')
  assert.equal(byKey.get('dir:pack/broken').error, 'invalid-name')
  assert.equal(byKey.get('dir:pack/nameless').error, 'missing-name')
  assert.equal(byKey.has('file:pack/README.md'), true)
  assert.equal(byKey.get('file:pack/README.md').error, 'missing-frontmatter')
})

test('detectSkills treats a lone SKILL.md as a directory skill', () => {
  const { skills } = detectSkills([file('SKILL.md', '---\nname: solo\ndescription: One file\n---\n')])
  assert.equal(skills.length, 1)
  assert.equal(skills[0].key, 'dir:')
  assert.deepEqual(skills[0].dir, [])
  assert.equal(skills[0].name, 'solo')
})
