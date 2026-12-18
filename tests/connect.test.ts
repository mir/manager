import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { test } from 'node:test'

// Only the checks in the fixture: no slack section, and acli and glab are off PATH.
process.env.AGENT_SKILLS_CONFIG = new URL('fixtures/connect.json', import.meta.url).pathname
process.env.MGR_WORK_ROOT = tmpdir()
process.env.PATH = '/usr/bin:/bin'
const { commands } = await import('../.claude/skills/rex-orchestrator/scripts/connect.ts')

test('connect reports each sign-in and how to fix the missing ones', async () => {
  const result = await commands[0].run({ positionals: [], flags: {}, json: false })
  const rows = Object.fromEntries((result.data as { name: string, ok: boolean, problem?: string }[]).map(r => [r.name, r]))
  assert.deepEqual(Object.keys(rows), ['Works', 'Signed out', 'JSON fails'])
  assert.equal(rows.Works.ok, true)
  assert.equal(rows['Signed out'].ok, false)
  assert.equal(rows['JSON fails'].problem, 'Slack is signed out')
  assert.match(result.text, /^OK {7}Works\nMISSING  Signed out: false exited with code 1\n {9}Sign in: run login/)
  assert.deepEqual(result.problems?.map(p => p.message), ['Signed out is not signed in', 'JSON fails is not signed in'])
})
