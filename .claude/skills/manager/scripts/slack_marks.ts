import { createHash } from 'node:crypto'
import type { Json } from './core.ts'
import { SlackError, TEAM } from './slack_base.ts'
import { Slack, message, rows } from './slack_client.ts'
import { Reader, checkLink, stamp } from './slack_read.ts'

export async function react(ref: string, emoji: string, api = new Slack(['reactions.add'])): Promise<Json> {
  if (!/^[a-z0-9_+-]+$/.test(emoji))
    throw new SlackError('USAGE', 'Give the name of the emoji without colons, such as eyes')
  const [channel, ts] = message(ref)
  await api.init()
  checkLink(ref, api, channel)
  try {
    await api.call('reactions.add', { channel, timestamp: ts, name: emoji })
  } catch (e) {
    if (!(e instanceof SlackError && /\balready_reacted\b/.test(e.message))) throw e
    return { reacted: emoji, already: true }
  }
  return { reacted: emoji, channel, ts }
}

const MARK_PAGES = 5, MARK_SHOWN = 20
const THREAD = 'This is a thread reply. Marking the channel would leave it unread. Nothing was marked. ' +
  'If unread in Activity, preview that item with mgr slack mark-activity'

export function previewCode(api: Slack, scope: unknown): string {
  return createHash('sha256').update(JSON.stringify([api.me, TEAM, scope])).digest('hex').slice(0, 12)
}

export function signature(m: Json): string[] {
  return [m.ts, m.edited?.ts || '', m.user || '', m.text || '']
}

export async function readCursor(api: Slack, channel: string): Promise<[string, Json]> {
  const { channel: info } = await api.call('conversations.info', { channel })
  if (info?.id !== channel)
    throw new SlackError('API_CHANGED', 'Slack did not return the requested conversation', 'conversations.info')
  // Slack omits last_read for channels the user has not joined.
  if (info.last_read === undefined && info.is_member === false)
    throw new SlackError('NO_ACCESS', 'The signed-in user is not a member of this channel', 'conversations.info')
  stamp(info.last_read, 'conversations.info')
  return [info.last_read, info]
}

async function markPlan(api: Slack, channel: string, ts: string): Promise<{ preview: Json, code?: string }> {
  // History alone cannot distinguish a thread reply from a deleted message.
  const replies = 'conversations.replies', history = 'conversations.history'
  const found = rows(await api.call(replies, { channel, ts, limit: 2 }), 'messages', replies)
  const m = found.find(x => x.ts === ts)
  if (!m) throw new SlackError('NO_ACCESS', 'No message with exactly this timestamp. It may be deleted', replies)
  if (m.thread_ts !== undefined && m.thread_ts !== ts) throw new SlackError('USAGE', THREAD)
  const [cursor, info] = await readCursor(api, channel)
  const direct = info.is_im || info.is_mpim
  if (!direct && info.is_member !== true)
    throw new SlackError('NO_ACCESS', 'The signed-in user is not a member of this channel', 'conversations.info')
  const reader = new Reader(api)
  const preview: Json = {
    marked: false, conversation: {
      id: channel, name: info.is_im ? await reader.name(info.user) : info.name || channel,
      kind: direct ? 'dm' : 'channel',
    },
    message: await reader.item(m, channel, 'target', replies), lastRead: cursor,
  }
  if (Number(cursor) >= Number(ts))
    return { preview: { ...preview, alreadyRead: true, scope: 'Already read. Nothing to do.' } }

  let page: Json[]
  try {
    page = await reader.pages(history, 'messages', MARK_PAGES, {
      channel, oldest: cursor, latest: ts, inclusive: true, limit: 200,
    })
  } catch (e) {
    if (!(e instanceof SlackError && e.kind === 'USAGE')) throw e
    throw new SlackError('USAGE', `Over ${MARK_PAGES * 200} messages since the last read one. Nothing was marked. Read this conversation in Slack`)
  }
  const span = new Map<string, Json>()
  for (const x of page) {
    const at = stamp(x.ts, history)
    if (Number(cursor) < at && at <= Number(ts)) span.set(x.ts, x)
  }
  if (!span.has(ts))
    throw new SlackError('API_CHANGED', 'History does not contain the target, so the scope is unknown', history)
  const earlier = [...span.values()].filter(x => x.ts !== ts && x.user !== api.me)
  const naming = new Set(earlier.filter(x => String(x.text).includes(`<@${api.me}>`) ||
    String(x.text).includes(`<@${api.me}|`)))
  const shown = earlier.sort((a, b) => Number(naming.has(a)) - Number(naming.has(b)) || a.ts - b.ts)
    .slice(-MARK_SHOWN).sort((a, b) => a.ts - b.ts)
  const after = await api.call(history, { channel, oldest: ts, limit: 100 })
  const newer = rows(after, 'messages', history).filter(x => stamp(x.ts, history) > Number(ts) && x.user !== api.me)
  const code = previewCode(api, [channel, ts, cursor, signature(m), [...span.values()].sort((a, b) => a.ts - b.ts).map(signature)])
  const n = earlier.length, samples: Json[] = []
  for (const x of shown) {
    const { id, time, from, permalink, text } = await reader.item(x, channel, 'earlier', history)
    samples.push({ id, time, from, permalink, text: Array.from(text as string).slice(0, 200).join('') })
  }
  return { code, preview: {
    ...preview,
    scope: n ? `Marks this message AND ${n} earlier unread message${n > 1 ? 's' : ''} in the same conversation read.`
      : 'Marks only this message read. No earlier unread messages are affected.',
    earlierUnread: n, earlierMentioningMe: naming.size, earlier: samples,
    ...(n && { next: 'Summarize earlier senders and topics, direct mentions first. Get approval for all of them.' }),
    ...(n > shown.length && { earlierNotShown: n - shown.length }),
    newerStayUnread: after.has_more || after.response_metadata?.next_cursor ? `${newer.length}+` : newer.length,
    ...(m.reply_count && { threadReplies: 'Unread replies in its thread stay unread.' }),
    confirm: `mgr slack mark-read ${channel}-${ts} --confirm ${code}`,
  } }
}

