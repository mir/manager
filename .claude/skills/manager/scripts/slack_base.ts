// What every Slack module shares. It imports no other Slack module.
import { join } from 'node:path'
import { HOME, ToolError } from './core.ts'
import { config } from './settings.ts'

export const TEAM = config.slack?.team ?? 'T00000000'
export const STATE = join(HOME, '.local/state/slack-api')
export const EXIT: Record<string, number> = {
  BUG: 1, USAGE: 2, TOKEN_EXPIRED: 11, RATE_LIMITED: 12, NETWORK: 13,
  API_CHANGED: 14, NO_ACCESS: 15, BROWSER: 16, BLOCKED: 17,
}

export const fixes: Record<string, string> = {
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
