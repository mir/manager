import { mkdir, readFile, readdir, rmdir, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { WORK } from './config.ts'
import { HOME, ToolError, line, redact, requireTool, run, within } from './core.ts'
import { capture, inspect, invalidRex, listed, place, read, rex, rexSessions, uuid, type Pane } from './panes.ts'
import { config, fileId, locate, sessionFolder, type Session } from './sessions.ts'

type Plan = {
  session: string, title: string, cwd: string, rex_session: string, window: string,
  command: [Session['agent'], ...string[]], open_in: Pane | null
}

async function folder(s: Session): Promise<string> {
  const cwd = await sessionFolder(s)
  if (!isAbsolute(cwd) || redact(cwd) !== cwd || /[\0\r\n]/.test(cwd)) {
    throw new ToolError('Cannot verify a safe project folder for this session', 'Check the original path with `mgr sessions --show ID`.')
  }
  if (!(await stat(cwd).catch(() => null))?.isDirectory()) {
    throw new ToolError(`Cannot access the original folder ${line(cwd)}`,
      'Restore the checkout or worktree at the same path and check permissions.', 'CWD', 'mgr sessions --show ' + s.id)
  }
  return cwd
}

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
}

async function outside(s: Session): Promise<string | undefined> {
  // A new CLI may not have opened its log or registered with Rex yet.
  const table = await run('ps', ['-axww', '-o', 'pid=,command='])
  const command = new RegExp(String.raw`^\s*(\d+)\s+(?:(?:\S*\/)?(?:node|bun|env)\s+)?(?:\S*\/)?${s.agent}(?:\.js)?\s+`, 'i')
  const resume = new RegExp(String.raw`(?:^|\s)(?:--)?resume[=\s]+.*?\b${s.id}(?=\s|$)`, 'i')
  for (const row of table.split('\n')) {
    const pid = row.match(command)?.[1]
    if (pid && resume.test(row)) return `process ${pid} was started with it`
  }
  if (s.agent === 'codex') {
    const lock = join(config('codex'), 'thread-writer-locks', s.id + '.lock')
    const paths = [s.path]
    try { await stat(lock); paths.push(lock) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new ToolError('Cannot check the Codex writer lock', 'Check permissions on ' + line(lock))
      }
    }
    const held = await run('lsof', ['-t', '--', ...paths], { ok: [0, 1] })
    if (held) return 'process ' + (held.match(/^\d+\b/)?.[0] ?? '(unknown)') + ' has its log open'
  } else {
    const dir = join(config('claude'), 'sessions')
    const files = await readdir(dir).catch(error => {
      if (error.code === 'ENOENT') return []
      throw new ToolError('Cannot check running Claude sessions', 'Check permissions on ' + line(dir))
    })
    for (const file of files) {
      if (!file.endsWith('.json')) continue
      try {
        const r = JSON.parse(await readFile(join(dir, file), 'utf8'))
        const pid = Number(r?.pid)
        if (r?.sessionId === s.id && alive(pid)) return `Claude process ${pid} has it open`
      } catch (error) {
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new ToolError('Cannot verify Claude process ownership', 'Check permissions on ' + line(dir))
        }
      }
    }
  }
}

