// Reads never change a conversation's read position.
import { redact, type Json } from './core.ts'
import { SlackError, utc } from './slack_base.ts'
import { type Slack, rows } from './slack_client.ts'
import { content, isBot } from './slack_content.ts'
import { resolveQuery, unknownNames } from './slack_find.ts'

export const MENTIONS = 'at_user,unjoined_channel_mention,at_user_group,at_channel,at_everyone,keyword'
export const FEED = { limit: 50, mode: 'chrono_v1', archive_only: false, priority_only: false, is_activity_inbox: true }
export const COUNTS = { thread_counts_by_channel: true, org_wide_aware: true, include_all_unreads: true }
const MAX_TEXT = 4000
// --threads expands this many threads. A longer thread shows its root, the matches and its latest replies.
const THREADS = 10, THREAD_MAX = 40, THREAD_TAIL = 15

export type SearchOptions = {
  limit: number, sort?: string, from?: string[], in?: string[], since?: number, humans?: boolean, threads?: boolean,
}

function key(item: Json): string {
  return `${item.channel}-${item.threadTs ?? item.ts}`
}

export function since(value: string): number {
  const relative = /^(\d+)([mhd])$/.exec(value)
  const units: Record<string, number> = { m: 60, h: 3600, d: 86400 }
  const now = Date.now() / 1000
  let at = NaN
  if (relative) at = now - Number(relative[1]) * units[relative[2]]
  else if (/^\d{10}(\.\d+)?$/.test(value)) at = Number(value)
  else if (/^\d{4}-\d\d-\d\d(?:[T ].+)?$/.test(value)) {
    const date = value.slice(0, 10)
    if (Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date))
      at = Date.parse(value) / 1000
  }
  if (!Number.isFinite(new Date(at * 1000).getTime()))
    throw new SlackError('USAGE', 'Cannot read --since. Use 30m, 2h, 1d, an ISO time or a Slack timestamp')
  if (at > now) throw new SlackError('USAGE', '--since is in the future')
  return at
}

export function stamp(value: unknown, method: string): number {
  if (typeof value !== 'string' || !/^\d{10}(\.\d+)?$/.test(value))
    throw new SlackError('API_CHANGED', 'A timestamp field is missing or has a new format', method)
  return Number(value)
}

export function checkLink(ref: string, api: Slack, channel: string): string | null {
  if (!ref.startsWith('https://')) return null
  const { origin, searchParams } = new URL(ref)
  if (origin !== new URL(api.url).origin)
    throw new SlackError('USAGE', 'The link is from another Slack workspace')
  if (searchParams.getAll('cid').some(id => id !== channel))
    throw new SlackError('USAGE', 'The link names two different conversations')
  const threads = searchParams.getAll('thread_ts')
  if (threads.length > 1 || threads.some(ts => !/^\d{10}\.\d{6}$/.test(ts)))
    throw new SlackError('USAGE', 'The link has an ambiguous thread reference')
  return threads[0] ?? null
}

function localTime(seconds: number): string {
  const date = new Date(seconds * 1000)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' ')
}

export class Reader {
  readonly api: Slack
  private names = new Map<string, string>()
  private places = new Map<string, string>()

  constructor(api: Slack) { this.api = api }

  async name(user?: string): Promise<string> {
    if (!user) return 'unknown'
    if (!this.names.has(user)) {
      let name = user
      try {
        const { user: u } = await this.api.call('users.info', { user })
        name = u?.real_name || u?.name || user
      } catch (e) {
        if (!(e instanceof SlackError && e.kind === 'NO_ACCESS')) throw e
      }
      this.names.set(user, name)
    }
    return this.names.get(user)!
  }

  /** Where a conversation is, in words: #name, a DM with someone or a group DM. hint is a channel object Slack already sent. */
  async where(channel: string, hint?: Json): Promise<string> {
    if (!this.places.has(channel)) {
      let c = hint?.is_im !== undefined ? hint : undefined
      if (!c) {
        try { c = (await this.api.call('conversations.info', { channel })).channel }
        catch (e) { if (!(e instanceof SlackError && e.kind === 'NO_ACCESS')) throw e }
      }
      this.places.set(channel, await this.label(channel, c ?? {}))
    }
    return this.places.get(channel)!
  }

