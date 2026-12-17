import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Args, Command, Result } from './cli.ts'
import { WORK, ToolError, redact, requireTool, run } from './core.ts'
import { capture, place, read } from './panes.ts'
import { launch, locked } from './resume.ts'
import { config } from './sessions.ts'

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function usage(message: string, fix: string): never {
  throw new ToolError(message, fix, 'USAGE', 'mgr delegate --help')
}

async function briefing(file: string): Promise<string> {
  const text = await readFile(file, 'utf8').catch(() => usage('Cannot read the brief file', 'Check the path.'))
  const brief = text.trim()
  if (brief.length < 20 || brief.length > 100_000) usage('The brief must have 20 to 100000 characters', 'Write the task and its context.')
  const clean = redact(brief).split('\n')
  if (clean.join('\n') !== brief) {
    const at = brief.split('\n').findIndex((row, i) => row !== clean[i]) + 1
    usage(`The brief seems to contain a credential near line ${at}`, 'Remove it, or reword the line if it is not one.')
  }
  return brief
}

async function folder(project: string): Promise<string> {
  const cwd = join(WORK, project)
  const ok = /^\w[\w.-]*$/.test(project) && (await stat(cwd).catch(() => null))?.isDirectory()
  return ok ? cwd : usage('No such project folder', `PROJECT is a folder name in ${WORK}.`)
}

// The socket belongs to the Claude process, so it stays the same when the manager conversation is cleared.
async function manager(): Promise<string | null> {
  const parents = new Map((await run('ps', ['-axo', 'pid=,ppid='])).split('\n').map(row => {
    const [pid, parent] = row.trim().split(/\s+/).map(Number)
    return [pid, parent]
  }))
  for (let pid = process.pid; pid > 1; pid = parents.get(pid) ?? 0) {
    try {
      const path = JSON.parse(await readFile(join(config('claude'), 'sessions', pid + '.json'), 'utf8')).messagingSocketPath
      if (typeof path === 'string' && /^\/[\w./-]+\.sock$/.test(path) && (await stat(path)).isSocket()) return 'uds:' + path
    } catch { /* Not a Claude process that accepts messages. */ }
  }
  return null
}

function reporting(address: string | null): string {
  const how = address
    ? `Use SendMessage with to: "${address}" (the manager session). If that fails, find the manager session with ListAgents.
If you cannot reach it, leave the report as your final message here. Never type into the manager's pane with rex send,
because that looks like a message from the user.`
    : 'Leave the report as your final message here. The manager reads this pane.'
  return `## Reporting back
Report when you finish, when you are blocked and when you need a decision. ${how}
Put the answer first, then links, what you verified and what you could not verify. Stay under 150 words.
If the user changes the task here, include their words in the report.`
}

async function delegate({ positionals: [project, name, file], flags }: Args): Promise<Result> {
  const agent = String(flags.agent ?? 'claude')
  if (agent !== 'claude' && agent !== 'codex') usage('Unknown agent', 'Use --agent claude or --agent codex.')
  if (!NAME.test(name) || name.length > 40) usage('Invalid NAME', 'Use lowercase words with dashes, up to 40 characters.')
  const cwd = await folder(project)
  const brief = await briefing(file)
  requireTool(agent)
  const address = agent === 'claude' ? await manager() : null
  const prompt = `# Delegated task: ${name}\n\n${brief}\n\n${reporting(address)}`
  const id = randomUUID()
  const command = agent === 'claude' ? ['claude', '-n', name, '--session-id', id, prompt] : ['codex', prompt]
  const plan = { project, name, agent, cwd, rex_session: project, report_to: address, prompt }

  return locked(async () => {
    const { panes, problems } = await read()
    // An unreadable pane still has a name, which is all this check needs.
    const same = panes.find(p => p.session === project && p.window === name && p.state !== 'exited')
    if (same) throw new ToolError(`${place(same)} is already open`,
      `Send the running agent a message, or choose another name. See it with ${capture(same)}.`, 'EXISTS', 'mgr panes ' + name)
    if (flags['dry-run']) {
      return { data: plan, problems, text: `Would start ${agent} in ${project} › ${name}, folder ${cwd}, with this prompt:\n\n${prompt}` }
    }
    const pane = await launch({ rex_session: project, window: name, cwd, command, focus: false,
      expect: agent === 'claude' ? 'claude:' + id : 'codex:' })
    const text = [`Started ${agent} in ${place(pane)} | ${pane.state} | ${pane.agent_session}`,
      'See it: ' + capture(pane),
      agent === 'claude' ? `Message it: SendMessage to "${name}"` : 'It cannot send messages. Check its pane for the report.',
      address ? 'It will report here with SendMessage.' : 'It will leave its report in its own pane.'].join('\n')
    return { data: { ...plan, pane }, text, problems }
  })
}

export const commands: Command[] = [{
  name: 'delegate', summary: 'Start a named agent on a task in a project', usage: 'PROJECT NAME BRIEF_FILE',
  min: 3, max: 3, options: { agent: 'string', 'dry-run': 'boolean' }, run: delegate,
  help: `Opens a window in the project's Rex session, creating the session if needed, and waits until the agent runs.
  PROJECT        Folder name under ~/work (or $MGR_WORK_ROOT), such as shop
  NAME           Window and agent name, such as fix-login
  BRIEF_FILE     The task, with the user's exact words, context, links and where to stop
  --agent AGENT  claude (default) or codex
  --dry-run      Show the folder and the whole prompt without starting anything
  mgr delegate shop fix-login BRIEF --dry-run
How to report back is added for you, so leave it out of the brief. The agent starts with your default
permission mode. After an error check mgr panes before retrying, because the agent may be running.
To continue finished work, use mgr resume and send a message instead of starting a new agent.`,
}]
