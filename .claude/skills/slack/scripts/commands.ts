import { closeSync, constants, mkdirSync, openSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Args, Command, Option, Result } from './cli.ts'
import { ToolError, redact, type Json } from './core.ts'
import { Activity, unread } from './slack_activity.ts'
import { setup } from './slack_browser.ts'
import { EXIT, STATE, SlackError, configured, utc } from './slack_base.ts'
import { Slack, rows, target } from './slack_client.ts'
import { draft, drafts, post } from './slack_drafts.ts'
import { conversation, find } from './slack_find.ts'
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
  let fix = e.fix.replace('slack COMMAND', 'slack ' + command)
  if (['post', 'react'].includes(command) && !['USAGE', 'BLOCKED'].includes(e.kind))
    fix += command === 'post' ? ' Check the conversation for the message before any retry.' : ' Check the message for the reaction before any retry.'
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
    search: () => reader.search('from:me', { limit: 1 }),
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

function code(flags: Args['flags']): string | undefined {
  if (flags.confirm === undefined) return
  const value = String(flags.confirm)
  if (!/^[0-9a-f]{12}$/.test(value)) throw new SlackError('USAGE', 'Expected the 12-character code of a preview')
  return value
}

type SlackCommand = Omit<Command, 'run'> & { run: (args: Args) => Promise<Json> }
function command({ name, run, ...spec }: SlackCommand): Command {
  return {
    ...spec, name,
    async run(args) {
      try {
        configured()
        return answer(name, await run(args))
      }
      catch (e) { return failure(name, e) }
    },
  }
}

const MESSAGE = 'MESSAGE is a Slack permalink or a CHANNEL-TIMESTAMP item ID.'
const WHO = `WHO is a person (@handle, full name or user ID) or a channel (#name or ID).
A name must match exactly one person or channel; otherwise the error lists the closest ones. See slack find.`
const APPROVAL = 'Get explicit user approval in this chat for this exact action and scope before writing.'
const LIMIT: Option = { type: 'integer', min: 1, max: 100, default: 20, help: 'Show up to N messages' }
const SINCE: Option = { type: 'string', value: 'TIME', help: 'Start of the window: 30m, 2h, 1d, an ISO time or a Slack timestamp' }
const CODE: Option = { type: 'string', value: 'CODE', help: 'Code from the preview. Without it nothing changes' }
const CONFIRM = 'Preview first. Only after approval repeat with --confirm CODE from the preview.'

