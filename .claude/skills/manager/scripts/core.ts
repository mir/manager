import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, join, resolve } from 'node:path'
import { CONFIG_FILE, config, configProblem, type Config } from './settings.ts'

/** Parsed JSON from a service. Check every field before use. */
export type Json = Record<string, any>

export const HOME = homedir()
export const WORK = resolve(process.env.MGR_WORK_ROOT || config.workRoot?.replace(/^~(?=\/|$)/, HOME) || resolve(HOME, 'work'))
export const GITLAB = config.gitlab?.host ?? 'gitlab.example.com'

// Redact before splitting or clipping text. A secret may span multiple lines.
const secrets = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi,
  /\bxoxd-[^\s;"']+|\b(?:glpat|gldt|glrt|glcbt|glptt|gh[pousr]|github_pat|xox[a-z]|xapp)[-_][\w.%-]+/gi,
  /\b(?:sk|pk|rk|hf|npm|pypi)[-_][\w.-]{12,}|\bATATT[\w.=-]+/gi,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|AIza[\w-]{30,}|ya29\.[\w.-]+/gi,
  /\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/gi,
  /(?<=:\/\/)[^\s/@]+@/g,
  /\b(?:authorization|(?:set-)?cookie)["']?\s*[:=][^\r\n]*/gi,
  /\bbearer\s+[\w.~+/=-]+|\bbasic\s+[\w+/=]{8,}/gi,
  /--(?:password|passwd|secret|token|api[_-]?key|access-token|private-token)\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\S+)/gi,
  /(?<![\w-])(?=[\w-]*(?:password|passwd|secret|token|api[_-]?key|credential|cookie))[\w-]+["']?\s*[=:]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"',;]+)/gi,
]

export function redact(value: unknown): string {
  let text = String(value ?? '')
  for (const pattern of secrets) text = text.replace(pattern, '[redacted]')
  return text
}

// Redact a whole public record before either rendering or truncating any field.
export function clean<T>(data: T): T {
  if (typeof data === 'string') {
    return redact(data).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '') as T
  }
  if (Array.isArray(data)) return data.map(clean) as T
  if (data && typeof data === 'object') {
    return Object.fromEntries(Object.entries(data).map(([k, v]) => [clean(k), clean(v)])) as T
  }
  return data
}

const controls = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\s]+/gu

export function line(value: unknown, most = 200): string {
  return redact(value).replace(controls, ' ').trim().slice(0, most)
}

export function paragraphs(value: unknown, most = 2200): string {
  const text = redact(value).split(/\n\s*\n/).map(p => line(p, 5000)).filter(Boolean).join('\n\n')
  if (text.length <= most) return text
  const head = text.slice(0, most)
  const cut = head.lastIndexOf(' ')
  return head.slice(0, cut > 0 ? cut : most) + ' …'
}

export function matches(query: string | undefined, ...values: unknown[]): boolean {
  const text = values.join(' ').toLowerCase()
  return (query ?? '').toLowerCase().split(/\s+/).every(word => text.includes(word))
}

const hosts = new Set([
  ...(config.gitlab ? [GITLAB] : []), ...(config.atlassian ? [new URL(config.atlassian.site).host] : []),
  'docs.google.com', 'drive.google.com', ...(config.linkHosts ?? []),
])

