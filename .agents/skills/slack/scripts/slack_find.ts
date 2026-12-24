// Find people and channels by name, and turn a person or channel into a conversation ID.
import type { Json } from './core.ts'
import { SlackError } from './slack_base.ts'
import { type Slack, rows } from './slack_client.ts'

export const ID = /^[CDG][A-Z0-9]{2,}$/
const USER = /^[UW][A-Z0-9]{2,}$/

function person(u: Json): Json {
  const p = u.profile ?? {}
  const handle = p.display_name || u.name || ''
  return {
    kind: 'person', id: u.id, name: p.real_name || u.real_name || handle || u.id,
    ...(handle && { handle: '@' + handle }), ...(p.title && { title: p.title }),
    ...(u.deleted && { deactivated: true }), ...(u.is_bot && { bot: true }),
  }
}

function channel(c: Json): Json {
  return {
    kind: 'channel', id: c.id, name: '#' + c.name, private: Boolean(c.is_private), member: Boolean(c.is_member),
    ...(c.is_archived && { archived: true }), ...(Number.isInteger(c.member_count) && { members: c.member_count }),
  }
}

export async function people(api: Slack, query: string, limit: number): Promise<Json[]> {
  const method = 'search.modules.people'
  const r = await api.call(method, { query, module: 'people', count: limit })
  return rows(r, 'items', method).filter(u => USER.test(u.id ?? '')).map(person)
}

export async function channels(api: Slack, query: string, limit: number): Promise<Json[]> {
  const method = 'search.modules.channels'
  const r = await api.call(method, { query, module: 'channels', count: limit })
  return rows(r, 'items', method).filter(c => ID.test(c.id ?? '') && c.name).map(channel)
}

