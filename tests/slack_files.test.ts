import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, test } from 'node:test'
import type { Json } from '../.agents/skills/slack/scripts/core.ts'
import type { Slack } from '../.agents/skills/slack/scripts/slack_client.ts'

process.env.AGENT_SKILLS_CONFIG = new URL('fixtures/settings.json', import.meta.url).pathname
const { SlackError } = await import('../.agents/skills/slack/scripts/slack_base.ts')
const { draft, post } = await import('../.agents/skills/slack/scripts/slack_drafts.ts')

const dir = mkdtempSync(join(tmpdir(), 'slack-files-'))
const realFetch = globalThis.fetch
after(() => rmSync(dir, { recursive: true }))
afterEach(() => { globalThis.fetch = realFetch })

const ME = 'U0ME', ANN = 'U0ANN', DM = 'D0ANN'
const OLD = { ts: '1800000000.000000', user: ANN, text: 'Hello' }
let n = 0
function place() {
  const at = join(dir, String(n++))
  const write = (name: string, body: string) => { const p = at + '-' + name; writeFileSync(p, body); return p }
  return { state: join(at, 'state.json'), write, saved: () => JSON.parse(readFileSync(join(at, 'state.json'), 'utf8')) }
}

type Options = { history?: Json[], complete?: () => Json, visible?: boolean, onUpload?: (history: Json[]) => void, puts?: (number | 'lost')[] }
function fake({ history = [OLD], complete, visible = true, onUpload, puts = [] }: Options = {}) {
  const calls: [string, Json][] = [], messages = [...history], bodies: string[] = []
  let files = 0
  globalThis.fetch = (async (_url: string, init: { body: Uint8Array }) => {
    const answer = puts.shift() ?? 200
    if (answer === 'lost') throw new TypeError('fetch failed')
    if (answer === 200) { bodies.push(Buffer.from(init.body).toString()); onUpload?.(messages) }
    return new Response('', { status: answer })
  }) as unknown as typeof fetch
  const api = {
    me: ME, url: 'https://example.slack.com/', init: async () => api,
    call: async (method: string, params: Json = {}) => {
      calls.push([method, params])
      switch (method) {
        case 'conversations.info': return { ok: true, channel: { id: DM, is_im: true, user: ANN } }
        case 'users.info': return { ok: true, user: { id: params.user, real_name: params.user === ME ? 'Me' : 'Ann Lee' } }
        case 'conversations.history': case 'conversations.replies': return { ok: true, messages }
        case 'chat.postMessage': return { ok: true, ts: '1800000009.000000' }
        case 'files.getUploadURLExternal': return { ok: true, file_id: `F${++files}`, upload_url: `https://files.slack.com/upload/v1/${files}` }
        case 'files.completeUploadExternal': {
          const r = complete?.() ?? { ok: true }
          if (visible) messages.unshift({ ts: '1800000009.000000', user: ME, files: JSON.parse(params.files) })
          return r
        }
        default: throw new Error('unexpected ' + method)
      }
    },
  }
  const sent = (method: string) => calls.filter(([m]) => m === method).map(([, p]) => p)
  return { api: api as unknown as Slack, sent, bodies }
}

test('a draft shows recent messages, and text and files are posted as one message', async () => {
  const { state, write, saved } = place()
  const pdf = write('a.pdf', 'one'), made = await draft(DM, write('t.txt', 'Here it is'), { files: [pdf] }, fake().api, state)
  assert.deepEqual(made.recent.map((m: Json) => [m.from, m.text]), [['Ann Lee', 'Hello']])
  assert.deepEqual(made.draft.files.map((f: Json) => [f.path, f.size]), [[pdf, 3]])
  assert.match(made.next, /file names/)
  const { api, sent, bodies } = fake()
  const done = await post('D1', '1', api, state, 0)
  assert.equal(done.permalink, `https://example.slack.com/archives/${DM}/p1800000009000000`)
  assert.deepEqual(bodies, ['one'])
  const [shared] = sent('files.completeUploadExternal')
  assert.equal(shared.initial_comment, 'Here it is')
  assert.equal(shared.channel_id, DM)
  assert.equal(shared.thread_ts, undefined)
  assert.equal(sent('chat.postMessage').length, 0)
  assert.equal(saved().sent[0].files.length, 1)
})

test('a file needs no text, and a reply shares it in the thread', async () => {
  const { state, write } = place()
  const root = { ...OLD, thread_ts: OLD.ts }
  await draft(`${DM}-${OLD.ts}`, undefined, { files: [write('a.pdf', 'x')] }, fake({ history: [root] }).api, state)
  const { api, sent } = fake({ history: [root] })
  assert.match((await post('D1', '1', api, state, 0)).permalink, new RegExp(`thread_ts=${OLD.ts}`))
  const [shared] = sent('files.completeUploadExternal')
  assert.equal(shared.thread_ts, OLD.ts)
  assert.ok(!('initial_comment' in shared))
  await assert.rejects(draft(DM, undefined, {}, fake().api, state), /neither text nor a file/)
})

