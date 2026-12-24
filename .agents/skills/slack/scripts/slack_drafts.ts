import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { HOME, readText, redact, type Json } from './core.ts'
import { SlackError, TEAM, utc } from './slack_base.ts'
import { Slack, message, rows, target } from './slack_client.ts'
import { approvedFiles, describeFiles, sharedMessage, uploadAll, type DraftFile } from './slack_files.ts'
import { ID, conversation } from './slack_find.ts'
import { Reader, checkLink, stamp } from './slack_read.ts'

const STATE = join(HOME, '.local/share/slack-review/state.json')
type State = { pending_drafts: Json[], sent: Json[], next_draft_number: number, seen?: Json }

function localError(detail: string): SlackError {
  return new SlackError('USAGE', detail, undefined,
    'Check ownership, permissions and JSON in ~/.local/share/slack-review/state.json. Preserve existing drafts and sent history.',
    'slack drafts')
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
          d.version < 1 || typeof d.text !== 'string' || !(d.text.trim() || d.files?.length) ||
          (typeof d.thread !== 'string' && !ID.test(d.conversation ?? ''))) ||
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
      'With approval, run slack setup logout, then slack setup login --wait --timeout 300, and sign in to the original account.')
}

export function drafts(path = STATE): Promise<Json> {
  return locked(path, async state => ({ items: state.pending_drafts }))
}

const DRAFT = /^D\d{1,6}$/

function isMessage(ref: string): boolean {
  try { message(ref); return true } catch { return false }
}

export type DraftOptions = {
  /** Paths to attach. A new version without this keeps the files of the version before. */
  files?: string[]
  noFiles?: boolean
  /** Show this many latest messages of the conversation or thread. */
  context?: number
}

type Parts = { text: string, files: DraftFile[] }

// What a new version does not mention stays as it was, so a file can be swapped without repeating the text.
function parts(old: Json | undefined, text: string | undefined, files: DraftFile[] | undefined): Parts {
  const next = { text: text ?? old?.text ?? '', files: files ?? old?.files ?? [] }
  if (!next.text && !next.files.length)
    throw new SlackError('USAGE', 'The draft has neither text nor a file', undefined, 'Give TEXT_FILE, --file PATH or both.')
  return next
}

export async function draft(ref: string, file: string | undefined, options: DraftOptions = {},
                            api = new Slack(['conversations.open']), path = STATE): Promise<Json> {
  if (options.files?.length && options.noFiles) throw new SlackError('USAGE', 'Use either --file or --no-files')
  const text = file === undefined ? undefined : await readText(file, 'message')
  const files = options.files?.length ? await describeFiles(options.files) : options.noFiles ? [] : undefined
  const context = options.context ?? 5
  return locked(path, async state => {
    const old = DRAFT.test(ref) ? pending(state, ref) : undefined
    const what = parts(old, text, files)
    if (old ? old.conversation : !isMessage(ref)) return fresh(state, ref, what, old, context, api, path)
    return reply(state, ref, what, old, context, api, path)
  })
}

// The same end for both kinds of draft: number it, save it and say what to show the user.
function keep(state: State, path: string, old: Json | undefined, where: Json, { text, files }: Parts, api: Slack, recent: Json[], kind = ''): Json {
  const id = old?.id ?? `D${state.next_draft_number++}`, version = old ? old.version + 1 : 1
  const next = { id, version, ...where, text, ...(files.length && { files }), user: api.me, team: TEAM }
  state.pending_drafts = [...state.pending_drafts.filter(d => d !== old), next]
  save(path, state)
  const show = ['text', ...(files.length ? ['file names'] : []), 'recipient', 'ID and version']
  return {
    sent: false, recent, draft: next,
    next: `${kind}Check that the text fits the recent messages: what they already know, their language and tone. ` +
      `Show the user the exact ${show.slice(0, -1).join(', ')}, and ${show.at(-1)}. ` +
      `Only after explicit approval here for ${id} version ${version}, run slack post ${id} --confirm ${version}`,
  }
}

// A new top-level message in a DM or channel.
async function fresh(state: State, ref: string, what: Parts, old: Json | undefined, context: number, api: Slack, path: string): Promise<Json> {
  await api.init()
  if (old) checkAccount(api, old)
  const { channel, to } = old ? { channel: old.conversation as string, to: old.to } : await conversation(api, ref)
  const same = state.pending_drafts.find(d => d.conversation === channel)
  if (same && same !== old)
    throw new SlackError('USAGE', `${same.id} already waits for ${to}. Use that ID to make its next version`)
  const method = 'conversations.history'
  const latest = rows(await api.call(method, { channel, limit: Math.max(1, context) }), 'messages', method)
  const seen = latest.length ? String(stamp(latest[0].ts, method)) : '0'
  const reader = new Reader(api), recent: Json[] = []
  for (const m of latest.slice(0, context).toReversed()) recent.push(await reader.item(m, channel, 'history', method))
  return keep(state, path, old, { conversation: channel, seen, to }, what, api, recent, `A new message to ${to}, not a thread reply. `)
}

async function reply(state: State, ref: string, what: Parts, old: Json | undefined, context: number, api: Slack, path: string): Promise<Json> {
  const [channel, ts] = target(old?.thread || ref)
  const reader = new Reader(await api.init())
  if (old) checkAccount(api, old)
  else checkLink(ref, api, channel)
  const method = 'conversations.replies'
  const thread = await reader.thread(channel, ts)
  const root = thread[0].thread_ts || thread[0].ts
  const key = `${channel}-${root}`
  target(key)
  const same = state.pending_drafts.find(d => d.thread === key)
  if (same && same !== old)
    throw new SlackError('USAGE', `${same.id} already waits for this thread. Use that ID to make its next version`)
  if (old && !same) throw new SlackError('USAGE', 'The thread changed. Reread it before drafting')
  const last = await reader.item(thread.findLast(m => m.user !== api.me) || thread.at(-1)!, channel, 'thread', method)
  const recent: Json[] = []
  for (const m of context ? thread.slice(-context) : []) recent.push(await reader.item(m, channel, 'thread', method))
  return keep(state, path, old,
    { thread: key, thread_seen: thread.at(-1)!.ts, to: last.from, permalink: last.permalink }, what, api, recent)
}