  private async label(channel: string, c: Json): Promise<string> {
    if (c.is_im) return c.user === this.api.me ? 'your notes to yourself' : `DM with ${await this.name(c.user)}`
    if (c.is_mpim) {
      const who = String(c.name ?? '').replace(/^mpdm-/, '').replace(/-\d+$/, '').split('--').filter(Boolean)
      return who.length ? `group DM with ${who.map(h => '@' + h).join(', ')}` : 'group DM'
    }
    if (c.name) return `#${c.name}${c.is_private ? ' (private)' : ''}`
    return `conversation ${channel}, not readable`
  }

  /** Slack markup for people and channels, as names. */
  async readable(raw: string): Promise<string> {
    const person = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, place = /<#([CDG][A-Z0-9]+)(?:\|([^>]*))?>/g
    for (const [, id] of raw.matchAll(person)) await this.name(id)
    for (const [, id, label] of raw.matchAll(place)) if (!label) await this.where(id)
    return raw.replace(person, (_, id) => '@' + this.names.get(id))
      .replace(place, (_, id, label) => label ? '#' + label : this.places.get(id)!)
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  }

  async item(m: Json, channel: string, source: string, method: string, hint?: Json): Promise<Json> {
    const seconds = stamp(m.ts, method)
    const text = Array.from(await this.readable(redact(m.text || '')))
    const { attached, files, notShown } = content(m)
    const thread = m.thread_ts
    const link = `${this.api.url.replace(/\/+$/, '')}/archives/${channel}/p${m.ts.replace('.', '')}`
    const reply = Boolean(thread && thread !== m.ts)
    const bot = isBot(m)
    const out: Json = {
      id: `${channel}-${m.ts}`, where: await this.where(channel, hint), time: localTime(seconds),
      from: m.user ? await this.name(m.user) : m.username || m.bot_profile?.name || 'bot', ...(bot && { bot }),
      mine: m.user === this.api.me, text: text.slice(0, MAX_TEXT).join(''),
      ...(text.length > MAX_TEXT && { truncated: true }),
    }
    if (attached.length) out.attached = await Promise.all(attached.map(s => this.readable(redact(s))))
    if (files.length) out.files = files
    if (notShown.length) out.notShown = notShown
    if (reply) out.reply = true
    else if (Number(m.reply_count) > 0) out.replies = Number(m.reply_count)
    return {
      ...out, ...(thread && { threadTs: thread }), sources: [source], channel, ts: m.ts,
      permalink: link + (reply ? `?thread_ts=${thread}&cid=${channel}` : ''),
    }
  }

  // An incomplete list is an error, unless the caller passes incomplete to get the partial list and the reason.
  async pages(method: string, field: string, most: number, params: Json, { stop, incomplete }:
              { stop?: (page: Json[]) => boolean, incomplete?: (why: string) => void } = {}): Promise<Json[]> {
    const out: Json[] = []
    const seen = new Set<string>()
    let cursor = ''
    for (let n = 0; n < most; n++) {
      const r = await this.api.call(method, { ...params, ...(cursor && { cursor }) })
      const page = rows(r, field, method)
      out.push(...page)
      cursor = r.response_metadata?.next_cursor || ''
      if (stop?.(page) || (!cursor && !r.has_more)) return out
      if (!cursor || typeof cursor !== 'string' || seen.has(cursor)) {
        if (incomplete) {
          incomplete(seen.has(cursor) ? 'Slack repeated a page, so the list may be incomplete' : 'more unread items exist, but Slack gave no next page')
          return out
        }
        throw new SlackError('API_CHANGED', 'More results exist, but no usable next_cursor', method)
      }
      seen.add(cursor)
    }
    if (incomplete) {
      incomplete(`more than ${most} pages of unread items. Only the newest are listed`)
      return out
    }
    throw new SlackError('USAGE', `Too much history (over ${most} pages). Use a later --since or read in Slack`, method)
  }

  async feed(types: string, start: number): Promise<Json[]> {
    const method = 'activity.feed'
    const found = await this.pages(method, 'items', 10, { ...FEED, types, unread_only: false },
      { stop: page => page.length > 0 && stamp(page.at(-1)?.feed_ts, method) < start })
    if (!found.length)
      throw new SlackError('API_CHANGED', `The feed returned no rows at all for ${types.split(',')[0]}`, method)
    return found.filter(r => stamp(r.feed_ts, method) >= start)
  }

  async thread(channel: string, ts: string, start = 0): Promise<Json[]> {
    const method = 'conversations.replies'
    const found = await this.pages(method, 'messages', 10, {
      channel, ts, limit: 200, ...(start && { oldest: start.toFixed(6) }),
    })
    if (!start && !found.length)
      throw new SlackError('API_CHANGED', 'The thread returned no messages, not even its first', method)
    return found.filter(m => stamp(m.ts, method) >= start)
  }

