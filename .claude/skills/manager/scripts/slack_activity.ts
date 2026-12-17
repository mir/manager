// The badge and the unread feed are independent. Both must agree before reporting a clear Activity tab.
import { isDeepStrictEqual } from 'node:util'
import { type Json, type Slack, SlackError, rows } from './slack_client.ts'
import { COUNTS, FEED, Reader, stamp } from './slack_read.ts'

const MENTIONS = new Set(['at_user', 'at_user_group', 'at_channel', 'at_everyone', 'keyword'])
const KINDS: Record<string, string> = {
  at_user: 'mention of me', at_user_group: 'mention of my group', at_channel: '@channel or @here',
  at_everyone: '@everyone', keyword: 'keyword', thread_v2: 'thread replies', dm: 'direct message',
  bot_dm_bundle: 'app message', channel: 'channel messages', message_reaction: 'reaction',
  unjoined_channel_mention: 'mention in a channel I have not joined',
  internal_channel_invite: 'channel invitation', external_channel_invite: 'external channel invitation',
  external_dm_invite: 'external DM invitation', shared_workspace_invite: 'workspace invitation',
  team_joiner_invite: 'new teammate', quietly_added_to_channel: 'added to a channel',
  list_record_assigned: 'list item assigned', list_record_edited: 'list item edited',
  list_user_mentioned: 'mention in a list', list_todo_notification: 'list to-do',
  list_approval_request: 'approval request', list_approval_reviewed: 'approval answered',
  saved_reminder: 'reminder', prejoin_dm_welcome_party_alert: 'teammate joined',
  code_review_requested: 'code review request',
}
const PAGES = 10, SHOWN = 5, TEXT = 300, DESCRIBED = 40
type Counts = Record<string, number>
type Feed = { found: Json[], warnings: string[] }
type Snapshot = { counts: Counts, rows: Map<string, Json>, warnings: string[], duplicates: number }

export function badge(counts: Counts): number {
  return Object.values(counts).reduce((a, b) => a + b, 0)
}

async function counters(api: Slack): Promise<Counts> {
  const c = (await api.call('client.counts', COUNTS)).activity_v2
  if (!c || typeof c !== 'object' || Array.isArray(c) || !Object.keys(c).length ||
      Object.values(c).some(n => typeof n !== 'number' || !Number.isInteger(n) || n < 0))
    throw new SlackError('API_CHANGED', 'The Activity counters (activity_v2) are missing or have a new format', 'client.counts')
  return c
}

async function feed(api: Slack, types: string[]): Promise<Feed> {
  const found: Json[] = [], warnings: string[] = []
  const seen = new Set<string>()
  let cursor = ''
  for (let n = 0; n < PAGES; n++) {
    const r = await api.call('activity.feed', {
      ...FEED, types: types.join(','), unread_only: true, ...(cursor && { cursor }),
    })
    found.push(...rows(r, 'items', 'activity.feed'))
    cursor = r.response_metadata?.next_cursor || ''
    if (!cursor || typeof cursor !== 'string') {
      if (r.has_more || cursor) warnings.push('feed: more unread items exist, but Slack gave no next page')
      return { found, warnings }
    }
    if (seen.has(cursor)) {
      warnings.push('feed: Slack repeated a page, so the list may be incomplete')
      return { found, warnings }
    }
    seen.add(cursor)
  }
  warnings.push(`feed: more than ${PAGES} pages of unread items. Only the newest are listed`)
  return { found, warnings }
}

async function list(api: Slack, counts: Counts): Promise<Feed> {
  const types = Object.keys(counts)
  try { return await feed(api, types) }
  catch (e) {
    if (!(e instanceof SlackError && e.kind === 'API_CHANGED' && e.message.includes('invalid_arguments'))) throw e
  }
  // An unsupported counter can make Slack reject all types together.
  const known = types.filter(t => Object.hasOwn(KINDS, t))
  const { found, warnings }: Feed = known.length ? await feed(api, known) : { found: [], warnings: [] }
  if (!known.length) warnings.push('feed: no recognized Activity types. Check the Activity tab')
  for (const t of types.filter(t => !known.includes(t) && counts[t])) {
    try {
      const more = await feed(api, [t])
      found.push(...more.found)
      warnings.push(...more.warnings)
    } catch (e) {
      if (!(e instanceof SlackError) || ['TOKEN_EXPIRED', 'BLOCKED'].includes(e.kind)) throw e
      warnings.push(`${t}: ${counts[t]} unread of a type that cannot be listed (${e.message})`)
    }
  }
  return { found, warnings }
}

