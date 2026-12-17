import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { HOME, ToolError, line, matches } from './core.ts'

type Agent = 'claude' | 'codex'
type Log = { agent: Agent, path: string, at: number }
export type Session = {
  agent: Agent, path: string, id: string, title: string, cwd: string, prompts: string[],
  prompted_at: string | null, answer: string
}

export function config(agent: Agent): string {
  const dir = agent === 'claude' ? process.env.CLAUDE_CONFIG_DIR : process.env.CODEX_HOME
  return resolve(dir || join(HOME, '.' + agent))
}

const setup = 'Run claude or codex, sign in and start a conversation. For existing logs set CLAUDE_CONFIG_DIR or CODEX_HOME to the configuration directory.'
const verify = 'mgr sessions --days 30'

async function logs(days = 3650): Promise<Log[]> {
  const after = Date.now() - days * 86_400_000
  const files: Log[] = []
  let sources = 0

  async function visit(agent: Agent, dir: string, depth: number, root = false): Promise<void> {
    try {
      const entries = await readdir(dir, { withFileTypes: true })
      if (root) sources++
      for (const entry of entries) {
        const path = join(dir, entry.name)
        if (depth && entry.isDirectory()) await visit(agent, path, depth - 1)
        if (!depth && entry.isFile() && entry.name.endsWith('.jsonl')) {
          const at = (await stat(path)).mtimeMs
          if (at >= after) files.push({ agent, path, at })
        }
      }
    } catch (error) {
      if (error instanceof ToolError) throw error
      if (root && (error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new ToolError(`Cannot list ${line(dir)}`, 'Check directory permissions and the configured log location. ' + setup, 'LOGS', verify)
    }
  }

  await visit('claude', join(config('claude'), 'projects'), 1, true)
  await visit('codex', join(config('codex'), 'sessions'), 3, true)
  if (!sources) throw new ToolError('No Claude projects or Codex sessions log directory found', setup, 'LOGS', verify)
  return files.sort((a, b) => b.at - a.at || b.agent.localeCompare(a.agent) || b.path.localeCompare(a.path))
}

type Row = Record<string, unknown>
function object(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
}
function string(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

// Keep only the unfinished JSONL line between chunks. The last line can still be in progress.
async function* records(path: string, optional = false): AsyncGenerator<Row> {
  const stream = createReadStream(path, { encoding: 'utf8' })
  let tail = ''
  try {
    for await (const chunk of stream) {
      // Scan each byte once, even when a tool output spans many chunks.
      const lines: string[] = chunk.split('\n')
      lines[0] = tail + lines[0]
      tail = lines.pop()!
      for (const raw of lines) {
        try { yield object(JSON.parse(raw)) } catch { /* malformed record */ }
      }
    }
    if (tail) {
      try { yield object(JSON.parse(tail)) } catch { /* incomplete record */ }
    }
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new ToolError(`Cannot read ${line(path)}`, 'Check log permissions and the configured log location.', 'LOGS', verify)
  }
}

async function titles(): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  for await (const row of records(join(config('codex'), 'session_index.jsonl'), true)) {
    if (typeof row.id === 'string' && !names.has(row.id)) names.set(row.id, string(row.thread_name))
  }
  return names
}

function content(value: unknown): string {
  if (!Array.isArray(value)) return string(value).trim()
  return value.map(object).filter(part => ['text', 'input_text', 'output_text'].includes(string(part.type)))
    .map(part => string(part.text)).join('\n').trim()
}

const nonPrompt = /^(?:<|# AGENTS\.md|Caveat:|\[Request interrupted|This session is being continued)/

async function load({ agent, path }: Log, names: Map<string, string>): Promise<Session> {
  const id = agent === 'claude' ? basename(path, '.jsonl') : ''
  const s: Session = { agent, path, id, title: '', cwd: '', prompts: [], prompted_at: null, answer: '' }
  for await (const r of records(path)) {
    let role: unknown, said: string
    if (agent === 'claude') {
      if (r.type === 'ai-title' || r.type === 'custom-title') {
        s.title = string(r.aiTitle) || string(r.customTitle) || s.title
      }
      if (r.type === 'user') {
        s.cwd ||= string(r.cwd)
        // Reports from other agents and background tasks are not the user's words.
        const origin = object(r.origin).kind
        if (r.isMeta || (origin && origin !== 'human')) continue
      }
      role = r.type
      said = content(object(r.message).content)
    } else {
      const body = object(r.payload)
      if (r.type === 'session_meta') {
        s.id = string(body.id)
        s.cwd = string(body.cwd)
        s.title = names.get(s.id) || ''
      }
      if (r.type !== 'response_item' || body.type !== 'message') continue
      role = body.role
      said = content(body.content)
    }
    if (role === 'user' && said && !nonPrompt.test(said)) {
      s.prompts.push(said)
      s.prompted_at = Number.isFinite(Date.parse(string(r.timestamp))) ? string(r.timestamp) : null
    }
    if (role === 'assistant' && said) s.answer = said
  }
  return s
}

export async function* search(days: number, query?: string) {
  const files = await logs(days)
  const names = files.some(f => f.agent === 'codex') ? await titles() : new Map<string, string>()
  for (const file of files) {
    const session = await load(file, names)
    if (session.prompts.length && (!query || matches(query, session.title, session.prompts.join(' ')))) {
      yield { session, at: file.at }
    }
  }
}

export function fileId(path: string): string {
  return basename(path, '.jsonl').slice(-36)
}

// Conversations of open panes, keyed like Pane.agent_session. A new agent may not have a log yet.
export async function conversations(keys: string[]): Promise<Map<string, Session>> {
  const found = new Map<string, Session>()
  if (!keys.length) return found
  const open = (await logs()).filter(f => keys.includes(`${f.agent}:${fileId(f.path)}`))
  const names = open.some(f => f.agent === 'codex') ? await titles() : new Map<string, string>()
  for (const file of open) found.set(`${file.agent}:${fileId(file.path)}`, await load(file, names))
  return found
}

export async function locate(prefix: string): Promise<Session> {
  const found = prefix.length >= 8 ? (await logs()).filter(f => fileId(f.path).startsWith(prefix)) : []
  if (found.length !== 1) {
    const hint = found.length ? 'Give more of the ID from ' + found.map(f => line(fileId(f.path))).join(', ')
      : 'Take at least the first 8 characters of the ID from `mgr sessions TEXT` or `mgr panes`.'
    throw new ToolError(`${found.length || 'No'} session IDs start with "${line(prefix, 60)}"`, hint)
  }
  return load(found[0], found[0].agent === 'codex' ? await titles() : new Map())
}

// Claude files a conversation under its original project, even after a change of folder.
export async function sessionFolder(s: Session): Promise<string> {
  if (s.agent === 'codex') return s.cwd
  const belongs = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/gu, '-') === basename(dirname(s.path))
  if (belongs(s.cwd)) return s.cwd
  for await (const row of records(s.path)) {
    if (typeof row.cwd === 'string' && belongs(row.cwd)) return row.cwd
  }
  return ''
}
