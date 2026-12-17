import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { HOME, redact } from './core.ts'
import { type Json, Slack, SlackError, TEAM, target, utc } from './slack_client.ts'
import { Reader, checkLink, stamp } from './slack_read.ts'

const STATE = join(HOME, '.local/share/slack-review/state.json')
type State = { pending_drafts: Json[], sent: Json[], next_draft_number: number, seen?: Json }

function localError(detail: string): SlackError {
  return new SlackError('USAGE', detail, undefined,
    'Check ownership, permissions and JSON in ~/.local/share/slack-review/state.json. Preserve existing drafts and sent history.',
    'mgr slack drafts')
}

function save(path: string, state: State): void {
  const temp = path + '.' + randomUUID()
  try {
    writeFileSync(temp, JSON.stringify(state, null, 2), { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
  } catch {
    rmSync(temp, { force: true })
    throw localError('Could not save private draft state')
  }
}

function load(path: string): State {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let state: State
    try {
      if (!fstatSync(fd).isFile()) throw localError('Draft state must be a regular file')
      state = JSON.parse(readFileSync(fd, 'utf8'))
    } finally { closeSync(fd) }
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw localError('Invalid draft state')
    if (!Object.hasOwn(state, 'pending_drafts')) state.pending_drafts = []
    if (!Object.hasOwn(state, 'sent')) state.sent = []
    if (!Array.isArray(state.pending_drafts) || !Array.isArray(state.sent) ||
        state.pending_drafts.some(d => !/^D\d+$/.test(d.id) || !Number.isSafeInteger(d.version) ||
          d.version < 1 || typeof d.text !== 'string' || !d.text.trim() || typeof d.thread !== 'string') ||
        new Set(state.pending_drafts.map(d => d.id)).size !== state.pending_drafts.length)
      throw localError('Invalid draft entries')
    let next = 1
    for (const d of [...state.pending_drafts, ...state.sent])
      if (/^D\d+$/.test(d.id)) next = Math.max(next, Number(d.id.slice(1)) + 1)
    state.next_draft_number = Math.max(state.next_draft_number ?? 1, next)
    if (!Number.isSafeInteger(state.next_draft_number)) throw localError('Invalid draft counter')
    return state
  } catch (e) {
    if (e instanceof SlackError) throw e
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw localError('Cannot read private draft state')
    const empty = { pending_drafts: [], sent: [], next_draft_number: 1 }
    save(path, empty)
    return empty
  }
}

// Serialize local edits with posts, including the stale check. Never race two sends of one approval.
async function locked(path: string, run: (s: State) => Promise<Json>): Promise<Json> {
  const lock = path + '.lock'
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    if (!lstatSync(dirname(path)).isDirectory()) throw localError('Expected a private draft directory')
    closeSync(openSync(lock, 'wx', 0o600))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST')
      throw new SlackError('USAGE', 'A draft operation is in progress or stopped unexpectedly', undefined,
        'Wait for it to finish. If interrupted, check the thread for any send before removing the stale state.json.lock in ~/.local/share/slack-review.')
    throw localError('Cannot open private draft directory')
  }
  try { return await run(load(path)) }
  finally { rmSync(lock, { force: true }) }
}

function pending(state: State, id: string): Json {
  if (!/^D\d+$/.test(id)) throw new SlackError('USAGE', 'Expected a draft ID such as D12')
  if (state.sent.some(d => d.id === id)) throw new SlackError('USAGE', `${id} was already sent`)
  const d = state.pending_drafts.find(d => d.id === id)
  if (!d) throw new SlackError('USAGE', `No pending draft ${id}`)
  return d
}

function checkAccount(api: Slack, d: Json): void {
  // Legacy drafts have neither field. Every newly created or revised draft records both.
  if (('user' in d || 'team' in d) && (d.user !== api.me || d.team !== TEAM))
    throw new SlackError('USAGE', 'This draft belongs to another Slack account', undefined,
      'With approval, run mgr slack setup login and sign in to the original account, then run mgr slack setup resume.')
}

export function drafts(path = STATE): Promise<Json> {
  return locked(path, async state => ({ items: state.pending_drafts }))
}

function checkText(text: string): void {
  if (!text) throw new SlackError('USAGE', 'The text file is empty')
  if (redact(text) !== text)
    throw new SlackError('USAGE', 'The reply appears to contain credentials. Remove them and prepare a fresh draft')
}

