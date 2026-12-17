/** Loads config.ts, which holds everything specific to one company. See config.example.ts. */
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export type Config = {
  /** Folder that contains your project checkouts. MGR_WORK_ROOT overrides it. Default ~/work. */
  workRoot?: string
  gitlab?: {
    /** Host name without https://. Sign in with `glab auth login --hostname HOST`. */
    host: string
    /** Projects of your team. `production` is the GitLab environment that counts as shipped. */
    projects: { path: string, production?: string }[]
  }
  atlassian?: {
    /** Site address, such as https://example.atlassian.net. */
    site: string
    /** Jira project keys that `mgr jira` searches. */
    jiraProjects: string[]
    /** Optional .env files under workRoot that may hold JIRA_TOKEN and JIRA_EMAIL. */
    envFiles?: string[]
  }
  slack?: {
    /** Workspace ID. Open Slack in a browser: https://app.slack.com/client/TEAM/... */
    team: string
  }
  /** More hosts whose https links may be shown. GitLab, Atlassian and Google Docs are included. */
  linkHosts?: string[]
  /** Plugin modules, relative to this config file. They run with your permissions. */
  plugins?: string[]
}

const chosen = process.env.MGR_CONFIG
export const CONFIG_FILE = resolve(chosen || resolve(import.meta.dirname, '../config.ts'))
export const CONFIG_DIR = dirname(CONFIG_FILE)

function invalid(c: Config): string | undefined {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return 'it must have a default export with an object'
  const strings = (list: unknown) => Array.isArray(list) && list.every(x => typeof x === 'string' && x)
  if (c.workRoot !== undefined && (typeof c.workRoot !== 'string' || !c.workRoot)) return 'workRoot must be a path'
  if (c.gitlab) {
    if (!/^[\w-]+(?:\.[\w-]+)+$/.test(c.gitlab.host ?? '')) return 'gitlab.host must be a host name without https://'
    if (!Array.isArray(c.gitlab.projects) || !c.gitlab.projects.every(p => /^[\w.-]+(?:\/[\w.-]+)+$/.test(p?.path ?? '')))
      return 'gitlab.projects must list objects with a path such as group/project'
  }
  if (c.atlassian) {
    if (!/^https:\/\/[\w-]+(?:\.[\w-]+)+$/.test(c.atlassian.site ?? '')) return 'atlassian.site must look like https://example.atlassian.net'
    if (!strings(c.atlassian.jiraProjects) || !c.atlassian.jiraProjects.length ||
        !c.atlassian.jiraProjects.every(k => /^[A-Z][A-Z0-9_]+$/.test(k))) return 'atlassian.jiraProjects must list project keys such as APP'
    if (c.atlassian.envFiles && !strings(c.atlassian.envFiles)) return 'atlassian.envFiles must list paths'
  }
  if (c.slack && !/^[TE][A-Z0-9]+$/.test(c.slack.team ?? '')) return 'slack.team must be a workspace ID such as T0123ABCD'
  if (c.linkHosts && !strings(c.linkHosts)) return 'linkHosts must list host names'
  if (c.plugins && !strings(c.plugins)) return 'plugins must list paths'
}

let loaded: Config = {}
let problem: string | undefined
if (chosen || existsSync(CONFIG_FILE)) {
  try {
    const { default: value } = await import(pathToFileURL(CONFIG_FILE).href)
    problem = invalid(value)
    if (!problem) loaded = value
  } catch (error) {
    // The message can quote the file, so name only the kind of failure.
    problem = `it could not be loaded (${error instanceof Error ? error.name : 'unknown error'})`
  }
}
export const config = loaded
export const configProblem = problem