  async one(channel: string, ts: string, thread?: string, tryReply = false): Promise<Json> {
    const method = thread ? 'conversations.replies' : 'conversations.history'
    const result = await this.api.call(method, {
      channel, ...(thread && { ts: thread }), oldest: ts, latest: ts, inclusive: true, limit: 2,
    })
    let m = rows(result, 'messages', method).find(m => m.ts === ts)
    // Reactions can point into a thread without giving its root.
    if (!m && !thread && tryReply) {
      const reply = await this.api.call('conversations.replies', { channel, ts, limit: 2 })
      m = rows(reply, 'messages', 'conversations.replies').find(m => m.ts === ts)
    }
    if (!m) throw new SlackError('NO_ACCESS', 'Message was deleted or is not readable', method)
    return m
  }

  async inbox(start: number, exclude: string[] = []): Promise<Json> {
    const found = new Map<string, Json>()
    const warnings: string[] = [], covered: string[] = []
    const add = async (m: Json, channel: string, source: string, method: string) => {
      const i = await this.item(m, channel, source, method)
      const old = found.get(i.id)
      if (!old) found.set(i.id, i)
      else if (!old.sources.includes(source)) old.sources.push(source)
    }
    const guard = async (what: string, read: () => Promise<void>) => {
      try { await read() }
      catch (e) {
        if (!(e instanceof SlackError) || ['TOKEN_EXPIRED', 'BLOCKED'].includes(e.kind)) throw e
        warnings.push(`${what}: ${e.kind} ${e.method || ''} ${e.message}`)
      }
    }
    const dms = async () => {
      const c = await this.api.call('client.counts', COUNTS)
      const every = [...rows(c, 'ims', 'client.counts'), ...rows(c, 'mpims', 'client.counts')]
      if (!every.length) throw new SlackError('API_CHANGED', 'No DMs listed at all', 'client.counts')
      for (const { id, latest } of every) {
        if (!id || !/^\d+(\.\d+)?$/.test(String(latest)))
          throw new SlackError('API_CHANGED', 'DM entries lack an ID or latest timestamp', 'client.counts')
        if (exclude.includes(id) || Number(latest) < start) continue
        await guard(`dms ${id}`, async () => {
          const method = 'conversations.history'
          const page = await this.pages(method, 'messages', 10, { channel: id, oldest: start.toFixed(6), limit: 100 })
          for (const m of page) await add(m, id, 'dm', method)
        })
      }
    }
    const mentions = async () => {
      for (const { item } of await this.feed(MENTIONS, start)) {
        const x = item?.message
        if (!x?.channel || !x.ts || !item.type)
          throw new SlackError('API_CHANGED', 'Mention has no message reference or type', 'activity.feed')
        if (exclude.includes(x.channel)) continue
        await guard(`mentions ${x.channel}-${x.ts}`, async () => {
          const m = await this.one(x.channel, x.ts, x.thread_ts)
          await add(m, x.channel, item.type, x.thread_ts ? 'conversations.replies' : 'conversations.history')
        })
      }
    }
    const threads = async () => {
      for (const { item } of await this.feed('thread_v2', start)) {
        const t = item?.bundle_info?.payload?.thread_entry
        if (!t?.channel_id || !t.thread_ts)
          throw new SlackError('API_CHANGED', 'Thread entry has no channel or timestamp', 'activity.feed')
        if (exclude.includes(t.channel_id)) continue
        await guard(`threads ${t.channel_id}-${t.thread_ts}`, async () => {
          for (const m of await this.thread(t.channel_id, t.thread_ts, start))
            await add(m, t.channel_id, 'thread', 'conversations.replies')
        })
      }
    }
    for (const [source, read] of Object.entries({ dms, mentions, threads })) {
      const before = warnings.length
      await guard(source, read)
      if (warnings.length === before) covered.push(source)
    }
    return { since: utc(start), covered, warnings, items: [...found.values()].sort((a, b) => a.ts - b.ts) }
  }

