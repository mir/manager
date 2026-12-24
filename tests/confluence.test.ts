import assert from 'node:assert/strict'
import { test } from 'node:test'

process.env.AGENT_SKILLS_CONFIG = new URL('fixtures/connect.json', import.meta.url).pathname
const { pickSpace, plain, snippet, walk } = await import('../.agents/skills/rex-orchestrator/scripts/confluence.ts')
const { ToolError } = await import('../.agents/skills/rex-orchestrator/scripts/core.ts')

const tree: Record<string, string[]> = { 1: ['2', '3'], 2: ['4', '1'], 3: [], 4: [] }
const titles: Record<string, string> = { 1: 'Home', 2: 'Guides', 3: 'Release policy', 4: 'Setup' }
function reader(fail: Record<string, InstanceType<typeof ToolError>> = {}) {
  const order: string[] = []
  return { order, read: async (id: string) => {
    order.push(id)
    if (fail[id]) throw fail[id]
    return { id, title: titles[id], updated: '2026-01-01', text: '', children: tree[id].map(c => ({ id: c, title: titles[c] })) }
  } }
}
const later = () => Date.now() + 5000

test('a walk reads every page once, matching titles first', async () => {
  const { order, read } = reader()
  const r = await walk('1', 'policy', 100, later(), read)
  assert.deepEqual([r.pages.length, r.failed, r.left], [4, [], 0])
  assert.deepEqual(order.slice(0, 2), ['1', '3'])
})

test('a walk says how much it did not read', async () => {
  assert.equal((await walk('1', 'x', 1, later(), reader().read)).left, 2)
  assert.deepEqual((await walk('1', 'x', 100, Date.now() - 1, reader().read)).left, 1)
  const hidden = new ToolError('no access', 'ask', 'COMMAND')
  const r = await walk('1', 'x', 100, later(), reader({ 3: hidden }).read)
  assert.deepEqual([r.pages.length, r.failed], [3, ['3']])
  await assert.rejects(walk('1', 'x', 100, later(), reader({ 1: hidden }).read), /no access/)
  await assert.rejects(walk('1', 'x', 100, later(), reader({ 3: new ToolError('signed out', 'sign in', 'AUTH') }).read), /signed out/)
})

test('storage format becomes text, and a snippet surrounds the match', () => {
  assert.equal(plain('<p>Build&nbsp;&amp; <b>Deploy</b></p><x><![CDATA[a < b]]></x>&#8364;&#x41;'), 'Build & Deploy a < b €A')
  assert.match(snippet('a '.repeat(100) + 'Rate limit is ten calls ' + 'b '.repeat(200), 'rate'), /^…a .*Rate limit is ten calls b .*…$/)
  assert.equal(snippet('nothing here', 'absent'), '')
})

test('a space is found by key, name or a single near match', () => {
  const spaces = [{ key: 'DOC', name: 'Documents' }, { key: 'OPS', name: 'Platform' }, { key: 'OPSX', name: 'OPS X' }]
  assert.equal(pickSpace(spaces, 'ops').key, 'OPS')
  assert.equal(pickSpace(spaces, 'platform').key, 'OPS')
  assert.equal(pickSpace(spaces, 'docu').key, 'DOC')
  assert.throws(() => pickSpace([...spaces, { key: 'PX', name: 'Platform X' }], 'platf'), /2 spaces match "platf": OPS \(Platform\), PX/)
  assert.throws(() => pickSpace(spaces, 'nope'), /No spaces match "nope"/)
})
