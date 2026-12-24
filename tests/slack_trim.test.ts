import assert from 'node:assert/strict'
import { test } from 'node:test'

process.env.AGENT_SKILLS_CONFIG = new URL('fixtures/settings.json', import.meta.url).pathname
const { trim, trimOptions, trimmed } = await import('../.agents/skills/slack/scripts/slack_trim.ts')

const base = { where: '#general', time: 't', from: 'Ann Lee', mine: false, sources: ['history'], channel: 'C1', ts: '1' }
const top = { ...base, id: 'C1-1', text: 'x'.repeat(50), files: [{ name: 'a.pdf' }], notShown: ['contents of 1 file'], permalink: 'https://x/p1' }
const reply = { ...base, id: 'C1-2', text: 'short', reply: true, threadTs: '1', permalink: 'https://x/p2?thread_ts=1' }

test('compact leaves out repeated fields but keeps what is needed to act', () => {
  const { items, leftOut } = trim([top, reply], { compact: true }, true)
  assert.deepEqual(Object.keys(items[0]).toSorted(), ['files', 'from', 'id', 'mine', 'notShown', 'text', 'time'])
  assert.equal(items[1].permalink, reply.permalink)
  assert.deepEqual(leftOut, ['where', 'threadTs', 'sources', 'channel', 'ts', 'permalink'])
  assert.equal(trim([top], { compact: true }).items[0].where, '#general')
})

test('fields, omit and chars tune it, and a cut text says so', () => {
  const { items, leftOut } = trim([top], { compact: true, fields: ['from', 'text', 'permalink'], omit: ['permalink'], chars: 20 })
  assert.deepEqual(items, [{ from: 'Ann Lee', text: 'x'.repeat(20) + '…', truncated: true }])
  assert.ok(leftOut.includes('files') && leftOut.includes('permalink'))
  assert.deepEqual(trimmed({ items: [top] }, {}), { items: [top] })
})

test('a thread keeps its own facts and trims its messages', () => {
  const group = { id: 'C1-1', where: '#general', matches: 1, size: 9, messagesNotShown: 2, messages: [top] }
  const { items } = trim([group], { fields: ['from'] })
  assert.deepEqual(items, [{ ...group, messages: [{ from: 'Ann Lee' }] }])
})

test('an unknown field is an error that lists the real ones', () => {
  assert.throws(() => trimOptions({ fields: 'from,body' }), /unknown fields: body. Fields: id, /)
  assert.throws(() => trimOptions({ omit: ' , ' }), /--omit has no field/)
  assert.deepEqual(trimOptions({ omit: 'id, ts' }).omit, ['id', 'ts'])
})
