import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const SKILLS = new URL('../.agents/skills/', import.meta.url).pathname
const SHARED = ['cli.ts', 'core.ts', 'settings.ts']
const skills = readdirSync(SKILLS).filter(name => existsSync(join(SKILLS, name, 'SKILL.md')))

// Each skill must work when copied alone, so it carries its own copy of the shared files.
test('shared files are the same in every skill with scripts', () => {
  const coded = skills.filter(name => existsSync(join(SKILLS, name, 'scripts')))
  assert.ok(coded.length >= 2, coded.join(', '))
  for (const file of SHARED) {
    const first = readFileSync(join(SKILLS, coded[0], 'scripts', file), 'utf8')
    for (const name of coded.slice(1))
      assert.equal(readFileSync(join(SKILLS, name, 'scripts', file), 'utf8'), first,
        `${name}/scripts/${file} differs from ${coded[0]}. Edit one copy, then copy it to the others.`)
  }
})

test('a skill imports nothing from another skill', () => {
  for (const name of skills) {
    const dir = join(SKILLS, name, 'scripts')
    if (!existsSync(dir)) continue
    for (const file of readdirSync(dir).filter(f => f.endsWith('.ts')))
      assert.doesNotMatch(readFileSync(join(dir, file), 'utf8'), /from '\.\.\//, `${name}/scripts/${file}`)
  }
})

test('every skill names itself in its front matter', () => {
  for (const name of skills) {
    const head = readFileSync(join(SKILLS, name, 'SKILL.md'), 'utf8').split('---')[1] ?? ''
    assert.match(head, new RegExp(`^name: ${name}$`, 'm'), name)
    assert.match(head, /^description: .{40,}/m, name)
  }
})
