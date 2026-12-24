import { sep } from 'node:path'
import type { Args, Command, Result } from './cli.ts'
import { WORK } from './config.ts'
import { HOME, ToolError, age, clean, line } from './core.ts'
import { capture, place, read, type Pane } from './panes.ts'
import { resume } from './resume.ts'
import { conversations, locate, search, type Session } from './sessions.ts'

export type Talk = { last_prompt: string | null, prompted_at: string | null, last_answer: string | null }

// What the user last told each agent, which its screen may no longer show.
export async function talk(panes: Pane[], problems: ToolError[]): Promise<(Pane & Talk)[]> {
  let logs = new Map<string, Session>()
  try { logs = await conversations(panes.flatMap(p => p.agent_session ?? [])) }
  catch (error) {
    if (!(error instanceof ToolError)) throw error
    problems.push(error)
  }
  return clean(panes.map(p => {
    const s = logs.get(p.agent_session ?? '')
    return { ...p, last_prompt: s?.prompts.at(-1) ?? null, prompted_at: s?.prompted_at ?? null, last_answer: s?.answer || null }
  }))
}

export function asked(p: Talk, most = 300): string {
  if (!p.last_prompt) return ''
  return `last prompt${p.prompted_at ? ', ' + age(p.prompted_at) : ''}: ${line(p.last_prompt, most)}`
}

async function panes({ flags, positionals }: Args): Promise<Result> {
  const result = await read(positionals[0], Number(flags.lines))
  const data = await talk(result.panes, result.problems)
  const text = data.map(p => {
    const ids = [p.state, p.agent_session, p.window_id].filter(Boolean).join(' | ')
    return [`=== ${place(p)} | ${ids}`, capture(p), asked(p), ...p.screen].filter(Boolean).join('\n')
  }).join('\n')
  return { data, text: text || 'No pane matches.', problems: result.problems }
}

function timestamp(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]
  return `${day} ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

async function sessions({ flags, positionals }: Args): Promise<Result> {
  const days = Number(flags.days)
  if (typeof flags.show === 'string') {
    const s = clean(await locate(flags.show))
    const prompts = s.prompts.map((p, i) => `--- prompt ${i + 1}\n${p.slice(0, 2000)}\n`)
    const head = `${s.agent} ${s.id}  ${s.cwd}\n${s.title}\n${s.path}\n`
    return { data: s, text: [head, ...prompts, '--- last answer\n' + s.answer.slice(0, 4000)].join('\n') }
  }
  const data: Session[] = []
  const texts = []
  for await (const { session, at } of search(days, positionals[0])) {
    const s = clean(session)
    data.push(s)
    const project = s.cwd.replace(WORK + sep, '').replace(HOME, '~')
    const title = line(s.title || s.prompts[0], 60)
    texts.push(`${timestamp(at)}  ${s.agent.padEnd(6)} ${project.padEnd(22)} ${s.id.slice(0, 13)}  ${title}`)
    texts.push('    first: ' + line(s.prompts[0], 110))
    if (s.prompts.length > 1) texts.push('    last:  ' + line(s.prompts.at(-1), 110))
  }
  return { data, text: texts.join('\n') || `No session of the last ${days} days matches. Try --days 30.` }
}

async function reopen({ flags, positionals }: Args): Promise<Result> {
  const preview = flags['dry-run'] === true
  const { plan, alreadyOpen } = clean(await resume(positionals[0], preview))
  if (preview) {
    const where = plan.open_in ? 'focus ' + place(plan.open_in)
      : `run \`${plan.command.join(' ')}\` in Rex session ${plan.rex_session}`
    return { data: plan, text: `${plan.title}\nWould ${where}, folder ${plan.cwd}` }
  }
  const action = alreadyOpen ? 'Already open, now in front: ' : 'Resumed in '
  return { data: plan, text: action + place(plan.open_in!) }
}

export const commands: Command[] = [
  {
    name: 'panes', summary: 'Running Rex panes, agent sessions, states and last lines',
    usage: '[QUERY]', max: 1, run: panes,
    options: { lines: { type: 'integer', default: 12, help: 'Last nonblank screen lines per pane, 0 skips capture' } },
    help: `Match part of a session, window or block name.
States include working, done or idle (finished its turn), blocked (needs input), shell, process and exited.
The last prompt is what the user last typed there. It may differ from what you delegated.
An idle agent may have work left. Run the printed rex capture command for its full screen. Rex finds panes
of other sessions only with -s.`,
  },
  {
    name: 'sessions', summary: 'Search Claude and Codex conversations across projects',
    usage: '[QUERY]', max: 1, run: sessions,
    options: {
      days: { type: 'number', default: 7, help: 'How far back to search' },
      show: { type: 'string', value: 'ID', help: 'Prompts and last answer of one conversation' },
    },
    help: `All query words must appear in the title or prompts. Answers are excluded from search.
  mgr sessions --days 30 "queue migration"
  mgr sessions --show 1a2b3c4d
For an MR number or error in an answer, search the logs directly under ~/.claude/projects/*/*.jsonl
and ~/.codex/sessions/**/*.jsonl. CLAUDE_CONFIG_DIR and CODEX_HOME override the configuration roots.`,
  },
  {
    name: 'resume', summary: 'Reopen a conversation in its own folder, or go to its window',
    usage: 'SESSION', min: 1, max: 1, run: reopen,
    options: { 'dry-run': { type: 'boolean', help: 'Check ownership and preview the action without opening or focusing a window' } },
    help: `Use a session ID or at least its first 8 characters from mgr sessions TEXT.
Resumes only one copy and sends no prompt. Model and permission flags of the first start are omitted.
A Claude agent accepts SendMessage without asking (crossSessionInbound: accept), as with mgr delegate.
If it refuses, report why and respect the safety check.`,
  },
]