export const commands: Command[] = [
  command({
    name: 'setup', usage: '[status|login|wait|resume|start|logout]', max: 1,
    options: {
      timeout: { type: 'integer', min: 10, max: 600, default: 100, value: 'SECONDS', help: 'wait, login --wait: give up after this long. Over 100s, run it in the background' },
      wait: { type: 'boolean', help: 'login: keep watching the window until Slack loads, as slack setup wait does' },
      confirm: { type: 'boolean', help: 'logout: really sign out. Without it, logout only shows what it would do' },
    },
    summary: 'Check the dedicated Slack Chrome profile or manage sign-in',
    help: `status (default) checks the dedicated profile without starting Chrome.
Every answer names a state: signed-in, waiting-in-window, window-closed, signed-out or stopped, and the next step.
Only after explicit consent, run slack setup login --wait --timeout 300 in the background.
If the profile is already signed in it opens no window. Otherwise it opens a separate Chrome window titled Slack
in front (a second Chrome icon in the Dock); tell the user so. The user signs in there and may close it once Slack loads.
Never ask for credentials, cookies or tokens. It ends signed-in, or says the window closed too early or it timed out.
wait watches an open window the same way; resume switches at once after the user confirms sign-in.
start starts the signed-in profile headless when it stopped. Verify with slack doctor.
logout quits the dedicated Chrome and deletes its profile. It previews first; repeat with --confirm after approval.`,
    run: ({ positionals: [action = 'status'], flags }) =>
      setup(action, { timeout: Number(flags.timeout), confirm: flags.confirm === true, wait: flags.wait === true }),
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
    name: 'search', usage: '[QUERY]', max: 1, options: {
      limit: LIMIT,
      from: { type: 'many', value: 'WHO', help: 'Only messages by this person: full name, @handle, user ID or me. Repeat it for more' },
      in: { type: 'many', value: 'WHERE', help: 'Only in this channel (#name or ID) or your DM with this person. Repeat it for more' },
      since: SINCE,
      sort: { type: 'string', choices: ['newest', 'relevance'], default: 'newest', help: 'Newest first, or best matches first' },
      humans: { type: 'boolean', help: 'Leave out messages from bots and apps' },
      threads: { type: 'boolean', help: 'Group matches by thread and show each thread around them. Best for "what was decided about X"' },
    },
    summary: 'Search messages by words, people, channels and time',
    help: `QUERY takes Slack search syntax. Names in from:, to:, in: and with: are checked and turned into IDs,
so a name Slack does not know fails with the closest matches instead of finding nothing.
Quote full names inside the query: from:"Ann Lee". --from and --in take names without quotes.
EMPTY means Slack has no match for this exact query, not that the topic never came up: try other words or --sort relevance.
  slack search 'rate limit' --from 'Ann Lee' --in '#general' --since 7d
  slack search 'release date' --threads --sort relevance
  slack search 'from:"Ann Lee" in:#general rate limit'`,
    run: async ({ positionals: [query = ''], flags }) => {
      const from = flags.from as string[] | undefined, where = flags.in as string[] | undefined
      if (!query.trim() && !from?.length && !where?.length)
        throw new SlackError('USAGE', 'Give words to search for, --from or --in')
      return new Reader(await new Slack().init()).search(query, {
        limit: Number(flags.limit), sort: String(flags.sort), from, in: where,
        since: flags.since === undefined ? undefined : since(String(flags.since)),
        humans: flags.humans === true, threads: flags.threads === true,
      })
    },
  }),
  command({
    name: 'find', usage: 'NAME', min: 1, max: 1, options: { limit: { ...LIMIT, max: 50, default: 10, help: 'Show up to N people and N channels' } },
    summary: 'Find people and channels by name: IDs, handles and titles',
    help: `Start with @ for people only or # for channels only.
  slack find 'Ann Lee'
  slack find '#general'`,
    run: async ({ positionals: [query], flags }) => find(await new Slack().init(), query, Number(flags.limit)),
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
    name: 'inbox', options: {
      since: { ...SINCE, default: '30m' },
      exclude: { type: 'many', value: 'CHANNEL', help: 'Omit a conversation. Repeat it for more' },
    },
    summary: 'New DMs, mentions and thread replies within a time window, read or unread',
    help: `Only sources in covered were fully checked. Ordinary channel posts outside mentions
and followed threads are missing. Use slack history for a channel or slack
activity for older unread items.`,
    run: async ({ flags }) => {
      const start = since(String(flags.since))
      return new Reader(await new Slack().init()).inbox(start, flags.exclude as string[] | undefined)
    },
  }),
  command({
    name: 'history', usage: 'WHO', min: 1, max: 1, options: { limit: LIMIT, since: SINCE },
    summary: 'Latest messages of a channel or of your DM with someone',
    help: `${WHO}
For a person this is your direct message with them; Slack opens it if it was never used.`,
    run: async ({ positionals: [who], flags }) => {
      const start = flags.since === undefined ? undefined : since(String(flags.since))
      const api = await new Slack(['conversations.open']).init()
      const { channel, to } = await conversation(api, who)
      return { channel, to, ...await new Reader(api).history(channel, Number(flags.limit), start) }
    },
  }),
  command({
    name: 'draft', usage: 'MESSAGE|WHO TEXT_FILE', min: 2, max: 2,
    summary: 'Save a thread reply or a new message locally for approval without sending it',
    help: `MESSAGE drafts a reply in its thread. ${MESSAGE}
WHO drafts a new message, not in a thread: a DM to a person or a post in a channel.
${WHO}
A draft ID, such as D12, makes the next version of that draft.
TEXT_FILE contains the text. Show the user the exact saved text, recipient, draft ID and version.
  slack draft 'Ann Lee' thanks.txt
  slack draft '#general' update.txt`,
    run: ({ positionals: [ref, file] }) => draft(ref, file),
  }),
  command({
    name: 'drafts', summary: 'List local drafts awaiting approval', run: () => drafts(),
  }),
  command({
    name: 'post', usage: 'DRAFT_ID', min: 1, max: 1,
    options: { confirm: { type: 'string', value: 'VERSION', help: 'The version whose exact text the user approved' } },
    summary: 'Send an approved draft with --confirm VERSION',
    help: `${APPROVAL} Use slack drafts to find the ID, such as D12.
New messages from others in the thread or conversation invalidate approval.
Check the conversation before retrying an uncertain send.`,
    run: ({ positionals: [id], flags }) => post(id, String(flags.confirm ?? '')),
  }),
  command({
    name: 'react', usage: 'MESSAGE EMOJI', min: 2, max: 2, summary: 'Add one approved reaction',
    help: `${APPROVAL}\n${MESSAGE} Use an emoji name without colons, such as eyes.`,
    run: ({ positionals: [ref, emoji] }) => react(ref, emoji),
  }),
  command({
    name: 'mark-read', usage: 'MESSAGE', min: 1, max: 1, options: { confirm: CODE },
    summary: 'Mark a conversation read up to a message',
    help: `${APPROVAL}\n${CONFIRM}\n${MESSAGE}
Use a DM or top-level channel message from inbox or search. Earlier unread messages
become read too. Newer ones stay unread. For thread replies use slack mark-activity.
Never substitute the parent message.`,
    run: async ({ positionals: [ref], flags }) => markRead(ref, code(flags)),
  }),
  command({
    name: 'mark-activity', usage: 'ID [ID ...]', min: 1, max: 20, options: { confirm: CODE },
    summary: 'Mark named Activity items read',
    help: `${APPROVAL}\n${CONFIRM}
For thread replies and mentions inside threads, give 1 to 20 exact IDs from slack activity
or links matching one item each. Changes to the selection or replies invalidate the preview.
For DMs and top-level channel messages use slack mark-read.`,
    run: async ({ positionals, flags }) => markActivity(positionals, code(flags)),
  }),
  command({
    name: 'doctor', summary: 'Check the signed-in Slack browser and probe read endpoints',
    help: `Use checks and warnings to locate the failing read. Compare repeated failures in
~/.local/state/slack-api/errors.jsonl. Check the profile with slack setup status.
Keep calls inside the signed-in tab. Never expose credentials, raw requests or bodies.
After fixing the affected scripts/slack*.ts module, run npm run check from the repository root
and rerun slack doctor.`,
    run: async () => doctor(await new Slack().init()),
  }),
]