  async search(query: string, o: SearchOptions): Promise<Json> {
    const method = 'search.messages'
    const quote = (v: string) => /\s/.test(v) ? `"${v.replace(/"/g, '')}"` : v
    const asked = [query, ...(o.from ?? []).map(v => 'from:' + quote(v)), ...(o.in ?? []).map(v => 'in:' + quote(v))]
    // Slack's after: is a whole day and excludes it, so ask from the day before and cut at the exact time.
    if (o.since !== undefined) asked.push('after:' + localTime(o.since - 86400).slice(0, 10))
    const full = asked.filter(Boolean).join(' ')
    const { query: sent, resolved, unknown } = await resolveQuery(this.api, full)
    const sort = o.sort === 'relevance' ? { sort: 'score' } : { sort: 'timestamp', sort_dir: 'desc' }
    const r = await this.api.call(method, { query: sent, count: o.limit, ...sort })
    const hits: Json[] = []
    let early = 0, bots = 0
    for (const m of rows(r, 'messages.matches', method)) {
      if (!m.channel?.id) throw new SlackError('API_CHANGED', 'Search result has no channel ID', method)
      if (o.since !== undefined && stamp(m.ts, method) < o.since) { early++; continue }
      if (o.humans && isBot(m)) { bots++; continue }
      // Search results name their thread only in the permalink.
      const thread = /[?&]thread_ts=(\d{10}\.\d{6})/.exec(m.permalink ?? '')?.[1]
      const item = await this.item({ ...m, thread_ts: m.thread_ts ?? thread }, m.channel.id, 'search', method, m.channel)
      hits.push({ ...item, permalink: m.permalink || item.permalink })
    }
    const total = r.messages.total ?? null
    if (!hits.length && !early && !bots && total > 0) throw new SlackError('API_CHANGED', 'Missing search matches', method)
    const out: Json = {
      query: full, ...(sent !== full && { sent }),
      ...(Object.keys(resolved).length && { resolved }), sort: o.sort ?? 'newest', total,
      ...(early && { olderThanSince: early }), ...(bots && { botMessagesHidden: bots }),
    }
    if (!hits.length && !early && !bots && unknown.length) throw unknownNames(unknown)
    if (unknown.length) out.unknownNames = unknown
    const items = o.threads ? await this.threads(hits) : hits
    if (o.threads) out.threadsNotExpanded = Math.max(0, new Set(hits.map(key)).size - THREADS)
    if (!items.length) out.note = early || bots
      ? `Slack found ${early + bots} match(es), but --since or --humans left them all out.`
      : 'Slack found no message for this exact query.' +
        (Object.keys(resolved).length ? ' Every name in it matched a real person or channel: see resolved.' : '') +
        ' Try fewer words, other wording, --sort relevance or a wider --since before concluding nothing was said.'
    return { ...out, items }
  }

  /** Matches grouped by thread, newest match first, each with its conversation around them. */
  private async threads(hits: Json[]): Promise<Json[]> {
    const groups = new Map<string, Json[]>()
    for (const h of hits) groups.set(key(h), [...groups.get(key(h)) ?? [], h])
    const out: Json[] = []
    for (const [, matched] of [...groups].slice(0, THREADS)) {
      const { channel } = matched[0], root = matched[0].threadTs ?? matched[0].ts
      const all = await this.thread(channel, root)
      const ids = new Set(matched.map(h => h.ts))
      const keep = all.length <= THREAD_MAX ? all
        : all.filter((m, i) => i === 0 || ids.has(m.ts) || i >= all.length - THREAD_TAIL)
      const messages: Json[] = []
      for (const m of keep) {
        const item = await this.item(m, channel, 'thread', 'conversations.replies')
        messages.push(ids.has(m.ts) ? { ...item, match: true } : item)
      }
      out.push({
        id: `${channel}-${root}`, where: messages[0]?.where, permalink: messages[0]?.permalink,
        matches: matched.length, size: all.length,
        ...(all.length > keep.length && { messagesNotShown: all.length - keep.length }), messages,
      })
    }
    return out
  }

  async wholeThread(channel: string, ts: string): Promise<Json> {
    const items: Json[] = []
    for (const m of await this.thread(channel, ts))
      items.push(await this.item(m, channel, 'thread', 'conversations.replies'))
    return { items }
  }

  async history(channel: string, limit: number, start?: number): Promise<Json> {
    const method = 'conversations.history'
    const page = await this.api.call(method, { channel, limit, ...(start && { oldest: start.toFixed(6) }) })
    const items: Json[] = []
    for (const m of rows(page, 'messages', method).toReversed())
      items.push(await this.item(m, channel, 'history', method))
    const more = Boolean(page.has_more || page.response_metadata?.next_cursor)
    if (!items.length && more) throw new SlackError('API_CHANGED', 'Empty history page with more results', method)
    return { more, items }
  }
}
