import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { Json } from '../.claude/skills/rex-orchestrator/scripts/core.ts'
import type { Slack } from '../.claude/skills/slack/scripts/slack_client.ts'

process.env.AGENT_SKILLS_CONFIG = new URL('fixtures/settings.json', import.meta.url).pathname
const { TEAM } = await import('../.claude/skills/slack/scripts/slack_base.ts')
const { conversation } = await import('../.claude/skills/slack/scripts/slack_find.ts')
const { draft, post } = await import('../.claude/skills/slack/scripts/slack_drafts.ts')

const dir = mkdtempSync(join(tmpdir(), 'slack-test-'))
after(() => rmSync(dir, { recursive: true }))
const text = join(dir, 'text.txt')
writeFileSync(text, 'Thank you\n')

const ME = 'U0ME', ANN = 'U0ANN', DM = 'D0ANN'
const people = [
  { id: ANN, profile: { real_name: 'Ann Lee', display_name: 'ann' } },
  { id: 'U0ANNA', profile: { real_name: 'Anna Lee', display_name: 'anna' } },
]

// A fake Slack that records every call. history is what conversations.history returns.
function fake(history: Json[] = []) {
  const calls: [string, Json][] = []
  const api = {
    me: ME, url: 'https://example.slack.com/',
    init: async () => api,
    call: async (method: string, params: Json = {}) => {
      calls.push([method, params])
      if (method === 'search.modules.people') return { ok: true, items: people }
      if (method === 'search.modules.channels') return { ok: true, items: [{ id: 'C0GEN', name: 'general' }] }
      if (method === 'conversations.open') return { ok: true, channel: { id: DM } }
      if (method === 'conversations.history') return { ok: true, messages: history }
      if (method === 'chat.postMessage') return { ok: true, ts: '1800000002.000000' }
      throw new Error('unexpected ' + method)
    },
  }
  return { api: api as unknown as Slack, calls }
}

test('a person or channel name resolves to exactly one conversation', async () => {
  const { api, calls } = fake()
  assert.deepEqual(await conversation(api, 'Ann Lee'), { channel: DM, to: 'Ann Lee' })
  assert.deepEqual(await conversation(api, '@ann'), { channel: DM, to: 'Ann Lee' })
  assert.deepEqual(calls.find(([m]) => m === 'conversations.open')?.[1], { users: ANN, return_im: true })
  assert.deepEqual(await conversation(api, '#general'), { channel: 'C0GEN', to: '#general' })
  await assert.rejects(conversation(api, 'Lee'), /No exact match for "Lee". Closest: Ann Lee @ann U0ANN; Anna Lee/)
})

test('a new message is drafted, then posted outside any thread', async () => {
  const state = join(dir, 'new', 'state.json')
  const seen = [{ ts: '1800000000.000000', user: ANN }]
  const made = await draft('Ann Lee', text, fake(seen).api, state)
  assert.deepEqual(made.draft, {
    id: 'D1', version: 1, conversation: DM, seen: '1800000000', to: 'Ann Lee', text: 'Thank you', user: ME, team: TEAM,
  })
  const { api, calls } = fake([...seen, { ts: '1800000001.000000', user: ME }])
  assert.deepEqual(await post('D1', '1', api, state),
    { sent: 'D1', to: 'Ann Lee', permalink: `https://example.slack.com/archives/${DM}/p1800000002000000` })
  const [, params] = calls.find(([m]) => m === 'chat.postMessage')!
  assert.equal(params.channel, DM)
  assert.equal(params.thread_ts, undefined)
  await assert.rejects(post('D1', '1', api, state), /D1 was already sent/)
})

test('a new message is not posted after the other person wrote', async () => {
  const state = join(dir, 'stale', 'state.json')
  await draft('@ann', text, fake([{ ts: '1800000000.000000', user: ANN }]).api, state)
  const { api, calls } = fake([{ ts: '1800000005.000000', user: ANN }, { ts: '1800000000.000000', user: ANN }])
  await assert.rejects(post('D1', '1', api, state), /Ann Lee wrote since the draft/)
  assert.ok(!calls.some(([m]) => m === 'chat.postMessage'))
})