/** Stop when someone wrote since the draft. */
async function checkFresh(d: Json, state: State, channel: string, ts: string | undefined, api: Slack): Promise<void> {
  if (ts) {
    const thread = await new Reader(api).thread(channel, ts)
    if (thread[0].ts !== ts) throw new SlackError('API_CHANGED', 'The draft thread root is missing', 'conversations.replies')
    const seen = Number(d.thread_seen || state.seen?.[d.thread]?.last || 0)
    if (!Number.isFinite(seen) || thread.some(m => Number(m.ts) > seen && m.user !== api.me))
      throw new SlackError('USAGE', 'The thread has changed since the draft. Reread it, revise the draft and get fresh approval')
    return
  }
  const method = 'conversations.history', seen = Number(d.seen)
  const r = await api.call(method, { channel, limit: 100, ...(seen > 0 && { oldest: seen.toFixed(6) }) })
  if (!Number.isFinite(seen) || (r.messages ?? []).some((m: Json) => stamp(m.ts, method) > seen && m.user !== api.me))
    throw new SlackError('USAGE', `${d.to} wrote since the draft. Reread with slack history ${channel}, revise the draft and get fresh approval`)
}

// Text and files become one message. Until files.completeUploadExternal the upload is visible to nobody.
async function share(api: Slack, channel: string, ts: string | undefined, text: string, files: Json[]): Promise<void> {
  const method = 'files.completeUploadExternal'
  try {
    await api.call(method, {
      files: JSON.stringify(files), channel_id: channel, ...(text && { initial_comment: text }), ...(ts && { thread_ts: ts }),
    })
  } catch (e) {
    // A refusal names a Slack error. Anything else, such as a lost connection, may have gone through.
    if (e instanceof SlackError && (['NO_ACCESS', 'RATE_LIMITED'].includes(e.kind) || /^Slack error: (?!unexpected)/.test(e.message)))
      throw new SlackError('UPLOAD', `Slack refused to share the files: ${e.message}`, method)
    throw e
  }
}

export async function post(id: string, version: string,
                           api = new Slack(['chat.postMessage', 'files.getUploadURLExternal', 'files.completeUploadExternal']),
                           path = STATE, wait?: number): Promise<Json> {
  if (!/^[1-9]\d*$/.test(version)) throw new SlackError('USAGE', 'Pass --confirm VERSION for the approved version')
  return locked(path, async state => {
    const d = pending(state, id)
    if (String(d.version) !== version) throw new SlackError('USAGE', `Draft ${id} is version ${d.version}. Get fresh approval`)
    if (redact(d.text) !== d.text)
      throw new SlackError('USAGE', 'The message appears to contain credentials. Remove them and prepare a fresh draft')
    if (!d.conversation && !/^[CDG][A-Z0-9]+-\d{10}\.\d{6}$/.test(d.thread)) throw localError('Invalid draft thread')
    const [channel, thread]: [string, string | undefined] = d.conversation ? [d.conversation, undefined] : target(d.thread)
    const files = await approvedFiles(d.files ?? [], id)
    const unchanged = () => {
      if (!isDeepStrictEqual(pending(load(path), id), d))
        throw new SlackError('USAGE', 'Draft changed during the check. Review the current version and get fresh approval')
    }
    checkAccount(await api.init(), d)
    await checkFresh(d, state, channel, thread, api)
    unchanged()
    let ts: string | undefined
    const method = files.length ? 'files.completeUploadExternal' : 'chat.postMessage'
    if (files.length) {
      const uploaded = await uploadAll(api, files, wait)
      // Uploading takes time, so look again right before the message becomes visible.
      await checkFresh(d, state, channel, thread, api)
      unchanged()
      await share(api, channel, thread, d.text, uploaded)
      ts = await sharedMessage(api, channel, thread, uploaded.map(f => f.id), wait)
    } else {
      const r = await api.call(method, { channel, ...(thread && { thread_ts: thread }), text: d.text, unfurl_links: false, unfurl_media: false })
      stamp(r.ts, method)
      ts = r.ts
    }
    const permalink = ts && `${api.url.replace(/\/+$/, '')}/archives/${channel}/p${ts.replace('.', '')}` +
      (thread ? `?thread_ts=${thread}&cid=${channel}` : '')
    const names = files.map(f => f.name)
    try {
      const current = load(path)
      if (!isDeepStrictEqual(pending(current, id), d)) throw localError('Draft changed during send')
      current.pending_drafts = current.pending_drafts.filter(x => x.id !== id)
      current.sent.push({
        id, version: d.version, to: d.to ?? null, ...(thread ? { thread: d.thread } : { conversation: channel }),
        ...(names.length && { files: names }), permalink: permalink ?? null, ts: ts ?? null, at: utc(),
      })
      save(path, current)
    } catch {
      throw new SlackError('BUG', `Slack accepted ${id}, but local history could not be updated. Do not retry`, method,
        'Verify the message in Slack and reconcile ~/.local/share/slack-review/state.json before continuing.')
    }
    return {
      sent: id, to: d.to ?? null, ...(names.length && { files: names }), permalink: permalink ?? null,
      ...(!permalink && { note: `Slack accepted the message, but it is not visible yet. Do not send it again. Look with slack history ${channel}` }),
    }
  })
}
