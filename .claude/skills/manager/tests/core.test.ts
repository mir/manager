import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { Slack } from '../scripts/slack_client.ts'

process.env.MGR_CONFIG = new URL('fixtures/jira-only.ts', import.meta.url).pathname
const { ToolError, clean, gitlabError, line, readText, redact, within } = await import('../scripts/core.ts')
const { naming } = await import('../scripts/gitlab.ts')
const { Reader } = await import('../scripts/slack_read.ts')

const dir = mkdtempSync(join(tmpdir(), 'mgr-test-'))
after(() => rmSync(dir, { recursive: true }))
function file(content: string | Buffer): string {
  const path = join(dir, 'text')
  writeFileSync(path, content)
  return path
}
// Assembled here so that secret scanners don't report this file.
const token = ['glpat', 'abcdefghij1234567890'].join('-')

test('credentials are redacted before text is shortened', () => {
  for (const secret of [token, 'Authorization: Bearer abc.def', 'password=hunter2', 'https://me:pw@example.com', ['xoxc', '1', '2'].join('-')])
    assert.match(redact('before ' + secret), /\[redacted\]/, secret)
  assert.ok(!line('x '.repeat(5) + token, 20).includes('glpat'))
  assert.equal(redact('the token budget is fine'), 'the token budget is fine')
  assert.deepEqual(clean({ a: [token], n: 1 }), { a: ['[redacted]'], n: 1 })
})

test('within keeps the fix and lets bugs through', () => {
  const e = within('Comments', new ToolError('gone', 'Look.', 'NOT_FOUND', 'mgr jira'))
  assert.deepEqual([e.message, e.fix, e.kind, e.verify], ['Comments: gone', 'Look.', 'NOT_FOUND', 'mgr jira'])
  assert.throws(() => within('Comments', new TypeError('bug')), TypeError)
})

test('GitLab failures are told apart', () => {
  for (const [output, kind] of [['401 Unauthorized', 'AUTH'], ['403 Forbidden', 'FORBIDDEN'], ['404 Not Found', 'NOT_FOUND'],
    ['429', 'RATE_LIMITED'], ['HTTP 502', 'SERVER'], ['dial tcp: lookup gitlab: no such host', 'NETWORK'], ['?', 'GITLAB']])
    assert.equal(gitlabError('GitLab failed', output).kind, kind, output)
})

test('readText returns clean text or says what is wrong', async () => {
  assert.equal(await readText(file('  one\r\ntwo \n'), 'brief'), 'one\ntwo')
  await assert.rejects(readText(join(dir, 'missing'), 'brief'), /Cannot read the brief file/)
  await assert.rejects(readText(file(Buffer.from([0xff, 0xfe])), 'brief'), /Cannot read the brief file/)
  await assert.rejects(readText(file(' \n'), 'reply'), /The reply file is empty/)
  await assert.rejects(readText(file('short'), 'brief', 20, 100), /has 5 characters/)
  await assert.rejects(readText(file('fine\nfine\n' + token), 'brief'), /credential near line 3/)
})

test('MRs of a ticket are unknown, not none, without a GitLab project', async () => {
  assert.equal(await naming('APP-1', []), null)
})

test('Slack paging fails on a missing cursor, or returns the partial list when asked', async () => {
  const answers = [{ items: [{ n: 1 }], response_metadata: { next_cursor: 'a' } }, { items: [{ n: 2 }], has_more: true }]
  const reader = (list: unknown[]) => {
    const left = [...list]
    return new Reader({ call: async () => left.shift() } as unknown as Slack)
  }
  await assert.rejects(reader(answers).pages('activity.feed', 'items', 5, {}), /no usable next_cursor/)
  const why: string[] = []
  const incomplete = (reason: string) => why.push(reason)
  assert.equal((await reader(answers).pages('activity.feed', 'items', 5, {}, { incomplete })).length, 2)
  assert.equal((await reader([answers[0], answers[0]]).pages('activity.feed', 'items', 5, {}, { incomplete })).length, 2)
  assert.equal((await reader([answers[0]]).pages('activity.feed', 'items', 1, {}, { incomplete })).length, 1)
  assert.match(why[0], /no next page/)
  assert.match(why[1], /repeated a page/)
  assert.match(why[2], /more than 1 pages/)
})