export function place(item: Json): Json {
  const bundle = item.bundle_info, payload = bundle?.payload, thread = payload?.thread_entry
  if (thread) return {
    channel: thread.channel_id, thread: thread.thread_ts, first: thread.min_unread_ts,
    latest: thread.latest_ts, count: thread.unread_msg_count,
  }
  const entry = payload?.dm_entry || payload?.channel_entry
  const m = entry?.latest_message || payload?.message || item.message
  if (m) return {
    channel: m.channel, ts: m.ts, thread: m.thread_ts, count: entry?.unread_msg_count ?? bundle?.unread_count,
  }
  for (const [k, p] of Object.entries(item))
    if (k.endsWith('_payload') && p?.channel_id) return { channel: p.channel_id, ts: p.message_ts }
  return {}
}

export async function unread(api: Slack): Promise<Snapshot> {
  let counts = await counters(api)
  let { found, warnings } = await list(api, counts)
  if (!isDeepStrictEqual(await counters(api), counts)) {
    counts = await counters(api)
    ;({ found, warnings } = await list(api, counts))
    if (!isDeepStrictEqual(await counters(api), counts))
      warnings.push('counters: they changed during both reads. Run it again')
  }
  const byKey = new Map<string, Json>()
  let duplicates = 0
  for (const r of found) {
    if (!r?.item?.type || typeof r.item.type !== 'string' || typeof r.key !== 'string' || !r.key ||
        typeof r.is_unread !== 'boolean' || typeof r.feed_ts !== 'string' || !/^\d{10}\.\d{6}$/.test(r.feed_ts)) {
      warnings.push('feed: an entry has a new format and is not listed')
    } else if (r.is_unread) {
      const prev = byKey.get(r.key)
      if (prev) duplicates++
      if (!prev || r.feed_ts > prev.feed_ts) byKey.set(r.key, r)
    }
  }
  // Never verify a write against a feed missing an entire nonzero counter.
  for (const [kind, n] of Object.entries(counts)) {
    if (n && ![...byKey.values()].some(r => r.item.type === kind))
      warnings.push(`${kind}: the badge counts ${n}, the list has 0. Check Slack`)
  }
  return { counts, rows: byKey, warnings, duplicates }
}

export function unmarkable(row: Json): string | undefined {
  const kind = row.item.type, { channel, ts, thread, latest } = place(row.item)
  const valid = (s: unknown) => typeof s === 'string' && /^\d{10}\.\d{6}$/.test(s)
  if (kind === 'thread_v2')
    return /^[CDG][A-Z0-9]+$/.test(channel) && valid(thread) && valid(latest) && row.key === `thread_v2-${channel}-${thread}`
      ? undefined : 'Its ID or timestamps do not match its thread'
  if (MENTIONS.has(kind) && thread && thread !== ts)
    return /^[CDG][A-Z0-9]+$/.test(channel) && valid(ts) && valid(thread) && row.key === `${kind}-${channel}-${ts}-${thread}`
      ? undefined : 'Its ID does not match its message'
  if ((MENTIONS.has(kind) || ['dm', 'bot_dm_bundle'].includes(kind)) && channel && ts)
    return `The conversation's read position decides. Preview with mgr slack mark-read ${channel}-${ts}`
  return `Marking "${kind}" from here is unsupported. Use Slack itself`
}

export class Activity extends Reader {
  private channels = new Map<string, Json>()

  private async info(channel: string): Promise<Json> {
    if (!this.channels.has(channel)) {
      try {
        this.channels.set(channel, (await this.api.call('conversations.info', { channel })).channel || {})
      } catch (e) {
        if (!(e instanceof SlackError && e.kind === 'NO_ACCESS')) throw e
        this.channels.set(channel, {})
      }
    }
    return this.channels.get(channel)!
  }

  async replies(channel: string, thread: string, start: string): Promise<[Json | undefined, Json[]]> {
    const method = 'conversations.replies', oldest = stamp(start, method)
    const found = await this.pages(method, 'messages', 5, { channel, ts: thread, oldest: start, inclusive: true, limit: 200 })
    const root = found.find(m => m.ts === thread)
    return [root, found.filter(m => m.ts !== thread && stamp(m.ts, method) >= oldest && m.user !== this.api.me)
      .sort((a, b) => a.ts - b.ts)]
  }