test('a new version keeps what is not given again', async () => {
  const { state, write } = place()
  const { api } = fake(), a = write('a.pdf', 'a'), b = write('b.pdf', 'b')
  const names = (r: Json) => (r.draft.files ?? []).map((f: Json) => f.path)
  await draft(DM, write('1.txt', 'first'), { files: [a] }, api, state)
  const text = await draft('D1', write('2.txt', 'second'), {}, api, state)
  assert.deepEqual([text.draft.version, text.draft.text, names(text)], [2, 'second', [a]])
  const file = await draft('D1', undefined, { files: [b] }, api, state)
  assert.deepEqual([file.draft.text, names(file)], ['second', [b]])
  const none = await draft('D1', undefined, { noFiles: true }, api, state)
  assert.deepEqual([none.draft.version, none.draft.text, names(none)], [4, 'second', []])
  await assert.rejects(draft('D1', undefined, { files: [a], noFiles: true }, api, state), /either --file or --no-files/)
})

test('bad files are refused while drafting', async () => {
  const { state, write } = place()
  const attempt = (...files: string[]) => draft(DM, undefined, { files }, fake().api, state)
  await assert.rejects(attempt(join(dir, 'nothing.pdf')), /Cannot read the file nothing.pdf/)
  await assert.rejects(attempt(dir), /not a regular file/)
  await assert.rejects(attempt(write('e.pdf', '')), /is empty/)
  await assert.rejects(attempt(write('env.txt', 'password=hunter2hunter2')), /contain a credential/)
  const twice = write('a.pdf', 'a')
  await assert.rejects(attempt(twice, twice), /given twice/)
})

test('a file edited after approval is not posted', async () => {
  const { state, write } = place()
  const pdf = write('a.pdf', 'approved')
  await draft(DM, undefined, { files: [pdf] }, fake().api, state)
  writeFileSync(pdf, 'edited')
  const { api, sent } = fake()
  await assert.rejects(post('D1', '1', api, state, 0), /changed since the draft/)
  assert.equal(sent('files.getUploadURLExternal').length, 0)
})

test('an upload is retried, and a failed one posts nothing and keeps the approval', async () => {
  const { state, write, saved } = place()
  await draft(DM, undefined, { files: [write('a.pdf', 'x')] }, fake().api, state)
  const down = fake({ puts: [500, 'lost', 500] })
  await assert.rejects(post('D1', '1', down.api, state, 0), (e: unknown) =>
    e instanceof SlackError && e.kind === 'UPLOAD' && /HTTP 500/.test(e.message) && /Nothing was posted/.test(e.fix))
  assert.equal(down.sent('files.completeUploadExternal').length, 0)
  assert.equal(saved().pending_drafts.length, 1)
  assert.equal((await post('D1', '1', fake({ puts: [500] }).api, state, 0)).sent, 'D1')
})

test('a refusal to share is safe to repeat, a lost connection is not called safe', async () => {
  const { state, write } = place()
  await draft(DM, undefined, { files: [write('a.pdf', 'x')] }, fake().api, state)
  const fails = (kind: string, detail: string) => fake({ complete: () => { throw new SlackError(kind, detail, 'files.completeUploadExternal') } }).api
  const kind = (want: string) => (e: unknown) => e instanceof SlackError && e.kind === want
  await assert.rejects(post('D1', '1', fails('API_CHANGED', 'Slack error: blocked_file_type'), state, 0), kind('UPLOAD'))
  await assert.rejects(post('D1', '1', fails('NETWORK', 'Slack page request failed'), state, 0), kind('NETWORK'))
  await assert.rejects(post('D1', '1', fails('API_CHANGED', 'Slack error: unexpected response'), state, 0), kind('API_CHANGED'))
})

test('an answer that arrives during the upload stops the post', async () => {
  const { state, write } = place()
  await draft(DM, undefined, { files: [write('a.pdf', 'x')] }, fake().api, state)
  const { api, sent } = fake({ onUpload: h => h.unshift({ ts: '1800000005.000000', user: ANN, text: 'wait' }) })
  await assert.rejects(post('D1', '1', api, state, 0), /Ann Lee wrote since the draft/)
  assert.equal(sent('files.completeUploadExternal').length, 0)
})

test('a message that is not visible yet counts as sent', async () => {
  const { state, write } = place()
  await draft(DM, undefined, { files: [write('a.pdf', 'x')] }, fake().api, state)
  const done = await post('D1', '1', fake({ visible: false }).api, state, 0)
  assert.equal(done.permalink, null)
  assert.match(done.note, /Do not send it again/)
  await assert.rejects(post('D1', '1', fake().api, state, 0), /already sent/)
})
