// Files of a draft. The approved bytes are pinned by hash, and nothing is visible in Slack before the last step.
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { HOME, redact, type Json } from './core.ts'
import { SlackError } from './slack_base.ts'
import type { Slack } from './slack_client.ts'

export type DraftFile = { path: string, name: string, size: number, sha256: string }
type Loaded = DraftFile & { data: Buffer }

const MOST = 100 * 1024 * 1024
export const MAX_FILES = 10
const TRIES = 3

async function load(given: string): Promise<Loaded> {
  const path = resolve(given.startsWith('~/') ? join(HOME, given.slice(2)) : given)
  const name = basename(path)
  const misuse = (detail: string, fix: string) => new SlackError('USAGE', detail, undefined, fix)
  let data: Buffer
  try {
    // Nonblocking, so a pipe cannot hang the command before the file check.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile()) throw misuse(`${name} is not a regular file`, 'Give the path of a file. Zip a folder first.')
      if (!info.size) throw misuse(`${name} is empty`, 'Check that it was saved completely.')
      if (info.size > MOST) throw misuse(`${name} is over ${MOST / 1024 / 1024} MB`, 'Share a link to it instead.')
      data = await file.readFile()
    } finally { await file.close() }
  } catch (e) {
    if (e instanceof SlackError) throw e
    throw misuse(`Cannot read the file ${name}`, `Check that ${path} exists and is readable.`)
  }
  let text = ''
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(data) } catch { /* Binary. Only text can be checked. */ }
  if (redact(text) !== text)
    throw misuse(`${name} seems to contain a credential`, 'Remove it from the file, or let the user share the file in Slack.')
  return { path, name, size: data.length, sha256: createHash('sha256').update(data).digest('hex'), data }
}

export async function describeFiles(paths: string[]): Promise<DraftFile[]> {
  if (paths.length > MAX_FILES) throw new SlackError('USAGE', `A message can have up to ${MAX_FILES} files`)
  const files: DraftFile[] = []
  for (const path of paths) {
    const { data: _, ...file } = await load(path)
    if (files.some(f => f.path === file.path)) throw new SlackError('USAGE', `${file.name} is given twice`)
    files.push(file)
  }
  return files
}

/** The bytes the user approved, or an error when a file was edited, moved or deleted since. */
export async function approvedFiles(files: DraftFile[], id: string): Promise<Loaded[]> {
  const out: Loaded[] = []
  for (const f of files) {
    const now = await load(f.path)
    if (now.sha256 !== f.sha256)
      throw new SlackError('USAGE', `${f.name} changed since the draft`, undefined,
        `Nothing was posted. Run slack draft ${id} --file with every file of the message to take the current content, and get fresh approval.`)
    out.push({ ...now, name: f.name })
  }
  return out
}

// An uploaded file belongs to no conversation until it is shared, so every step here can be repeated safely.
async function upload(api: Slack, file: Loaded, wait: number): Promise<string> {
  const method = 'files.getUploadURLExternal'
  for (let attempt = 1; ; attempt++) {
    let why: string
    try {
      const r = await api.call(method, { filename: file.name, length: file.size })
      if (typeof r.file_id !== 'string' || !/^F[A-Z0-9]+$/.test(r.file_id) || !String(r.upload_url).startsWith('https://files.slack.com/'))
        throw new SlackError('API_CHANGED', 'No file ID or upload address', method)
      const sent = await fetch(r.upload_url, {
        method: 'POST', body: new Uint8Array(file.data), redirect: 'error', signal: AbortSignal.timeout(180_000),
      }).catch(() => undefined)
      if (sent?.ok) return r.file_id
      why = sent ? `HTTP ${sent.status}` : 'the connection failed'
    } catch (e) {
      if (!(e instanceof SlackError) || ['TOKEN_EXPIRED', 'BLOCKED', 'BROWSER'].includes(e.kind)) throw e
      why = e.message
      if (e.kind !== 'NETWORK') attempt = TRIES
    }
    if (attempt >= TRIES) throw new SlackError('UPLOAD', `Could not upload ${file.name}: ${why}`, method)
    await pause(attempt * wait)
  }
}

export async function uploadAll(api: Slack, files: Loaded[], wait = 1500): Promise<Json[]> {
  const out: Json[] = []
  for (const f of files) out.push({ id: await upload(api, f, wait), title: f.name })
  return out
}

/** Slack shares files a moment after accepting them and does not return the message. Undefined when it is not there yet. */
export async function sharedMessage(api: Slack, channel: string, thread: string | undefined, ids: string[], wait = 1000): Promise<string | undefined> {
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await pause(wait)
    try {
      const r = await api.call(thread ? 'conversations.replies' : 'conversations.history',
        { channel, limit: thread ? 200 : 20, ...(thread && { ts: thread, oldest: (Date.now() / 1000 - 300).toFixed(6) }) })
      const m = (r.messages ?? []).find((x: Json) => x.user === api.me && x.files?.some((f: Json) => ids.includes(f.id)))
      if (/^\d{10}\.\d{6}$/.test(m?.ts ?? '')) return m.ts
    } catch (e) {
      // The files are already shared. A failed look cannot turn that into a failed send.
      if (!(e instanceof SlackError)) throw e
    }
  }
}