  private async brief(m: Json, channel: string): Promise<Json> {
    const { id, time, from, permalink, text } = await this.item(m, channel, 'activity', 'activity.feed')
    const chars = Array.from(text as string)
    return { id, time, from, permalink, text: chars.slice(0, TEXT).join('') + (chars.length > TEXT ? '…' : '') }
  }

  async describe(row: Json, context = true, covers?: Json[]): Promise<Json> {
    const { item } = row, kind: string = item.type, p = place(item)
    const { channel, ts, thread } = p, at = ts || p.first || p.latest
    const why = unmarkable(row)
    const out: Json = {
      id: row.key, type: kind, what: Object.hasOwn(KINDS, kind) ? KINDS[kind] : 'unknown type',
      boundary: row.feed_ts, ...(channel && { channel }), ...(thread && { threadTs: thread }),
      ...(p.count != null && { unreadMessages: p.count }), markable: !why, ...(why && { why }),
    }
    if (channel && at)
      out.permalink = (await this.item({ ts: at, thread_ts: thread, username: '-' }, channel, '', 'activity.feed')).permalink
    if (!context) return out
    if (!channel || !at) return { ...out, note: 'Slack gives no message for it. See the Activity tab' }
    try {
      let messages: Json[]
      if (kind === 'thread_v2') {
        const [root, replies] = await this.replies(channel, thread, at)
        if (!replies.length) throw new SlackError('NO_ACCESS', 'No unread replies returned', 'conversations.replies')
        messages = replies
        if (root) {
          const { from, text } = await this.brief(root, channel)
          out.thread = { from, text }
        }
      } else if (kind === 'dm') {
        const oldest = (await this.info(channel)).last_read
        const page = await this.api.call('conversations.history', { channel, limit: 50, ...(oldest && { oldest }) })
        messages = rows(page, 'messages', 'conversations.history').toReversed()
          .filter(m => m.user !== this.api.me && (oldest || m.ts === ts))
        if (!messages.length) messages.push(await this.one(channel, at, undefined, true))
        out.unreadMessages = messages.length
        if (page.has_more) out.note = 'Only the latest 50 messages were checked. See Slack for older messages'
      } else messages = [await this.one(channel, at, thread, true)]
      // A preview signs the exact messages used for its description.
      covers?.push(...messages)
      const name = (await this.info(channel)).name
      if (name) out.channelName = name
      const brief: Json[] = []
      for (const m of messages) brief.push(await this.brief(m, channel))
      out.from = [...new Set(brief.map(m => m.from))].join(', ')
      out.messages = brief.slice(-SHOWN)
      if (messages.length > SHOWN) out.messagesNotShown = messages.length - SHOWN
    } catch (e) {
      if (!(e instanceof SlackError) || ['TOKEN_EXPIRED', 'BLOCKED'].includes(e.kind)) throw e
      out.note = `Its text could not be read (${e.kind}: ${e.message}). The item itself is unread`
    }
    if (item.reaction) {
      out.from = await this.name(item.reaction.user)
      out.reaction = item.reaction.name
    }
    return out
  }

  async activity(): Promise<Json> {
    const { counts, rows, warnings, duplicates } = await unread(this.api)
    const found = [...rows.values()].sort((a, b) => a.feed_ts - b.feed_ts)
    const items: Json[] = []
    for (const row of found) items.push(await this.describe(row, items.length >= found.length - DESCRIBED))
    for (const [kind, n] of Object.entries(counts)) {
      const mine = items.filter(i => i.type === kind)
      // Slack may count a bundle once or by the number of messages.
      if (mine.length && n !== mine.length && n !== mine.reduce((a, i) => a + (i.unreadMessages || 1), 0))
        warnings.push(`${kind}: the badge counts ${n}, the list has ${mine.length}. ${n > mine.length ? 'Some are missing' : 'Some may be read already'}. Check Slack`)
    }
    return {
      badge: badge(counts), byType: Object.fromEntries(Object.entries(counts).filter(([, n]) => n)),
      warnings, ...(duplicates && { duplicatesMerged: duplicates }),
      ...(found.length > DESCRIBED && { withoutText: found.length - DESCRIBED }), items,
    }
  }
}
