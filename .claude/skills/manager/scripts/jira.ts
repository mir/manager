/** Read-only Jira Cloud client for the team's site. */
import type { Args, Command, Result } from './cli.ts'
import { SITE, adf, connect, invalid as malformed, type Json, type Product } from './atlassian.ts'
import { ToolError, age, iso, line, paragraphs } from './core.ts'
import { naming } from './gitlab.ts'
import { config } from './settings.ts'

const JIRA: Product = { name: 'Jira', api: 'rest/api/3', me: 'myself', verify: 'mgr jira' }
const KEYS = config.atlassian?.jiraProjects ?? []
const EXAMPLE = (KEYS[0] ?? 'APP') + '-123'
const FIELDS = 'summary,status,assignee,updated'
const KEY = /^[A-Za-z][A-Za-z0-9]+-\d+$/
type Ticket = {
  key: string, title: string, status: string, assignee: string, updated_at: string, url: string,
  description: string, comments: string[], mrs: string[]
}

function invalid(): never {
  malformed(JIRA)
}

function ticket(issue: Json): Ticket {
  const f = issue?.fields
  if (typeof issue?.key !== 'string' || !KEY.test(issue.key) || !f?.status?.name ||
      typeof f.summary !== 'string' || !Number.isFinite(Date.parse(f.updated))) invalid()
  return {
    key: issue.key, title: line(f.summary, 160), status: line(f.status.name),
    assignee: line(f.assignee?.displayName || 'unassigned', 80), updated_at: iso(f.updated),
    url: `${SITE}/browse/${issue.key}`, description: paragraphs(adf(f.description)), comments: [], mrs: [],
  }
}

function brief(t: Ticket): string {
  return `${t.key}  ${t.status}  ${t.title}\n    ${t.assignee} · ${age(t.updated_at)}\n    ${t.url}`
}

async function jira({ positionals }: Args): Promise<Result> {
  const query = positionals.join(' ')
  const problems: ToolError[] = []
  const get = await connect(JIRA)
  if (KEY.test(query)) {
    const path = 'issue/' + query.toUpperCase()
    const data = ticket(await get(path, { fields: FIELDS + ',description' }))
    try {
      const { comments } = await get(path + '/comment', { maxResults: '10', orderBy: '-created' })
      if (!Array.isArray(comments)) invalid()
      for (const comment of comments.slice(0, 10)) {
        if (!Number.isFinite(Date.parse(comment?.created))) invalid()
        data.comments.push(`${line(comment.author?.displayName, 80)}, ${age(iso(comment.created))}: ${paragraphs(adf(comment.body), 1200)}`)
      }
    } catch (e) {
      if (!(e instanceof ToolError)) throw e
      problems.push(new ToolError('Comments: ' + e.message, e.fix, e.kind, e.verify))
    }
    const before = problems.length
    data.mrs = await naming(data.key, problems)
    const mrs = data.mrs.length ? data.mrs.join('\n') : problems.length > before ? 'unknown' : 'none'
    const text = [brief(data) + '\n' + (data.description || 'No description'), 'MRs that name it\n' + mrs,
      'Comments, newest first', ...data.comments].join('\n\n')
    return { data, text, problems }
  }
  const filter = query ? `text ~ "${query.replace(/["\\]/g, '\\$&')}"` : 'assignee = currentUser() AND statusCategory != Done'
  const jql = `project in (${KEYS.join(', ')}) AND ${filter} ORDER BY updated DESC`
  const { issues } = await get('search/jql', { jql, maxResults: '50', fields: FIELDS })
  if (!Array.isArray(issues)) invalid()
  const data = issues.slice(0, 50).map(ticket)
  if (data.length === 50)
    problems.push(new ToolError('Only the 50 most recently updated tickets are shown', 'Narrow the search.', 'LIMIT'))
  return { data, text: data.map(brief).join('\n') || 'No ticket matches.', problems }
}

export const commands: Command[] = [{
  name: 'jira', summary: 'Your active tickets, a Jira search or one ticket', usage: '[QUERY ...]', max: Infinity, run: jira,
  help: `  mgr jira                 Your active tickets in ${KEYS.join(', ') || 'the projects of config.ts'}
  mgr jira rate limit      Search all assignees and statuses (up to 50 tickets)
  mgr jira ${EXAMPLE.padEnd(15)} Description, newest 10 comments and team MRs naming this key
GitLab searches titles and descriptions. Branch-only references are missed.
Set JIRA_TOKEN privately. ATATT tokens also need JIRA_EMAIL, ATLASSIAN_EMAIL or git config user.email.
Optional defaults come from the envFiles in config.ts.
This command only reads. Use the Jira website to edit tickets.`,
}]
