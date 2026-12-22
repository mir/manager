/** Every sign-in at once, through each tool's own status command. It imports nothing from other skills. */
import type { Command, Result } from './cli.ts'
import { CONFIG_FILE, SECTION, WORK, config } from './config.ts'
import { ToolError, line, redact, run, which, type Json } from './core.ts'
import { section } from './settings.ts'
import { slackCommand } from './status.ts'

/** json: the check prints JSON with ok, and its exit code only repeats that, as slack doctor does. */
export type Connection = { check: string[], signIn: string, json?: boolean }

// Checks for the tools the sibling skills use, when installed. Settings add or replace them by name.
function builtIn(): Record<string, Connection> {
  const found: Record<string, Connection> = {}
  // acli signs in to each product separately.
  if (which('acli')) for (const [name, product] of [['Jira', 'jira'], ['Confluence', 'confluence']])
    found[name] = { check: ['acli', product, 'auth', 'status'],
      signIn: `acli ${product} auth login --web in a pane you can answer, then choose the site (atlassian skill, "Signing in to acli")` }
  if (which('glab')) found.GitLab = { check: ['glab', 'auth', 'status'],
    signIn: 'personal access token from the prefilled token page, then pbpaste | glab auth login --hostname HOST --stdin and glab config set host HOST -g (gitlab skill, "Signing in to glab")' }
  if (section('slack')) {
    try { found.Slack = { check: [slackCommand(), 'doctor'], signIn: 'slack setup login --wait --timeout 300 in the background; a separate Chrome window titled Slack opens (slack skill)', json: true } }
    catch { /* Reported by mgr status when Slack is configured but the command is missing. */ }
  }
  return found
}

// The reason a check failed, or nothing when it passed.
async function probe({ check, json }: Connection): Promise<string | undefined> {
  try {
    const out = await run(check[0], check.slice(1), { cwd: WORK, timeout: 30_000, ok: json ? [...Array(256).keys()] : [0] })
    if (!json) return
    let data: Json
    try { data = JSON.parse(out) } catch { return `${check[0]} printed no JSON` }
    if (data.ok !== true) return line(data.error?.detail ?? data.status ?? 'failed', 200)
  } catch (error) {
    if (!(error instanceof ToolError)) throw error
    return error.message
  }
}

async function connect(): Promise<Result> {
  const all = { ...builtIn(), ...config.connections }
  const names = Object.keys(all)
  if (!names.length) return { data: [], text: `Nothing to check. Install acli, glab or the slack skill, or add ${SECTION}.connections to ${CONFIG_FILE}.` }
  const rows = await Promise.all(names.map(async name => {
    const { check, signIn } = all[name]
    const problem = await probe(all[name])
    return { name, ok: !problem, check: redact(check.join(' ')), problem, signIn }
  }))
  const text = rows.map(r => r.ok ? `OK       ${r.name}` : `MISSING  ${r.name}: ${r.problem}\n         Sign in: ${r.signIn}`)
  text.push('', 'MCP servers and claude.ai connectors are not checked here. Their tools show whether they are connected;',
    'an unauthorized one has only an authenticate tool. The user signs in to MCP servers with /mcp.')
  const problems = rows.filter(r => !r.ok).map(r =>
    new ToolError(`${r.name} is not signed in`, `Ask the user before signing in. How: ${r.signIn}.`, 'AUTH', r.check))
  return { data: rows, text: text.join('\n'), problems }
}

export const commands: Command[] = [{
  name: 'connect', summary: 'Which sign-ins work: Jira, Confluence, GitLab, Slack and the checks in your settings', run: connect,
  help: `Runs each tool's own status command, such as glab auth status, and says how to sign in to the missing ones.
It changes nothing and opens no browser. Ask the user before any sign-in.
Built in, when installed: acli (Jira and Confluence, each with its own sign-in), glab (GitLab) and the slack skill (Slack).
Add or replace checks under connections in the settings, each a check command and how to sign in:
  "connections": { "GitHub": { "check": ["gh", "auth", "status"], "signIn": "gh auth login --web" } }`,
}]
