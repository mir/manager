import { closeSync, constants, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import type { Json } from './core.ts'
import { Activity, badge, place, unread, unmarkable } from './slack_activity.ts'
import { STATE, SlackError } from './slack_base.ts'
import { Slack, message } from './slack_client.ts'
import { previewCode, readCursor, signature } from './slack_marks.ts'
import { checkLink } from './slack_read.ts'

const MOST = 20
type Places = Map<string, string | null>
type Entries = Map<string, Json>
type Plan = { chosen: Entries, before: Entries, places: Places, preview: Json, code?: string }
type Attempts = Map<string, 'sent' | 'already read' | 'changed'>

// Permit batches only after verifying a single mark of each type in Slack.
function proven(dir: string): Set<string> {
  try {
    const known = JSON.parse(readFileSync(join(dir, 'activity-marked.json'), 'utf8'))
    if (Array.isArray(known) && known.every(t => typeof t === 'string')) return new Set(known)
  } catch { /* Missing or unreadable state keeps the single-item restriction. */ }
  return new Set()
}

function prove(dir: string, kinds: string[]): void {
  const known = proven(dir)
  if (kinds.every(t => known.has(t))) return
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const flag = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW
  const fd = openSync(join(dir, 'activity-marked.json'), flag, 0o600)
  try { writeFileSync(fd, JSON.stringify([...new Set([...known, ...kinds])].sort())) }
  finally { closeSync(fd) }
}

function activityKey(ref: string, found: Entries, api: Slack): string {
  if (!/^(https:\/\/|[CDG][A-Z0-9]+-)/.test(ref)) {
    if (!found.has(ref))
      throw new SlackError('USAGE', `${ref} is already read or not an exact ID. Nothing was marked. Run mgr slack activity`)
    return ref
  }
  const [channel, ts] = message(ref)
  const thread = checkLink(ref, api, channel) || ts
  const fits: string[] = []
  for (const [key, row] of found) {
    const p = place(row.item)
    if (p.channel === channel && (p.ts === ts || (row.item.type === 'thread_v2' && p.thread === thread)))
      fits.push(key)
  }
  if (fits.length !== 1) throw new SlackError('USAGE', fits.length
    ? `Several unread Activity items match. Nothing was marked. Ask which one to use from ${fits.sort().join(' ')}`
    : 'No unread Activity item points to this message. Nothing was marked. Run mgr slack activity')
  return fits[0]
}

async function position(api: Slack, channel: string): Promise<string | null> {
  try { return (await readCursor(api, channel))[0] }
  catch (e) {
    if (e instanceof SlackError && ['API_CHANGED', 'NO_ACCESS'].includes(e.kind)) return null
    throw e
  }
}

async function complete(api: Slack) {
  const now = await unread(api)
  if (now.warnings.length)
    throw new SlackError('API_CHANGED', `The unread list is incomplete. ${now.warnings[0]}`, 'activity.feed')
  return now
}

async function activityPlan(refs: string[], api: Slack, dir: string): Promise<Plan> {
  const { rows: before, counts } = await complete(api)
  const reader = new Activity(api)
  const keys = refs.map(ref => activityKey(ref, before, api))
  if (new Set(keys).size !== keys.length)
    throw new SlackError('USAGE', 'The same item is named twice. Nothing was marked')
  const chosen = new Map(keys.map(k => [k, before.get(k)!]))
  const selected: Json[] = [], problems: string[] = [], signed: [string, ...unknown[]][] = []
  const places: Places = new Map()
  for (const [key, row] of chosen) {
    const p = place(row.item), why = unmarkable(row), covers: Json[] = []
    const item = await reader.describe(row, true, covers)
    selected.push(item)
    if (why || item.note) {
      problems.push(`${key}: ${why || item.note + '. Its scope is unknown'}`)
      continue
    }
    const { channel, thread } = p
    places.set(channel, await position(api, channel))
    const others: [string, string][] = []
    for (const [k, other] of before) {
      const q = place(other.item)
      if (!chosen.has(k) && q.channel === channel && (q.thread === thread || q.ts === thread))
        others.push([k, other.feed_ts])
    }
    if (others.length) item.sameThreadNotSelected = others.sort(([a], [b]) => a.localeCompare(b)).map(([k]) => k)
    if (row.item.type === 'thread_v2' && covers.some(m => Number(m.ts) > Number(p.latest)))
      problems.push(`${key}: a newer reply exists that Activity does not show yet. Preview again in a moment`)
    signed.push([key, row.feed_ts, p, others, covers.map(signature)])
  }
  const known = proven(dir)
  const untested = [...new Set<string>([...chosen.values()].map(r => r.item.type))].filter(t => !known.has(t))
  if (chosen.size > 1 && untested.length)
    problems.push(`First mark and verify one item per type before a batch. Still needed for ${untested.sort().join(', ')}`)
  const code = problems.length ? undefined : previewCode(api, signed.sort(([a], [b]) => a.localeCompare(b)))
  const n = chosen.size, rest = before.size - n
  const preview = {
    marked: false, selected, badge: badge(counts),
    scope: `Marks ${n === 1 ? 'this Activity item' : 'these ' + n + ' Activity items'} read. ${rest} other unread item${rest === 1 ? '' : 's'} excluded.`,
    alsoPossible: 'Slack may advance the thread read position, including a reply arriving at the same time. The channel is not marked. Ask before confirming any extra scope.',
    ...(untested.length && { firstUse: 'This type has not been verified in Slack yet. Tell the user and check the result with them.' }),
    ...(code ? { confirm: `mgr slack mark-activity ${keys.sort().join(' ')} --confirm ${code}` } : { refused: problems }),
  }
  return { chosen, before, places, preview, code }
}

export async function markActivity(refs: string[], confirm?: string,
    api = new Slack(confirm ? ['activity.markRead'] : []), dir = STATE): Promise<Json> {
  if (!refs.length || refs.length > MOST) throw new SlackError('USAGE', `Name 1 to ${MOST} items`)
  for (const ref of refs) {
    if (/^(https?:|[A-Z])/.test(ref)) message(ref)
    else if (!/^[a-z][a-z0-9_]*[-.][A-Za-z0-9.-]*\d$/.test(ref))
      throw new SlackError('USAGE', 'Use the exact Activity ID from mgr slack activity')
  }
  const plan = await activityPlan(refs, await api.init(), dir)
  if (!confirm) return plan.preview
  if (!plan.code) throw new SlackError('USAGE', `Nothing was marked. ${plan.preview.refused[0]}`)
  if (confirm !== plan.code)
    throw new SlackError('USAGE', 'The code does not match these items or their replies. Nothing was marked. Preview again and get fresh approval')

  const state: Attempts = new Map(), sent: string[] = []
  let failed: SlackError | undefined
  for (const [key, row] of plan.chosen) {
    try {
      // Recheck immediately before each write. Stop the batch at the first change or failure.
      const current = (await complete(api)).rows.get(key)
      if (!current) state.set(key, 'already read')
      else if (current.feed_ts !== row.feed_ts || !isDeepStrictEqual(current.item, row.item)) {
        state.set(key, 'changed')
        break
      } else {
        state.set(key, 'sent')
        sent.push(key)
        await api.call('activity.markRead', { type: row.item.type, key, feed_ts: row.feed_ts })
      }
    } catch (e) {
      if (!(e instanceof SlackError)) throw e
      failed = e
      break
    }
  }
  if (!sent.length && failed) throw new SlackError(failed.kind, `Nothing was marked: ${failed.message}`, failed.method)
  return activityResult(api, dir, plan, state, sent, failed)
}

async function activityResult(api: Slack, dir: string, { chosen, before, places }: Plan,
    state: Attempts, sent: string[], failed?: SlackError): Promise<Json> {
  let after: Awaited<ReturnType<typeof unread>>
  try {
    after = await unread(api)
    if (sent.some(k => after.rows.has(k)) || after.warnings.length) {
      await pause(1500)
      after = await complete(api)
    }
  } catch (e) {
    if (!sent.length || !(e instanceof SlackError)) throw e
    throw new SlackError((failed || e).kind,
      `UNKNOWN whether marked (${sent.join(' ')}). ${failed ? 'Request failed (' + failed.message + '). ' : ''}Check failed (${e.message}). Run mgr slack activity`,
      'activity.markRead')
  }
  const results: Json[] = [], warnings: string[] = []
  const reader = new Activity(api)
  for (const [key, row] of chosen) {
    const now = after.rows.get(key), was = state.get(key)
    const out: Json = { id: key, marked: was === 'sent' && !now }
    if (was === 'already read') out.alreadyRead = true
    else if (was === 'changed') out.detail = 'Skipped because it changed right before the write'
    else if (!was) out.detail = 'Skipped because an earlier step stopped'
    else if (now) out.detail = now.feed_ts > row.feed_ts
      ? 'A new reply arrived meanwhile and it is unread' : 'Slack still shows it as unread'
    if (out.detail) warnings.push(`${key}: ${out.detail}${failed && was !== 'changed' ? ' (' + failed.message + ')' : ''}`)
    if (out.marked && row.item.type === 'thread_v2') {
      const p = place(row.item)
      try {
        const [, replies] = await reader.replies(p.channel, p.thread, p.latest)
        const late = replies.filter(m => Number(m.ts) > Number(p.latest))
        if (late.length) {
          out.newerRepliesMaybeRead = late.map(m => `${p.channel}-${m.ts}`)
          warnings.push(`${key}: a reply came during the mark and may be read now too. Tell the user`)
        }
      } catch (e) {
        if (!(e instanceof SlackError)) throw e
        warnings.push(`${key}: marked, but could not check for concurrent replies (${e.kind})`)
      }
    }
    results.push(out)
  }
  const marked = results.filter(r => r.marked)
  if (failed && !marked.length && chosen.size === 1)
    throw new SlackError(failed.kind, `Not marked: ${failed.message}`, 'activity.markRead')
  if (marked.length) {
    try { prove(dir, marked.map(r => chosen.get(r.id)!.item.type)) }
    catch { warnings.push('Could not save verified Activity types. Check permissions on ~/.local/state/slack-api') }
  }
  const gone = [...before.keys()].filter(k => !chosen.has(k) && !after.rows.has(k)).sort()
  const moved: string[] = []
  for (const [channel, at] of places) {
    try {
      if (at && await position(api, channel) !== at) moved.push(channel)
    } catch (e) {
      if (!(e instanceof SlackError)) throw e
      warnings.push(`${channel}: could not check whether its read position moved (${e.kind})`)
    }
  }
  return {
    marked: marked.length === chosen.size, verified: true, results, badge: badge(after.counts),
    stillUnread: after.rows.size, warnings,
    ...(failed && marked.length === chosen.size && { note: 'A request reported an error, but its item is read now.' }),
    ...(gone.length && { alsoNoLongerUnread: gone, alsoNote: 'These unselected items are now read. Tell the user.' }),
    ...(moved.length && { channelPositionMoved: moved, channelNote: 'Tell the user these channel read positions also changed.' }),
  }
}