export async function draft(ref: string, file: string, api = new Slack(), path = STATE): Promise<Json> {
  let text: string
  try {
    const data = readFileSync(file.startsWith('~/') ? join(HOME, file.slice(2)) : file)
    text = new TextDecoder('utf-8', { fatal: true }).decode(data).trim()
  } catch { throw new SlackError('USAGE', 'Cannot read the reply. Check the file path, permissions and UTF-8 encoding') }
  checkText(text)
  return locked(path, async state => {
    const old = /^D\d+$/.test(ref) ? pending(state, ref) : undefined
    const [channel, ts] = target(old?.thread || ref)
    const reader = new Reader(await api.init())
    if (old) checkAccount(api, old)
    else checkLink(ref, api, channel)
    const thread = await reader.thread(channel, ts)
    const root = thread[0].thread_ts || thread[0].ts
    const key = `${channel}-${root}`
    target(key)
    const same = state.pending_drafts.find(d => d.thread === key)
    if (same && same !== old)
      throw new SlackError('USAGE', `${same.id} already waits for this thread. Use that ID to make its next version`)
    if (old && !same) throw new SlackError('USAGE', 'The thread changed. Reread it before drafting')
    const last = await reader.item(thread.findLast(m => m.user !== api.me) || thread.at(-1)!,
      channel, 'thread', 'conversations.replies')
    const id = old?.id ?? `D${state.next_draft_number++}`, version = old ? old.version + 1 : 1
    const next = {
      id, version, thread: key, thread_seen: thread.at(-1)!.ts, to: last.from, text,
      permalink: last.permalink, user: api.me, team: TEAM,
    }
    state.pending_drafts = [...state.pending_drafts.filter(d => d !== old), next]
    save(path, state)
    return {
      sent: false, draft: next,
      next: `Show the user the exact text, ID and version. Only after explicit approval here for ${id} version ${version}, run mgr slack post ${id} --confirm ${version}`,
    }
  })
}

export async function post(id: string, version: string, api = new Slack(['chat.postMessage']), path = STATE): Promise<Json> {
  if (!/^[1-9]\d*$/.test(version)) throw new SlackError('USAGE', 'Pass --confirm VERSION for the approved version')
  return locked(path, async state => {
    const d = pending(state, id)
    if (String(d.version) !== version) throw new SlackError('USAGE', `Draft ${id} is version ${d.version}. Get fresh approval`)
    checkText(d.text)
    if (!/^[CDG][A-Z0-9]+-\d{10}\.\d{6}$/.test(d.thread)) throw localError('Invalid draft thread')
    const [channel, ts] = target(d.thread)
    checkAccount(await api.init(), d)
    const thread = await new Reader(api).thread(channel, ts)
    if (thread[0].ts !== ts) throw new SlackError('API_CHANGED', 'The draft thread root is missing', 'conversations.replies')
    const seen = Number(d.thread_seen || state.seen?.[d.thread]?.last || 0)
    const newer = thread.filter(m => Number(m.ts) > seen && m.user !== api.me)
    if (!Number.isFinite(seen) || newer.length)
      throw new SlackError('USAGE', 'The thread has changed since the draft. Reread it, revise the draft and get fresh approval')
    if (!isDeepStrictEqual(pending(load(path), id), d))
      throw new SlackError('USAGE', 'Draft changed during the check. Review the current version and get fresh approval')
    const r = await api.call('chat.postMessage', {
      channel, thread_ts: ts, text: d.text, unfurl_links: false, unfurl_media: false,
    })
    stamp(r.ts, 'chat.postMessage')
    const permalink = `${api.url.replace(/\/+$/, '')}/archives/${channel}/p${r.ts.replace('.', '')}?thread_ts=${ts}&cid=${channel}`
    try {
      const current = load(path)
      if (!isDeepStrictEqual(pending(current, id), d)) throw localError('Draft changed during send')
      current.pending_drafts = current.pending_drafts.filter(x => x.id !== id)
      current.sent.push({ id, version: d.version, to: d.to ?? null, thread: d.thread, permalink, ts: r.ts, at: utc() })
      save(path, current)
    } catch {
      throw new SlackError('BUG', `Slack accepted ${id}, but local history could not be updated. Do not retry`, 'chat.postMessage',
        'Verify the reply in Slack and reconcile ~/.local/share/slack-review/state.json before continuing.')
    }
    return { sent: id, to: d.to ?? null, permalink }
  })
}
