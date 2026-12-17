import { ToolError } from './core.ts'

export type Args = {
  positionals: string[]
  flags: Record<string, string | boolean | string[] | undefined>
  json: boolean
}

export type Result = { data: unknown, text: string, problems?: ToolError[], exitCode?: number }

export type Command = {
  name: string
  summary: string
  usage?: string
  help?: string
  hidden?: boolean
  options?: Record<string, 'boolean' | 'string' | 'many'>
  min?: number
  max?: number
  run: (args: Args) => Result | Promise<Result>
}

type Groups = Record<string, Command[]>
type Output = { text: string, exitCode: number, stderr?: boolean }

function listing(commands: Command[]): string {
  return commands.map(c => '  ' + [c.name, c.usage].filter(Boolean).join(' ').padEnd(39) + '  ' + c.summary).join('\n')
}

function overview(groups: Groups): string {
  const sections = Object.entries(groups).map(([name, commands]) =>
    name + '\n' + listing(commands.filter(c => !c.hidden)))
  return [
    'mgr — discover and manage engineering work',
    ...sections,
    'Reads live. Run mgr COMMAND --help for options and examples or mgr slack --help for all Slack commands.\n' +
    'Use --json for data. Slack always returns JSON. A PROBLEM and exit 1 indicate missing or incomplete results.',
  ].join('\n\n')
}

function help(cmd: Command | undefined, children: Command[]): string {
  const sections = []
  if (cmd) {
    const options = Object.keys(cmd.options ?? {}).length ? '[OPTIONS]' : ''
    const json = cmd.name.startsWith('slack ') ? '' : '[--json]'
    sections.push(['Usage: mgr', cmd.name, cmd.usage, options, json].filter(Boolean).join(' '), cmd.summary)
    if (cmd.help) sections.push(cmd.help.trimEnd())
  }
  if (children.length) sections.push('Commands\n' + listing(children))
  if (!cmd) {
    sections.unshift('Usage: mgr slack COMMAND [OPTIONS]')
    sections.push('Reads preserve unread state. mine=true identifies your messages. Use message context and mgr sessions.\n' +
      'OK and EMPTY exit 0. Only EMPTY verifies no results. PARTIAL (20) means incomplete even when ok=true.\n' +
      'Check warnings. For FAILED see error.detail and error.fix. Missing output is a failure.')
  }
  return sections.join('\n\n')
}

function usage(name: string, message: string): never {
  const check = ['mgr', name, '--help'].filter(Boolean).join(' ')
  throw new ToolError(message, 'Check the arguments with ' + check + '.', 'USAGE', check)
}

function parse(cmd: Command, tokens: string[], json: boolean): Args {
  const flags: Args['flags'] = Object.create(null)
  const positionals: string[] = []
  const options = cmd.options ?? {}
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token === '--') {
      positionals.push(...tokens.slice(i + 1))
      break
    }
    if (token === '--json') continue
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token)
      continue
    }
    const key = token.slice(2).split('=', 1)[0]
    if (!token.startsWith('--') || !Object.hasOwn(options, key)) usage(cmd.name, 'Unknown option')
    const kind = options[key]
    if (kind !== 'many' && key in flags) usage(cmd.name, 'Duplicate option --' + key)
    if (kind === 'boolean') {
      if (token.includes('=')) usage(cmd.name, '--' + key + ' takes no value')
      flags[key] = true
      continue
    }
    const inline = token.includes('=')
    const value = inline ? token.slice(key.length + 3) : tokens[++i]
    if (!value || (!inline && /^-.+/.test(value) && !/^-\d/.test(value)))
      usage(cmd.name, 'Expected a value for --' + key)
    if (kind === 'many') {
      const values = flags[key] ??= []
      if (Array.isArray(values)) values.push(value)
    } else flags[key] = value
  }
  if (positionals.length < (cmd.min ?? 0) || positionals.length > (cmd.max ?? 0))
    usage(cmd.name, 'Wrong number of arguments')
  return { positionals, flags, json }
}

function diagnostic(e: ToolError, name: string) {
  return {
    kind: e.kind, detail: e.message, fix: e.fix,
    verify: e.verify || ['mgr', name, '--help'].filter(Boolean).join(' '),
  }
}

function render(result: Result, name: string, json: boolean): Output {
  const { data, problems = [] } = result
  const exitCode = result.exitCode ?? (problems.length ? 1 : 0)
  if (name.startsWith('slack ')) return { text: JSON.stringify(data, null, 1), exitCode }

  const diagnostics = problems.map(p => diagnostic(p, name))
  const messages = diagnostics.map(d => d.detail + ' | Next: ' + d.fix)
  if (json) {
    const body = { data, problems: messages, ...(problems.length ? { diagnostics } : {}) }
    return { text: JSON.stringify(body, null, 2), exitCode }
  }
  const empty = data == null || (Array.isArray(data) && !data.length)
  const lines = problems.length && empty ? [] : [result.text]
  for (const d of diagnostics) lines.push('PROBLEM [' + d.kind + '] ' + d.detail, 'Next: ' + d.fix, 'Verify: ' + d.verify)
  return { text: lines.filter(Boolean).join('\n'), exitCode }
}

// Resolve a registered command before parsing its options. A family can have its own default action.
export async function dispatch(groups: Groups, argv: string[]): Promise<Output> {
  const end = argv.indexOf('--')
  const options = end < 0 ? argv : argv.slice(0, end)
  const json = options.includes('--json')
  const args = argv[0] === '--json' ? argv.slice(1) : argv
  const [first, second] = args
  if (!args.length || ['-h', '--help', 'help'].includes(first)) return { text: overview(groups), exitCode: 0 }
  const all = Object.values(groups).flat()
  const family = all.filter(c => c.name.startsWith(first + ' '))
  const child = family.find(c => c.name === first + ' ' + second)
  const cmd = child ?? all.find(c => !c.name.includes(' ') && c.name === first)
  const name = cmd?.name ?? (family.length ? first : '')
  try {
    if (!name) usage('', 'Unknown command')
    if (!cmd && second && !['-h', '--help', '--json'].includes(second)) usage(name, 'Unknown subcommand')
    if (!cmd || options.includes('--help') || options.includes('-h'))
      return { text: help(cmd, child ? [] : family), exitCode: 0 }
    const parsed = parse(cmd, args.slice(child ? 2 : 1), json)
    return render(await cmd.run(parsed), name, json)
  } catch (error) {
    const problem = error instanceof ToolError ? error :
      new ToolError('Unexpected command failure', 'Inspect the command implementation. Verify any changes before retrying.', 'BUG')
    const exitCode = problem.kind === 'USAGE' ? 2 : 1
    if (first === 'slack') {
      const body = { ok: false, command: child ? second : 'slack', status: 'FAILED', error: diagnostic(problem, name) }
      return { text: JSON.stringify(body, null, 1), exitCode }
    }
    const out = render({ data: null, text: '', problems: [problem], exitCode }, name, json)
    return { ...out, stderr: !json }
  }
}