export async function markRead(ref: string, confirm?: string, api = new Slack(confirm ? ['conversations.mark'] : [])): Promise<Json> {
  const [channel, ts] = message(ref)
  await api.init()
  const thread = checkLink(ref, api, channel)
  if (thread && thread !== ts) throw new SlackError('USAGE', THREAD)
  const { code, preview } = await markPlan(api, channel, ts)
  if (!confirm || preview.alreadyRead) return preview
  if (confirm !== code)
    throw new SlackError('USAGE', 'The code does not match this unread scope. Nothing was marked. Preview again and get fresh approval')
  if ((await readCursor(api, channel))[0] !== preview.lastRead)
    throw new SlackError('USAGE', 'The read position just changed. Nothing was marked. Preview again')

  let failed: SlackError | undefined
  try { await api.call('conversations.mark', { channel, ts }) }
  catch (e) {
    if (!(e instanceof SlackError)) throw e
    failed = e
  }
  let now: string
  try { [now] = await readCursor(api, channel) }
  catch (e) {
    if (!(e instanceof SlackError)) throw e
    throw new SlackError((failed || e).kind,
      `UNKNOWN whether it was marked. ${failed ? 'Request failed (' + failed.message + '). ' : ''}Check failed (${e.message}). Preview again`,
      'conversations.mark')
  }
  if (Number(now) < Number(ts)) {
    if (failed) throw new SlackError(failed.kind, `Not marked: ${failed.message}`, 'conversations.mark')
    throw new SlackError('API_CHANGED', 'Slack accepted the request, but the message is still unread', 'conversations.mark')
  }
  const notes: string[] = []
  if (failed) notes.push('The request reported an error, but the message is read now.')
  if (Number(now) > Number(ts)) notes.push('Read further than this message meanwhile, possibly in Slack itself.')
  return {
    marked: true, verified: true, conversation: preview.conversation, id: `${channel}-${ts}`,
    permalink: preview.message.permalink, earlierAlsoMarked: preview.earlierUnread,
    newerStayUnread: preview.newerStayUnread, lastRead: now, ...(notes.length && { note: notes.join(' ') }),
  }
}
