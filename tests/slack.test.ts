import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { Json } from '../.agents/skills/rex-orchestrator/scripts/core.ts'
import type { Slack } from '../.agents/skills/slack/scripts/slack_client.ts'

process.env.AGENT_SKILLS_CONFIG = new URL('fixtures/settings.json', import.meta.url).pathname
const { TEAM } = await import('../.agents/skills/slack/scripts/slack_base.ts')
const { conversation } = await import('../.agents/skills/slack/scripts/slack_find.ts')
const { draft, post } = await import('../.agents/skills/slack/scripts/slack_drafts.ts')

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
      if (method === 'users.info') return { ok: true, user: { id: params.user, real_name: params.user === ME ? 'Me' : 'Ann Lee' } }
      if (method === 'conversations.info') return { ok: true, channel: { id: DM, is_im: true, user: ANN } }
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
  const made = await draft('Ann Lee', text, {}, fake(seen).api, state)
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
  await draft('@ann', text, {}, fake([{ ts: '1800000000.000000', user: ANN }]).api, state)
  const { api, calls } = fake([{ ts: '1800000005.000000', user: ANN }, { ts: '1800000000.000000', user: ANN }])
  await assert.rejects(post('D1', '1', api, state), /Ann Lee wrote since the draft/)
  assert.ok(!calls.some(([m]) => m === 'chat.postMessage'))
})

const { content } = await import('../.agents/skills/slack/scripts/slack_content.ts')
const { resolveQuery } = await import('../.agents/skills/slack/scripts/slack_find.ts')
const { Reader } = await import('../.agents/skills/slack/scripts/slack_read.ts')

test('a bot message shows its attachments and blocks, and says what it left out', () => {
  const jira = content({
    text: '', username: 'jira', attachments: [{
      pretext: 'Ann changed PROJ-1 to Done', title: 'Serve pages', title_link: 'https://x/PROJ-1',
      fields: [{ title: 'Assignee', value: 'Ann Lee' }], image_url: 'https://x/a.png',
    }],
    blocks: [{ type: 'section', text: { text: 'Deploy failed' } }, { type: 'video' }, { type: 'divider' }],
    files: [{ name: 'log.txt', pretty_type: 'Plain Text' }],
  })
  assert.deepEqual(jira.attached, ['Ann changed PROJ-1 to Done\n<https://x/PROJ-1|Serve pages>\nAssignee: Ann Lee', 'Deploy failed'])
  assert.deepEqual(jira.files, [{ name: 'log.txt', type: 'Plain Text' }])
  assert.deepEqual(jira.notShown, ['1 image', '1 "video" block', 'contents of 1 file'])
  // A person's rich_text blocks repeat the text, so they add nothing.
  const person = content({ text: 'hi', blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'hi' }] }] }] })
  assert.deepEqual(person, { attached: [], files: [], notShown: [] })
})

test('search turns names into IDs, keeps exact ones and lists names nobody has', async () => {
  const { api } = fake()
  const r = await resolveQuery(api, 'from:"Ann Lee" -from:@ann in:#general in:"Ann Lee" to:me from:<@U0X> from:@jira rate')
  assert.equal(r.query, `from:<@${ANN}> -from:<@${ANN}> in:<#C0GEN> in:<@${ANN}> to:me from:<@U0X> from:@jira rate`)
  assert.deepEqual(r.resolved, {
    'from:"Ann Lee"': 'Ann Lee @ann', 'from:@ann': 'Ann Lee @ann', 'in:#general': '#general', 'in:"Ann Lee"': 'Ann Lee @ann',
  })
  assert.equal(r.unknown.length, 1)
  assert.match(r.unknown[0], /^from:@jira: No exact match/)
})

test('every message says where it is, and an empty search with unknown names fails', async () => {
  const calls: string[] = []
  const api = {
    me: ME, url: 'https://example.slack.com/',
    call: async (method: string) => {
      calls.push(method)
      if (method === 'users.info') return { ok: true, user: { id: ANN, real_name: 'Ann Lee' } }
      if (method === 'conversations.info') return { ok: true, channel: { id: 'C0GEN', name: 'general', is_im: false } }
      if (method === 'search.modules.people') return { ok: true, items: [] }
      if (method === 'search.modules.channels') return { ok: true, items: [] }
      if (method === 'search.messages') return { ok: true, messages: { total: 0, matches: [] } }
      throw new Error('unexpected ' + method)
    },
  } as unknown as Slack
  const reader = new Reader(api)
  const m = await reader.item({ ts: '1800000000.000000', user: ANN, text: 'see <#C0GEN> &gt; <@U0ANN>' }, 'C0GEN', 'test', 'test')
  assert.equal(m.where, '#general')
  assert.equal(m.text, 'see #general > @Ann Lee')
  const dm = await reader.item({ ts: '1800000000.000000', user: ANN, text: '' }, DM, 'test', 'test', { id: DM, is_im: true, user: ANN })
  assert.equal(dm.where, 'DM with Ann Lee')
  await assert.rejects(reader.search('', { limit: 5, from: ['Bob Nobody'] }), /match no person or channel: from:"Bob Nobody"/)
})
