import { closeSync, constants, mkdirSync, openSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Args, Command, Result } from './cli.ts'
import { ToolError, configured, redact } from './core.ts'
import { Activity, unread } from './slack_activity.ts'
import { setup } from './slack_browser.ts'
import { EXIT, type Json, STATE, Slack, SlackError, rows, target, utc } from './slack_client.ts'
import { draft, drafts, post } from './slack_drafts.ts'
import { markActivity } from './slack_mark_activity.ts'
import { markRead, react } from './slack_marks.ts'
import { MENTIONS, Reader, checkLink, since } from './slack_read.ts'

function logFailure(command: string, kind: string, method?: string): void {
  // Persist only a diagnostic index. No message bodies, URLs, arguments or exception text.
  mkdirSync(STATE, { recursive: true, mode: 0o700 })
  const fd = openSync(join(STATE, 'errors.jsonl'),
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try { writeFileSync(fd, JSON.stringify({ at: utc(), command, kind, method }) + '\n') }
  finally { closeSync(fd) }
}

function failure(command: string, cause: unknown): Result {
  const e = cause instanceof ToolError ? cause : new SlackError('BUG', 'Unexpected Slack command failure')
  const method = e instanceof SlackError ? e.method : undefined
  let fix = e.fix.replace('mgr slack COMMAND', 'mgr slack ' + command)
  if (['post', 'react'].includes(command) && !['USAGE', 'BLOCKED'].includes(e.kind))
    fix += command === 'post' ? ' Check the thread for the reply before any retry.' : ' Check the message for the reaction before any retry.'
  try { logFailure(command, e.kind, method) }
  catch { fix += ' Could not write the error log. Check permissions on ~/.local/state/slack-api.' }
  const error = {
    kind: e.kind, detail: redact(e.message), fix: redact(fix), ...(method && { method }),
    ...(e.verify && { verify: redact(e.verify) }),
  }
  return { data: { ok: false, command, status: 'FAILED', error }, text: '', exitCode: EXIT[e.kind] ?? 1 }
}

export function answer(command: string, result: Json): Result {
  const { items, warnings } = result
  const status = warnings?.length ? 'PARTIAL' : Array.isArray(items) && !items.length ? 'EMPTY' : 'OK'
  const out: Json = { ok: true, command, status }
  if (Array.isArray(items)) out.count = items.length
  if (status === 'EMPTY') out.note = command === 'drafts' ? 'No pending drafts in local state.'
    : 'Verified empty. The browser is signed in and the response had the expected shape.'
  if (status === 'PARTIAL')
    out.note = 'INCOMPLETE. Do not report as clear or advance high-water marks for the sources in warnings.'
  const data = JSON.parse(JSON.stringify({ ...out, ...result }, (_, value) => typeof value === 'string' ? redact(value) : value))
  return { data, text: '', exitCode: status === 'PARTIAL' ? 20 : 0 }
}

async function doctor(api: Slack): Promise<Json> {
  const reader = new Reader(api), checks: Json = { token: 'ok' }, warnings: string[] = []
  const probes = {
    mentions: () => reader.feed(MENTIONS, 0x7fffffff),
    threads: () => reader.feed('thread_v2', 0x7fffffff),
    dms: async () => {
      const counts = await api.call('client.counts', { org_wide_aware: true, include_all_unreads: true })
      const used = rows(counts, 'ims', 'client.counts').find(x => x.id && Number(x.latest) > 0)
      if (!used) throw new SlackError('API_CHANGED', 'No DM with a latest timestamp', 'client.counts')
      const method = 'conversations.history'
      const r = await api.call(method, { channel: used.id, limit: 1 })
      if (!rows(r, 'messages', method).length)
        throw new SlackError('API_CHANGED', 'A DM with messages returned none', method)
    },
    search: () => reader.search('from:me', 1),
    activity: async () => {
      const now = await unread(api)
      if (now.warnings.length) throw new SlackError('API_CHANGED', now.warnings[0], 'activity.feed')
    },
  }
  for (const [name, probe] of Object.entries(probes)) {
    try {
      await probe()
      checks[name] = 'ok'
    } catch (e) {
      if (!(e instanceof SlackError)) throw e
      checks[name] = `${e.kind}: ${e.message}`
      warnings.push(`${name}: ${e.kind} ${e.message}. ${e.fix}`)
    }
  }
  return { checks, warnings }
}

function limit(flags: Args['flags']): number {
  const value = String(flags.limit ?? '20')
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100)
    throw new SlackError('USAGE', 'Use --limit 1 to 100')
  return Number(value)
}

