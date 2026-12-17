import { basename } from 'node:path'
import { ToolError, line, redact, run } from './core.ts'

export const uuid = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i
export type Pane = {
  session: string, session_id: string, window: string, window_id: string, block_id: string,
  state: string, agent_session: string | null, cwd: string | null, screen: string[]
}
export function capture(p: Pane): string {
  return `rex capture -s ${p.session_id} -b ${p.block_id} --trim`
}
export function place(p: Pane): string {
  return `${p.session} › ${p.window}`
}

type Row = Record<string, unknown>
export function invalidRex(detail: string): never {
  throw new ToolError(`Incomplete Rex response (${detail})`,
    'Open Rex and check that its CLI and server versions match. Check the session list.', 'INVALID_RESPONSE', 'rex ls --json')
}
function row(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidRex('expected an object')
  return value as Row
}
function rows(value: unknown, key: string): Row[] {
  const items = row(value)[key]
  return Array.isArray(items) ? items.map(row) : invalidRex(key)
}
function field(item: Row, key: string): string {
  const value = item[key]
  return typeof value === 'string' && (value || key === 'label') ? value : invalidRex(key)
}

export async function rex(args: string[], timeout = 30_000): Promise<Row> {
  const text = await run('rex', args, { timeout })
  try { return row(JSON.parse(text)) }
  catch { return invalidRex(`${args[0]} returned invalid JSON`) }
}

export async function rexSessions() {
  return rows(await rex(['ls', '--json']), 'sessions').map(s => ({
    label: field(s, 'label'), session_id: field(s, 'session_id')
  }))
}

export async function listed(): Promise<Pane[]> {
  const panes: Pane[] = []
  for (const { label: session, session_id } of await rexSessions()) {
    const seen = await rex(['session', 'inspect', session_id, '--json'])
    // Rex can omit windows when the last one closes. Require independent confirmation.
    if (!('windows' in seen)) {
      const check = await rex(['window', 'ls', '-s', session_id, '--json'])
      if (seen.active_window_id || rows(check, 'windows').length) invalidRex('windows of ' + line(session))
      continue
    }
    for (const w of rows(seen, 'windows')) {
      for (const layer of rows(w, 'layers')) {
        for (const b of rows(layer, 'blocks')) {
          if (field(b, 'creator_name') !== 'com.superlogical.terminal') continue
          panes.push({ session, session_id, window: field(w, 'label'), window_id: field(w, 'window_id'),
            block_id: field(b, 'block_id'), state: 'unknown', agent_session: null, cwd: null, screen: [] })
        }
      }
    }
  }
  return panes
}

export async function inspect(p: Pane): Promise<Pane> {
  const call = (method: string) => rex(['block', 'call', '-s', p.session_id, '-b', p.block_id, method], 10_000)
  const info = await call('process')
  const front = row(info.foreground || info.child || {})
  p.cwd = typeof front.cwd === 'string' ? front.cwd : null
  if (info.last_exit != null && !info.child) {
    p.state = 'exited'
    return p
  }
  for (const r of rows(await call('program_resume_records'), 'records')) {
    if (r.program !== 'codex' && r.program !== 'claude') continue
    const pid = row(r.owner || {}).pid
    if (pid == null || front.pid == null) invalidRex('agent process ownership')
    if (pid !== front.pid) continue
    const id = Array.isArray(r.command) && r.command.join(' ').match(uuid)?.[0]
    if (!id) invalidRex('agent session ID')
    const key = `${r.program}:${id}`
    if (p.agent_session && p.agent_session !== key) invalidRex('conflicting agent session IDs')
    p.agent_session = key
  }
  const status = rows(await call('program_status'), 'records').find(r => !r.id)
  const owner = row(status?.owner || {}).pid
  if (status && (owner == null || owner === front.pid)) p.state = field(status, 'state')
  else p.state = ['zsh', 'bash', 'fish', 'sh'].includes(basename(String(front.path))) ? 'shell' : 'process'
  return p
}

export async function read(query = '', lines = 0) {
  const panes = (await listed()).filter(p => `${place(p)} ${p.block_id}`.toLowerCase().includes(query.toLowerCase()))
  const problems: ToolError[] = []
  let next = 0
  async function worker() {
    while (next < panes.length) {
      const p = panes[next++]
      try {
        await inspect(p)
        if (lines) {
          const screen = await run('rex', ['capture', '-s', p.session_id, '-b', p.block_id, '--trim'])
          p.screen = redact(screen).split(/\r?\n/).map(x => x.trimEnd()).filter(Boolean).slice(-lines)
        }
      } catch (error) {
        if (!(error instanceof ToolError)) throw error
        p.state = 'unreadable'
        problems.push(new ToolError(`${line(place(p))}: ${error.message}`, error.fix, error.kind, error.verify))
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, panes.length) }, worker))
  return { panes, problems }
}
