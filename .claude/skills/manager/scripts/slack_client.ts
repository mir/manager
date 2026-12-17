// The CLI passes method names and parameters. Only the Slack tab handles authentication.
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { HOME, ToolError } from './core.ts'
import { config } from './settings.ts'

export const TEAM = config.slack?.team ?? 'T00000000'
export const STATE = join(HOME, '.local/state/slack-api')
export type Json = Record<string, any>
export const EXIT: Record<string, number> = {
  BUG: 1, USAGE: 2, TOKEN_EXPIRED: 11, RATE_LIMITED: 12, NETWORK: 13,
  API_CHANGED: 14, NO_ACCESS: 15, BROWSER: 16, BLOCKED: 17,
}

const fixes: Record<string, string> = {
  USAGE: 'See `mgr slack COMMAND --help`.',
  TOKEN_EXPIRED: 'With approval, run `mgr slack setup login`. Sign in yourself in the dedicated Chrome window, then run `mgr slack setup resume`.',
  RATE_LIMITED: 'Wait as directed before retrying reads. Narrow --since or --limit if it repeats.',
  NETWORK: 'Check the network, VPN and Slack status before retrying reads.',
  API_CHANGED: 'Check the workspace and recent errors in ~/.local/state/slack-api/errors.jsonl. See `mgr slack doctor --help`.',
  NO_ACCESS: 'Check the channel, timestamp or permalink and confirm you can open it in Slack.',
  BROWSER: 'Check the dedicated Chrome profile with `mgr slack setup status`. If stopped, run `mgr slack setup start`.',
  BLOCKED: 'Stop. Do not work around the Slack allowlist.',
  BUG: 'Inspect the affected scripts/slack*.ts module and recent errors in ~/.local/state/slack-api/errors.jsonl.',
}

export class SlackError extends ToolError {
  method?: string
  constructor(kind: string, detail: string, method?: string, fix?: string, verify?: string) {
    super(detail, fix ?? fixes[kind] ?? fixes.BUG, kind, verify ?? (
      kind === 'BROWSER' ? 'mgr slack setup status' :
      kind === 'USAGE' || kind === 'BLOCKED' ? 'mgr slack --help' : 'mgr slack doctor'
    ))
    // The CLI stores method names in its diagnostic index.
    this.method = method && /^[a-zA-Z]+\.[a-zA-Z]+$/.test(method) ? method : undefined
  }
}

export function utc(seconds?: number): string {
  return new Date(seconds === undefined ? Date.now() : seconds * 1000).toISOString()
}

const reads = new Set([
  'auth.test', 'activity.feed', 'client.counts', 'conversations.history',
  'conversations.replies', 'conversations.info', 'users.info', 'search.messages',
])
const writes = new Set(['chat.postMessage', 'reactions.add', 'conversations.mark', 'activity.markRead'])
const auth = new Set([
  'invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive',
  'user_removed_from_team', 'invalid_token',
])
const access = new Set([
  'channel_not_found', 'thread_not_found', 'message_not_found', 'user_not_found', 'not_in_channel',
  'missing_scope', 'access_denied', 'no_permission', 'restricted_action', 'team_access_not_granted',
])

function object(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export class Slack {
  me = ''
  url = ''
  #writes: Set<string>

  constructor(allowed: string[] = []) {
    this.#writes = new Set(allowed)
  }

  async init(): Promise<this> {
    if (!this.me) {
      const session = await this.call('auth.test')
      if (session.team_id !== TEAM) {
        throw new SlackError('API_CHANGED', `Expected Slack workspace ${TEAM}`, 'auth.test', fixes.TOKEN_EXPIRED)
      }
      if (typeof session.user_id !== 'string' || !/^[UW][A-Z0-9]+$/.test(session.user_id) ||
          typeof session.url !== 'string' || !/^https:\/\/[\w-]+\.slack\.com\/?$/.test(session.url)) {
        throw new SlackError('API_CHANGED', 'Missing or invalid Slack user ID or workspace URL', 'auth.test')
      }
      this.me = session.user_id
      this.url = session.url
    }
    return this
  }

  async call(method: string, params: Json = {}): Promise<Json> {
    const read = reads.has(method)
    if (!read && !(writes.has(method) && this.#writes.has(method))) {
      throw new SlackError('BLOCKED', 'Method is not on the Slack allowlist', method)
    }
    if (!read && !this.me) await this.init()
    const { callInTab } = await import('./slack_browser.ts')
    // Even a disconnected write might have succeeded. Never replay it or a stale read cursor.
    for (let attempt = 1; ; attempt++) {
      const retry = read && attempt < 3
      let answer: Json
      try {
        answer = await callInTab(method, params, this.me)
      } catch (error) {
        if (!retry || !(error instanceof SlackError) || error.kind !== 'NETWORK') throw error
        await pause(attempt * 1500)
        continue
      }
      const { status, json } = answer
      if (status === 429) {
        const wait = Number.isFinite(answer.retryAfter) && answer.retryAfter > 0 ? answer.retryAfter : 30
        if (!retry || wait > 60) throw new SlackError('RATE_LIMITED', `Slack asks to wait ${wait}s`, method)
        await pause(wait * 1000)
        continue
      }
      if (status >= 500) {
        if (!retry) throw new SlackError('NETWORK', `Slack returned HTTP ${status} after ${attempt} attempt(s)`, method)
        await pause(attempt * 1500)
        continue
      }
      if (status === 401 || status === 403 || answer.redirected) {
        throw new SlackError('TOKEN_EXPIRED', 'Slack rejected the session or redirected to sign-in', method)
      }
      if (!Number.isInteger(status) || !object(json)) {
        throw new SlackError('API_CHANGED', 'Expected a JSON object from Slack', method)
      }
      if (json.ok === true && status >= 200 && status < 300) return json
      // Only a symbolic Slack code can enter diagnostics, never the response text.
      const code = typeof json.error === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(json.error)
        ? json.error : 'unexpected response'
      if (auth.has(code)) throw new SlackError('TOKEN_EXPIRED', code, method)
      if (access.has(code)) throw new SlackError('NO_ACCESS', code, method)
      if (code === 'ratelimited') throw new SlackError('RATE_LIMITED', code, method)
      throw new SlackError('API_CHANGED', `Slack error: ${code}`, method)
    }
  }
}

export function rows(answer: Json, path: string, method: string): Json[] {
  let value: unknown = answer
  for (const key of path.split('.')) value = object(value) ? value[key] : undefined
  if (!Array.isArray(value) || !value.every(object)) {
    throw new SlackError('API_CHANGED', `Expected an array of objects at "${path}"`, method)
  }
  return value
}

// A permalink into a thread identifies both the reply (message) and its parent (target).
export function message(ref: string): [string, string] {
  const id = /^([CDG][A-Z0-9]+)-(\d{10}\.\d{6})$/.exec(ref)
  if (id) return [id[1], id[2]]
  const url = /^https:\/\/[\w-]+\.slack\.com\/archives\/([CDG][A-Z0-9]+)\/p(\d{10})(\d{6})(?:\?.*)?$/.exec(ref)
  if (url) return [url[1], `${url[2]}.${url[3]}`]
  throw new SlackError('USAGE', 'Expected a Slack permalink or CHANNEL-TIMESTAMP')
}

export function target(ref: string): [string, string] {
  const [channel, ts] = message(ref)
  const thread = /(?:^|&)thread_ts=(\d{10}\.\d{6})(?:&|$)/.exec(ref.slice(ref.indexOf('?') + 1))
  return [channel, thread?.[1] ?? ts]
}