function code(flags: Args['flags']): string | undefined {
  if (flags.confirm === undefined) return
  const value = String(flags.confirm)
  if (!/^[0-9a-f]{12}$/.test(value)) throw new SlackError('USAGE', 'Expected the 12-character code of a preview')
  return value
}

type SlackCommand = Omit<Command, 'run'> & { run: (args: Args) => Promise<Json> }
function command({ name, run, ...spec }: SlackCommand): Command {
  return {
    ...spec, name: 'slack ' + name,
    async run(args) {
      try {
        configured('slack')
        return answer(name, await run(args))
      }
      catch (e) { return failure(name, e) }
    },
  }
}

const MESSAGE = 'MESSAGE is a Slack permalink or a CHANNEL-TIMESTAMP item ID.'
const APPROVAL = 'Get explicit user approval in this chat for this exact action and scope before writing.'
const LIMIT = '--limit accepts 1 to 100 and defaults to 20.'
const WINDOW = '--since accepts 30m, 2h, 1d, an ISO time or a Slack timestamp.'
const CONFIRM = 'Preview first. Only after approval repeat with --confirm CODE from the preview.'

export const commands: Command[] = [
  command({
    name: 'setup', usage: '[status|login|resume|start]', max: 1,
    summary: 'Check the dedicated Slack Chrome profile or manage sign-in',
    help: `status (default) checks the dedicated profile without starting Chrome.
Only after explicit consent, run mgr slack setup login to open a visible Chrome window.
The user signs in there. Never ask for credentials, cookies or tokens.
After the user confirms sign-in, run mgr slack setup resume to return to headless mode.
Use mgr slack setup start if the signed-in profile stopped. Verify with mgr slack doctor.`,
    run: ({ positionals: [action = 'status'] }) => setup(action),
  }),
  command({
    name: 'activity', summary: 'Everything unread in the Activity tab now',
    help: `Includes older unread items. Only EMPTY means Activity is clear.
Slack excludes some channel, DM and app messages from Activity.
badge sums the byType counters. One item can bundle several messages.
Only the last five are shown for each of the newest 40 items. Mentions in one thread can be separate items.
An item with a note is still unread even if its text is unavailable.`,
    run: async () => new Activity(await new Slack().init()).activity(),
  }),
  command({
    name: 'search', usage: 'QUERY', min: 1, max: 1, options: { limit: 'string' },
    summary: 'Search messages, newest first',
    help: `Quote the Slack search query. ${LIMIT}\n  mgr slack search 'from:@ann in:#analytics rate limit'`,
    run: async ({ positionals: [query], flags }) => {
      const count = limit(flags)
      return new Reader(await new Slack().init()).search(query, count)
    },
  }),
  command({
    name: 'thread', usage: 'MESSAGE', min: 1, max: 1, summary: 'Read one thread', help: MESSAGE,
    run: async ({ positionals: [ref] }) => {
      const [channel, ts] = target(ref)
      const api = await new Slack().init()
      checkLink(ref, api, channel)
      return new Reader(api).wholeThread(channel, ts)
    },
  }),
  command({
    name: 'inbox', hidden: true, options: { since: 'string', exclude: 'many' },
    summary: 'New DMs, mentions and thread replies within a time window, read or unread',
    help: `${WINDOW} Defaults to 30m. Repeat --exclude CHANNEL to omit conversations.
Only sources in covered were fully checked. Ordinary channel posts outside mentions
and followed threads are missing. Use mgr slack history for a channel or mgr slack
activity for older unread items.`,
    run: async ({ flags }) => {
      const start = since(String(flags.since ?? '30m'))
      return new Reader(await new Slack().init()).inbox(start, flags.exclude as string[] | undefined)
    },
  }),
  command({
    name: 'history', usage: 'CHANNEL', min: 1, max: 1, hidden: true, options: { limit: 'string', since: 'string' },
    summary: 'Latest messages of one channel or DM', help: `Use the conversation ID. ${LIMIT}\n${WINDOW}`,
    run: async ({ positionals: [channel], flags }) => {
      if (!/^[CDG][A-Z0-9]+$/.test(channel)) throw new SlackError('USAGE', 'Expected a channel or DM ID, such as C0123')
      const count = limit(flags), start = flags.since === undefined ? undefined : since(String(flags.since))
      return new Reader(await new Slack().init()).history(channel, count, start)
    },
  }),
  command({
    name: 'draft', usage: 'MESSAGE TEXT_FILE', min: 2, max: 2, summary: 'Save a reply locally for approval without sending it',
    help: `${MESSAGE} Use the thread, or a draft ID for its next version.
TEXT_FILE contains the reply. Show the user the exact saved text, draft ID and version.`,
    run: ({ positionals: [ref, file] }) => draft(ref, file),
  }),
  command({
    name: 'drafts', hidden: true, summary: 'List local drafts awaiting approval', run: () => drafts(),
  }),
  command({
    name: 'post', usage: 'DRAFT_ID', min: 1, max: 1, options: { confirm: 'string' },
    summary: 'Send an approved draft with --confirm VERSION',
    help: `${APPROVAL} Use mgr slack drafts to find the ID, such as D12.
Pass --confirm VERSION for the exact text and version the user approved.
New replies from others invalidate approval. Check the thread before retrying an uncertain send.`,
    run: ({ positionals: [id], flags }) => post(id, String(flags.confirm ?? '')),
  }),
  command({
    name: 'react', usage: 'MESSAGE EMOJI', min: 2, max: 2, hidden: true, summary: 'Add one approved reaction',
    help: `${APPROVAL}\n${MESSAGE} Use an emoji name without colons, such as eyes.`,
    run: ({ positionals: [ref, emoji] }) => react(ref, emoji),
  }),
  command({
    name: 'mark-read', usage: 'MESSAGE', min: 1, max: 1, hidden: true, options: { confirm: 'string' },
    summary: 'Mark a conversation read up to a message',
    help: `${APPROVAL}\n${CONFIRM}\n${MESSAGE}
Use a DM or top-level channel message from inbox or search. Earlier unread messages
become read too. Newer ones stay unread. For thread replies use mgr slack mark-activity.
Never substitute the parent message.`,
    run: async ({ positionals: [ref], flags }) => markRead(ref, code(flags)),
  }),
  command({
    name: 'mark-activity', usage: 'ID [ID ...]', min: 1, max: 20, hidden: true, options: { confirm: 'string' },
    summary: 'Mark named Activity items read',
    help: `${APPROVAL}\n${CONFIRM}
For thread replies and mentions inside threads, give 1 to 20 exact IDs from mgr slack activity
or links matching one item each. Changes to the selection or replies invalidate the preview.
For DMs and top-level channel messages use mgr slack mark-read.`,
    run: async ({ positionals, flags }) => markActivity(positionals, code(flags)),
  }),
  command({
    name: 'doctor', hidden: true, summary: 'Check the signed-in Slack browser and probe read endpoints',
    help: `Use checks and warnings to locate the failing read. Compare repeated failures in
~/.local/state/slack-api/errors.jsonl. Check the profile with mgr slack setup status.
Keep calls inside the signed-in tab. Never expose credentials, raw requests or bodies.
After fixing the affected scripts/slack*.ts module, run the manager checks in SKILL.md
and rerun mgr slack doctor.`,
    run: async () => doctor(await new Slack().init()),
  }),
]