export function safeUrl(url: string): string | undefined {
  const match = /^https:\/\/([\w.-]+)(?:[/?#][\w:/?#[\]@!$&'()*+,;=.~%-]*)?$/i.exec(url)
  if (match && hosts.has(match[1].toLowerCase()) && redact(url) === url) return url
}

// Epoch inputs are milliseconds. Preserve the original fixed-width UTC format.
export function iso(value: string | number | Date = Date.now()): string {
  return new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

export function span(seconds: number): string {
  const minutes = Math.max(0, Math.floor(seconds / 60))
  if (minutes < 60) return minutes ? minutes + 'm' : '<1m'
  if (minutes >= 2880) return Math.floor(minutes / 1440) + 'd'
  return Math.floor(minutes / 60) + 'h ' + String(minutes % 60).padStart(2, '0') + 'm'
}

export function age(at: string): string {
  return span((Date.now() - Date.parse(at)) / 1000) + ' ago'
}

export class ToolError extends Error {
  fix: string
  kind: string
  verify: string

  constructor(message: string, fix: string, kind = 'TOOL', verify = '') {
    super(line(message, 300))
    this.name = 'ToolError'
    this.fix = line(fix, 1000)
    this.kind = line(kind, 64)
    this.verify = line(verify, 300)
  }
}

/** Say where an expected error happened and keep its fix. Anything else is a bug, so it is thrown again. */
export function within(where: string, error: unknown): ToolError {
  if (!(error instanceof ToolError)) throw error
  return new ToolError(`${where}: ${error.message}`, error.fix, error.kind, error.verify)
}

/** Read text that will be sent to an agent or a person. what names it in errors, such as "brief". */
export async function readText(file: string, what: string, min = 1, max = Infinity): Promise<string> {
  const misuse = (message: string, fix: string) => new ToolError(message, fix, 'USAGE')
  let text: string
  try {
    const data = await readFile(file.startsWith('~/') ? join(HOME, file.slice(2)) : file)
    text = new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/\r\n?/g, '\n').trim()
  } catch { throw misuse(`Cannot read the ${what} file`, 'Check the path, permissions and UTF-8 encoding.') }
  if (!text) throw misuse(`The ${what} file is empty`, `Write the ${what} in it.`)
  const length = Array.from(text).length
  if (length < min || length > max) throw misuse(`The ${what} has ${length} characters`, `Use ${min} to ${max} characters.`)
  const safe = redact(text).split('\n')
  if (safe.join('\n') !== text) {
    const at = text.split('\n').findIndex((row, i) => row !== safe[i]) + 1
    throw misuse(`The ${what} seems to contain a credential near line ${at}`, 'Remove it, or reword the line if it is not one.')
  }
  return text
}

// Call before using a service, so that a missing or broken config is explained instead of failing later.
export function configured<K extends 'gitlab' | 'atlassian' | 'slack'>(section: K): NonNullable<Config[K]> {
  const verify = 'ls ' + CONFIG_FILE
  if (configProblem) throw new ToolError(`Cannot use ${CONFIG_FILE}: ${configProblem}`, 'Compare it with config.example.ts.', 'CONFIG', verify)
  const value = config[section]
  if (!value) throw new ToolError(`${section} is not configured`,
    `Copy config.example.ts to config.ts in the skill folder and fill in its ${section} section.`, 'CONFIG', verify)
  return value as NonNullable<Config[K]>
}

export function which(command: string): string | undefined {
  const paths = command.includes('/') ? ['.'] : (process.env.PATH ?? '').split(delimiter)
  for (const dir of paths) {
    if (!dir) continue
    const path = resolve(dir, command)
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch { /* Continue along PATH. */ }
  }
}

const mac = process.platform === 'darwin'
const install: Record<string, string> = {
  rex: 'Install the Rex terminal from your team, launch Rex and enable its CLI on PATH.',
  glab: mac ? 'Run brew install glab.' : 'Install GitLab CLI with your package manager (e.g. sudo apt install glab).',
  make: mac ? 'Run xcode-select --install for the Command Line Tools.' : 'Install GNU Make (e.g. sudo apt install make).',
  git: mac ? 'Run xcode-select --install for the Command Line Tools.' : 'Install Git (e.g. sudo apt install git).',
  lsof: mac ? 'Include /usr/sbin on PATH for the system lsof.' : 'Install lsof (e.g. sudo apt install lsof).',
  ps: mac ? 'Include /bin on PATH for the system ps.' : 'Install procps (e.g. sudo apt install procps).',
  uv: mac ? 'Run brew install uv.' : 'Install uv with pipx install uv and run pipx ensurepath.',
  claude: mac ? 'Run brew install --cask claude-code.' : 'Install Claude Code from https://claude.ai/download.',
  codex: 'Run npm install -g @openai/codex.',
}
const checks: Record<string, string> = {
  rex: 'rex ls', glab: 'glab auth status --hostname ' + GITLAB,
  lsof: 'command -v lsof', ps: 'command -v ps', git: 'git --version',
}

function missing(name: string): ToolError {
  const fix = Object.hasOwn(install, name) ? install[name] : 'Install ' + name + ' with your package manager.'
  return new ToolError(name + ' is missing or not executable on PATH', fix + ' Check PATH in this shell.',
    'MISSING_TOOL', 'command -v ' + name)
}

export function requireTool(name: string): void {
  if (!which(name)) throw missing(basename(name))
}

function directory(cwd: string): void {
  try {
    if (statSync(cwd).isDirectory()) {
      accessSync(cwd, constants.X_OK)
      return
    }
  } catch { /* Report the directory independently of the executable. */ }
  throw new ToolError('Cannot access working directory ' + cwd,
    'Check the checkout and permissions. Set MGR_WORK_ROOT to the directory containing your project folders.',
    'CWD', 'ls -d "${MGR_WORK_ROOT:-$HOME/work}"')
}

/** Explain a GitLab failure from the output of glab or a GraphQL error. Only detail is shown. */
export function gitlabError(detail: string, output: string, kind = 'GITLAB'): ToolError {
  const problem = (kind: string, fix: string) => new ToolError(detail, fix, kind, checks.glab)
  if (/\b401\b|unauthori[sz]ed|unauthenticated|not (?:logged in|authenticated)|invalid.token|glab auth login|authentication required/i.test(output))
    return problem('AUTH', `Sign in yourself with glab auth login --hostname ${GITLAB}.`)
  if (/\b403\b|forbidden|insufficient.scope|access denied|permission denied/i.test(output))
    return problem('FORBIDDEN', 'Check your GitLab project permissions and token scopes with a maintainer.')
  if (/\b404\b|not found/i.test(output) && !/host not found/i.test(output))
    return problem('NOT_FOUND', 'Check the GitLab path and access to the project. Private items may appear missing.')
  if (/\b429\b|rate limit/i.test(output))
    return problem('RATE_LIMITED', 'GitLab rate limit reached. Wait a minute before retrying reads.')
  if (/\b5\d\d\b|bad gateway/i.test(output))
    return problem('SERVER', 'Check the GitLab service and retry reads after recovery.')
  if (/timeout|timed out|dial tcp|no such host|connect|network|tls|certificate|resolve host|host not found|lookup |x509|econn|enotfound/i.test(output))
    return problem('NETWORK', `Check your VPN, DNS and TLS trust for ${GITLAB}.`)
  return problem(kind, `Check your VPN and GitLab sign-in for ${GITLAB}.`)
}

function failed(name: string, reason: string, stderr: string, kind = 'COMMAND'): ToolError {
  const verify = Object.hasOwn(checks, name) ? checks[name] : name + ' --version'
  const status = name === 'glab' && stderr.match(/\bHTTP\s+([45]\d{2})\b/i)?.[1]
  const detail = name + ' ' + reason + (status ? ' (HTTP ' + status + ')' : '')
  const problem = (kind: string, fix: string) => new ToolError(detail, fix, kind, verify)
  if (name === 'glab') return gitlabError(detail, stderr, kind)
  if (name === 'rex') {
    if (/socket|connect|server|dial unix|rex_server/i.test(stderr))
      return problem('SERVER', 'Launch Rex and check that REX_SERVER points to a running Rex server.')
    return problem(kind, 'Check that Rex is running and the session or pane still exists.')
  }
  if (name === 'git' && /authentication failed|permission denied|could not read username/i.test(stderr))
    return problem('AUTH', 'Check repository access and your SSH key or Git credential helper in this checkout.')
  if (name === 'make') return problem(kind, 'Check the project checkout, its Makefile and local development prerequisites.')
  return problem(kind, 'Check the tool and project configuration. Verify any changes before retrying.')
}

type RunOptions = { cwd?: string, timeout?: number, ok?: number[], input?: string, env?: NodeJS.ProcessEnv }

// Never forward argv, input, stderr or a Node child-process error. All can contain credentials.
export async function run(command: string, args: string[], options: RunOptions = {}): Promise<string> {
  const { cwd, env, input = '', timeout = 30_000, ok = [0] } = options
  const name = basename(command)
  if (cwd !== undefined) directory(cwd)
  return new Promise<string>((resolve, reject) => {
    const child = execFile(command, args, {
      cwd, env, timeout, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024, encoding: 'utf8',
    }, (error, stdout, stderr) => {
      const code = error ? error.code : 0
      if (typeof code === 'number' && ok.includes(code)) return resolve(stdout.trim())
      if (code === 'ENOENT') return reject(missing(name))
      if (code === 'EACCES') return reject(failed(name, 'cannot be executed', '', 'PERMISSION'))
      if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
        return reject(new ToolError(name + ' exceeded the output limit', 'Narrow the request.', 'OUTPUT_LIMIT'))
      if (error?.killed) return reject(failed(name, 'timed out after ' + timeout / 1000 + 's', '', 'TIMEOUT'))
      const reason = typeof code === 'number' ? 'exited with code ' + code : 'could not complete'
      reject(failed(name, reason, stderr || stdout))
    })
    child.stdin?.on('error', () => { /* An early exit closes the input pipe. */ })
    child.stdin?.end(input)
  }).catch(error => {
    if (error instanceof ToolError) throw error
    throw failed(name, 'could not start', '')
  })
}
