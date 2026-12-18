/** The rex-orchestrator section of the settings file. See SKILL.md, Settings. */
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { redact } from './core.ts'
import { CONFIG_FILE, fileProblem, section, settingPath } from './settings.ts'

export type Config = {
  /** Folder that contains your project checkouts. MGR_WORK_ROOT overrides it. Default ~/work. */
  workRoot?: string
  /** Hosts whose https links may be shown. Google Docs is included. */
  linkHosts?: string[]
  /** Extra sections of mgr status: a heading and the command it runs, as a list of words. */
  status?: Record<string, string[]>
  /** Plugin modules, relative to the settings file. They run with your permissions. */
  plugins?: string[]
  /** Sign-in checks of mgr connect by name: a status command as a list of words, and how to sign in. */
  connections?: Record<string, { check: string[], signIn: string, json?: boolean }>
}

export const SECTION = 'rex-orchestrator'

function invalid(c: Record<string, unknown>): string | undefined {
  const strings = (list: unknown) => Array.isArray(list) && list.every(x => typeof x === 'string' && x)
  if (c.workRoot !== undefined && (typeof c.workRoot !== 'string' || !c.workRoot)) return 'workRoot must be a path'
  if (c.linkHosts !== undefined && !strings(c.linkHosts)) return 'linkHosts must list host names'
  if (c.plugins !== undefined && !strings(c.plugins)) return 'plugins must list paths'
  if (c.connections !== undefined) {
    const s = c.connections
    if (!s || typeof s !== 'object' || Array.isArray(s) || !Object.values(s).every(v =>
      v && typeof v === 'object' && strings(v.check) && v.check.length && typeof v.signIn === 'string' && v.signIn &&
      (v.json === undefined || typeof v.json === 'boolean')))
      return 'connections must map each name to { "check": ["glab", "auth", "status"], "signIn": "how to sign in" }'
  }
  if (c.status !== undefined) {
    const s = c.status
    if (!s || typeof s !== 'object' || Array.isArray(s) || !Object.values(s).every(argv => strings(argv) && (argv as string[]).length))
      return 'status must map each heading to a command as a list of words, such as ["glab", "mr", "list"]'
  }
}

const raw = section(SECTION) ?? {}
const problem = invalid(raw)
export const config: Config = problem ? {} : raw
export const configProblem = fileProblem ?? (problem && `${SECTION}.${problem}`)
export { CONFIG_FILE }

const HOME = homedir()
export const WORK = resolve(process.env.MGR_WORK_ROOT || (config.workRoot ? settingPath(config.workRoot) : resolve(HOME, 'work')))

const hosts = new Set(['docs.google.com', 'drive.google.com', ...(config.linkHosts ?? [])])

/** The URL when it is https, on a known host and free of credentials. */
export function safeUrl(url: string): string | undefined {
  const match = /^https:\/\/([\w.-]+)(?:[/?#][\w:/?#[\]@!$&'()*+,;=.~%-]*)?$/i.exec(url)
  if (match && hosts.has(match[1].toLowerCase()) && redact(url) === url) return url
}