async function plan(prefix: string): Promise<Plan> {
  const s = await locate(prefix)
  // Never let log text supply a prompt or a CLI option, even in a corrupted log.
  if (s.id.length !== 36 || !uuid.test(s.id) || s.id !== fileId(s.path)) {
    throw new ToolError('The session ID is invalid or disagrees with its log filename', 'Check the original log with `mgr sessions --show ID`.')
  }
  const cwd = await folder(s)
  const project = relative(WORK, cwd).split(sep)[0]
  const label = project && project !== '..' ? project.replace(/\.worktrees$/, '') : basename(cwd)
  if (!label || label.startsWith('-')) throw new ToolError('Unsafe Rex session label', 'Check the project directory and MGR_WORK_ROOT.')
  const p: Plan = {
    session: s.agent + ':' + s.id, title: line(s.title, 80), cwd, rex_session: label,
    window: line(s.title || s.agent, 40).replace(/[^\p{L}\p{N}_ .:/#!+-]/gu, '').replace(/^[-. ]+/, '') || s.agent,
    command: s.agent === 'claude' ? ['claude', ...INBOX, '--resume', s.id] : ['codex', 'resume', s.id], open_in: null,
  }
  const { panes, problems } = await read()
  if (problems.length) throw within('A pane cannot be read, so this session may be open there', problems[0])
  const here = panes.filter(x => x.agent_session === p.session)
  if (here.length > 1) {
    throw new ToolError('Already open in ' + here.map(place).join(' and '), 'Close one. Two agents must never share a session.')
  }
  if (here.length) p.open_in = here[0]
  else {
    const reason = await outside(s)
    if (reason) throw new ToolError('The session is already in use. ' + reason, 'Continue where it runs.', 'IN_USE', 'mgr panes')
    requireTool(s.agent)
  }
  return p
}

type Launch = { rex_session: string, window: string, cwd: string, command: string[], focus: boolean, expect: string }

/** Agents started by mgr take messages from the manager without asking the user, whatever its permission mode.
 * Permission prompts still apply to what a message asks for. */
export const INBOX = ['--settings', JSON.stringify({ crossSessionInbound: 'accept' })]

// Start an agent in a named window and wait until Rex reports it. `expect` is a whole agent session key or its prefix.
export async function launch(p: Launch): Promise<Pane> {
  const same = (await rexSessions()).filter(s => s.label === p.rex_session)
  if (same.length > 1) throw new ToolError(`${same.length} Rex sessions are named ${p.rex_session}`, 'Rename or close one.')
  const common = ['-c', p.cwd, '--interactive', '--json']
  const agent = p.command[0] as Session['agent']
  const key = agent === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'
  if (process.env[key]) common.push('--env', key + '=' + config(agent))
  const made = same.length
    ? await rex(['window', 'new', '-s', same[0].session_id, p.window, ...common, '--focus=' + p.focus, '--', ...p.command])
    : await rex(['new', p.rex_session, '--window', p.window, ...common, '--', ...p.command])
  const window = same.length ? made : Array.isArray(made.initial_windows) && made.initial_windows[0]
  const id = window?.block_ids?.[0]
  if (typeof id !== 'string' || !id) invalidRex('missing new block ID, check mgr panes before retrying')
  const until = performance.now() + 40_000
  while (true) {
    const pane = (await listed()).find(x => x.block_id === id)
    if (!pane) throw new ToolError('The new Rex window closed immediately',
      `Check \`mgr panes\` and the agent login before running ${agent} in ${p.cwd} again.`)
    if ((await inspect(pane)).agent_session?.startsWith(p.expect)) return pane
    if (performance.now() >= until) {
      throw new ToolError(`Started in ${place(pane)}, but it has not reported its session yet`,
        "It may need input. Don't start it again. Look at it with " + capture(pane) + '.', 'TIMEOUT', 'mgr panes ' + id)
    }
    await sleep(1000)
  }
}

// Atomic across installations. Keep the lock until the new agent reports its session.
export async function locked<T>(work: () => Promise<T>): Promise<T> {
  const lock = join(HOME, '.mgr-resume.lock')
  try { await mkdir(lock, { mode: 0o700 }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ToolError('Another mgr resume or delegate may still be running',
        'Wait for it. After a crash, verify neither is running before removing the empty ~/.mgr-resume.lock directory.', 'BUSY', 'mgr panes')
    }
    throw new ToolError('Cannot lock the agent launch', 'Check write access to your home directory.', 'PERMISSION')
  }
  try { return await work() }
  finally { await rmdir(lock) }
}

export async function resume(prefix: string, preview: boolean) {
  return locked(async () => {
    const p = await plan(prefix)
    const alreadyOpen = !!p.open_in
    if (!preview) {
      if (p.open_in) await run('rex', ['window', 'focus', '-s', p.open_in.session_id, p.open_in.window_id])
      else {
        try { p.open_in = await launch({ ...p, focus: true, expect: p.session }) }
        catch (error) {
          if (!(error instanceof ToolError)) throw error
          throw new ToolError(error.message, 'Check mgr panes before retrying. ' + error.fix, error.kind, error.verify)
        }
      }
    }
    return { plan: p, alreadyOpen }
  })
}
