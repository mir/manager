// What every Slack module shares. It imports no other Slack module.
import { join } from 'node:path'
import { HOME, ToolError } from './core.ts'
import { CONFIG_FILE, fileProblem, section } from './settings.ts'

const team = section('slack')?.team
export const TEAM = typeof team === 'string' && /^[TE][A-Z0-9]+$/.test(team) ? team : 'T00000000'

/** Stop before calling Slack when the workspace is unknown. */
export function configured(): void {
  if (TEAM !== 'T00000000') return
  const detail = fileProblem ? `Cannot use ${CONFIG_FILE}: ${fileProblem}` : `slack.team is missing or invalid in ${CONFIG_FILE}`
  throw new SlackError('USAGE', detail, undefined,
    'Open Slack in a browser, copy the workspace ID from https://app.slack.com/client/T0123ABCD/... and save {"slack": {"team": "T0123ABCD"}} in that file.',
    'ls ' + CONFIG_FILE)
}
export const STATE = join(HOME, '.local/state/slack-api')
export const EXIT: Record<string, number> = {
  BUG: 1, USAGE: 2, TOKEN_EXPIRED: 11, RATE_LIMITED: 12, NETWORK: 13,
  API_CHANGED: 14, NO_ACCESS: 15, BROWSER: 16, BLOCKED: 17, UPLOAD: 18,
}

export const fixes: Record<string, string> = {
  USAGE: 'See `slack COMMAND --help`.',
  TOKEN_EXPIRED: 'With approval, run `slack setup login --wait --timeout 300` in the background and tell the user a separate Chrome window titled Slack opens for sign-in.',
  RATE_LIMITED: 'Wait as directed before retrying reads. Narrow --since or --limit if it repeats.',
  NETWORK: 'Check the network, VPN and Slack status before retrying reads.',
  API_CHANGED: 'Check the workspace and recent errors in ~/.local/state/slack-api/errors.jsonl. See `slack doctor --help`.',
  NO_ACCESS: 'Check the channel, timestamp or permalink and confirm you can open it in Slack.',
  BROWSER: 'Check the dedicated Chrome profile with `slack setup status`. If stopped, run `slack setup start`.',
  UPLOAD: 'Nothing was posted. The draft and its approval still hold, so repeat the same slack post. If it fails again, make a version without the file (slack draft ID --no-files) or let the user attach it in Slack.',
  BLOCKED: 'Stop. Do not work around the Slack allowlist.',
  BUG: 'Inspect the affected scripts/slack*.ts module and recent errors in ~/.local/state/slack-api/errors.jsonl.',
}

export class SlackError extends ToolError {
  method?: string
  constructor(kind: string, detail: string, method?: string, fix?: string, verify?: string) {
    super(detail, fix ?? fixes[kind] ?? fixes.BUG, kind, verify ?? (
      kind === 'BROWSER' ? 'slack setup status' :
      kind === 'USAGE' || kind === 'BLOCKED' ? 'slack --help' : 'slack doctor'
    ))
    // The CLI stores method names in its diagnostic index.
    this.method = method && /^[a-zA-Z]+\.[a-zA-Z]+$/.test(method) ? method : undefined
  }
}

export function utc(seconds?: number): string {
  return new Date(seconds === undefined ? Date.now() : seconds * 1000).toISOString()
}