export async function find(api: Slack, query: string, limit: number): Promise<Json> {
  const bare = query.replace(/^[@#]/, '')
  const items = [
    ...query.startsWith('#') ? [] : await people(api, bare, limit),
    ...query.startsWith('@') ? [] : await channels(api, bare, limit),
  ]
  return {
    query, items,
    next: 'slack history, slack draft and slack search --from/--in take these names, handles or IDs.',
  }
}

function pick(query: string, found: Json[], names: (x: Json) => string[], active = true): Json {
  const want = query.toLowerCase()
  const exact = found.filter(x => (!active || (!x.deactivated && !x.archived)) && names(x).some(n => n.toLowerCase() === want))
  if (exact.length === 1) return exact[0]
  const options = (exact.length ? exact : found).slice(0, 5)
    .map(x => `${x.name}${x.handle ? ' ' + x.handle : ''} ${x.id}${exact.length && x.title ? ' (' + x.title + ')' : ''}`).join('; ')
  throw new SlackError('USAGE',
    exact.length ? `Several matches for "${query}": ${options}` :
    options ? `No exact match for "${query}". Closest: ${options}` : `Nobody and no channel matches "${query}"`,
    undefined, 'Pass the exact ID from slack find.', `slack find '${query.replace(/'/g, '')}'`)
}

const personNames = (x: Json) => [x.name, (x.handle ?? '').slice(1)]

/** One person by full name, handle (with or without @) or user ID. */
export async function onePerson(api: Slack, who: string, active = true): Promise<Json> {
  const name = who.trim().replace(/^@/, '')
  if (USER.test(name)) return whoIs(api, name)
  return pick(name, await people(api, name, 20), personNames, active)
}

/** One channel by name (with or without #) or ID. */
export async function oneChannel(api: Slack, name: string, active = true): Promise<Json> {
  const bare = name.trim().replace(/^#/, '')
  return pick(bare, await channels(api, bare, 20), x => [x.name.slice(1)], active)
}

const MODIFIER = /(^|\s)(-?)(from|to|in|with):("[^"]*"|\S+)/g
const SPELLING = 'In search write a full name in quotes, such as from:"Ann Lee", a handle, such as from:@ann, '
  + 'a channel, such as in:#general, or an ID from slack find. Fix the name rather than dropping it.'

/**
 * Slack search silently finds nothing for a name it does not know. Every person and channel in from:, to:, in:
 * and with: becomes its ID. A name the directory does not know, such as a bot, stays as written and lands in unknown:
 * the search reports it if nothing is found.
 */
export async function resolveQuery(api: Slack, query: string): Promise<{ query: string, resolved: Json, unknown: string[] }> {
  const resolved: Json = {}
  const unknown: string[] = []
  const swaps: string[] = []
  for (const [, , , field, raw] of query.matchAll(MODIFIER)) {
    const value = raw.replace(/^"|"$/g, '').trim()
    let swap = raw
    const channel = value.startsWith('#') || ID.test(value) ||
      (field === 'in' && !value.startsWith('@') && !USER.test(value) && !/\s/.test(value))
    try {
      if (!value || value === 'me' || /^<[@#][A-Z0-9]+(\|[^>]*)?>$/.test(value)) { /* already exact */ }
      else if (channel && ID.test(value)) swap = `<#${value}>`
      else if (channel) {
        const c = await oneChannel(api, value, false)
        swap = `<#${c.id}>`
        resolved[`${field}:${raw}`] = c.name
      } else {
        const p = await onePerson(api, value, false)
        swap = `<@${p.id}>`
        resolved[`${field}:${raw}`] = `${p.name}${p.handle ? ' ' + p.handle : ''}`
      }
    } catch (e) {
      if (!(e instanceof SlackError && e.kind === 'USAGE')) throw e
      // A quoted full name Slack cannot read either: send the handle-like form unchanged.
      unknown.push(`${field}:${raw}: ${e.message}`)
    }
    swaps.push(swap)
  }
  let i = 0
  return { query: query.replace(MODIFIER, (_, space, not, field) => `${space}${not}${field}:${swaps[i++]}`), resolved, unknown }
}

/** A search that found nothing while names in it were unknown: say so instead of reporting empty. */
export function unknownNames(unknown: string[]): SlackError {
  return new SlackError('USAGE', `Nothing found, and these names match no person or channel: ${unknown.join(' | ')}`,
    undefined, SPELLING, 'slack find NAME')
}

/** A person (@handle, full name or user ID) or channel (#name or ID) as a conversation ID. Opens the DM if needed. */
export async function conversation(api: Slack, to: string): Promise<{ channel: string, to: string }> {
  const query = to.trim()
  if (ID.test(query)) {
    const method = 'conversations.info'
    const { channel: c } = await api.call(method, { channel: query })
    if (!c?.id) throw new SlackError('API_CHANGED', 'No channel in conversations.info', method)
    if (c.is_im && USER.test(c.user ?? '')) return { channel: c.id, to: (await whoIs(api, c.user)).name }
    return { channel: c.id, to: c.name ? '#' + c.name : c.id }
  }
  let user: Json
  if (USER.test(query)) user = await whoIs(api, query)
  else if (query.startsWith('#')) {
    const name = query.slice(1)
    const c = pick(name, await channels(api, name, 20), x => [x.name.slice(1)])
    return { channel: c.id, to: c.name }
  } else {
    const name = query.replace(/^@/, '')
    user = pick(name, await people(api, name, 20), x => [x.name, (x.handle ?? '').slice(1)])
  }
  const method = 'conversations.open'
  const r = await api.call(method, { users: user.id, return_im: true })
  if (!ID.test(r.channel?.id ?? '')) throw new SlackError('API_CHANGED', 'No DM ID in conversations.open', method)
  return { channel: r.channel.id, to: user.name }
}

async function whoIs(api: Slack, id: string): Promise<Json> {
  const { user } = await api.call('users.info', { user: id })
  if (!user?.id) throw new SlackError('API_CHANGED', 'No user in users.info', 'users.info')
  return person(user)
}

