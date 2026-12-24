import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Args, Command, Program } from '../.agents/skills/rex-orchestrator/scripts/cli.ts'

process.env.AGENT_SKILLS_CONFIG = new URL('fixtures/settings.json', import.meta.url).pathname
const { defaults, dispatch } = await import('../.agents/skills/rex-orchestrator/scripts/cli.ts')
const { ToolError } = await import('../.agents/skills/rex-orchestrator/scripts/core.ts')

let got: Args | undefined
const list: Command = {
  name: 'deploys list', summary: 'List deploys', usage: '[QUERY]', max: 1, help: 'Only reads.',
  options: {
    limit: { type: 'integer', min: 1, max: 50, default: 10, help: 'Show up to N' },
    days: { type: 'number', help: 'How far back' },
    stage: { type: 'string', value: 'STAGE', choices: ['dev', 'prod'], help: 'One stage' },
    skip: { type: 'many', help: 'Leave out' },
    all: { type: 'boolean', help: 'Everything' },
  },
  run: args => { got = args; return { data: [1], text: 'one deploy' } },
}
const partial: Command = { name: 'partial', summary: 'Partial', run: () =>
  ({ data: [], text: 'Nothing.', problems: [new ToolError('GitLab: down', 'Wait.', 'SERVER', 'glab auth status')] }) }
const groups = { Acme: [list, partial] }
const program: Program = { name: 'mgr', about: 'test', footer: 'Footer.' }
const mgr = (...argv: string[]) => dispatch(program, groups, argv)
const json = (...argv: string[]) => dispatch({ ...program, name: 'slack', alwaysJson: true }, groups, argv)

test('options are converted and defaults applied', async () => {
  assert.equal((await mgr('deploys', 'list', 'api', '--days', '0.5', '--skip', 'a', '--skip=b', '--all')).exitCode, 0)
  assert.deepEqual(got?.positionals, ['api'])
  assert.deepEqual({ ...got?.flags }, { limit: 10, days: 0.5, skip: ['a', 'b'], all: true })
  await mgr('deploys', 'list', '--limit=50')
  assert.equal(got?.flags.limit, 50)
  assert.deepEqual({ ...defaults(list) }, { limit: 10 })
})

test('everything after -- is positional', async () => {
  await mgr('deploys', 'list', '--', '--all')
  assert.deepEqual(got?.positionals, ['--all'])
  assert.equal(got?.flags.all, undefined)
})

for (const [argv, message] of [
  [['--limit', '0'], '--limit must be a whole number from 1 to 50'],
  [['--limit', '1.5'], '--limit must be a whole number from 1 to 50'],
  [['--limit', '51'], '--limit must be a whole number from 1 to 50'],
  [['--days', '-1'], '--days must be a number, 0 or more'],
  [['--stage', 'test'], '--stage must be dev or prod'],
  [['--limit', '1', '--limit', '2'], 'Duplicate option --limit'],
  [['--limit'], 'Expected a value for --limit'],
  [['--nope'], 'Unknown option'],
  [['a', 'b'], 'Wrong number of arguments'],
] as const) {
  test(`usage error: ${argv.join(' ')}`, async () => {
    const out = await mgr('deploys', 'list', ...argv)
    assert.equal(out.exitCode, 2)
    assert.ok(out.stderr)
    assert.ok(out.text.startsWith(`PROBLEM [USAGE] ${message}\n`), out.text)
  })
}

test('help lists every option with its limits', async () => {
  const { text } = await mgr('deploys', 'list', '--help')
  assert.match(text, /^Usage: mgr deploys list \[QUERY\] \[OPTIONS\] \[--json\]/)
  assert.match(text, /--limit N {7}Show up to N \(1 to 50, default 10\)/)
  assert.match(text, /--stage STAGE {3}One stage/)
  assert.ok(text.endsWith('Only reads.'))
})

test('a family without a default command names itself, not Slack', async () => {
  const { text } = await mgr('deploys')
  assert.match(text, /^Usage: mgr deploys COMMAND/)
  assert.doesNotMatch(text, /slack|unread/i)
})

test('an empty result with a problem does not look clear', async () => {
  const text = await mgr('partial')
  assert.equal(text.exitCode, 1)
  assert.equal(text.text, 'PROBLEM [SERVER] GitLab: down\nNext: Wait.\nVerify: glab auth status')
  const json = JSON.parse((await mgr('partial', '--json')).text)
  assert.deepEqual(json.data, [])
  assert.equal(json.diagnostics[0].kind, 'SERVER')
})

test('a JSON-only program answers failures in JSON on stdout', async () => {
  const out = await json('deploys', 'list', '--nope')
  assert.equal(out.exitCode, 2)
  assert.ok(!out.stderr)
  const body = JSON.parse(out.text)
  assert.deepEqual([body.ok, body.command, body.status, body.error.kind], [false, 'deploys list', 'FAILED', 'USAGE'])
  assert.match(body.error.verify, /^slack deploys list --help$/)
  assert.match((await json('deploys', 'list', '--help')).text, /^Usage: slack deploys list \[QUERY\] \[OPTIONS\]\n/)
})

test('unknown commands fail with exit 2', async () => {
  assert.equal((await mgr('bogus')).exitCode, 2)
  assert.equal((await mgr('deploys', 'bogus')).exitCode, 2)
})
