/** Read-only GitLab queries. A failed project or deployment lookup leaves other results intact. */
import type { Args, Command, Result } from './cli.ts'
import { GITLAB as HOST, ToolError, age, configured, iso, line, matches, paragraphs, requireTool, run, safeUrl } from './core.ts'
import { config } from './settings.ts'

const PROJECTS = config.gitlab?.projects ?? []
const TEAM = new Map(PROJECTS.map(p => [p.path, p.production ?? null]))
const NAMES = PROJECTS.map(p => p.path.split('/').at(-1)!)
const EXAMPLE = NAMES[0] ?? 'shop'
const STATUS = `glab auth status --hostname ${HOST}`
const FIELDS = `iid title draft state webUrl sourceBranch targetBranch updatedAt mergedAt detailedMergeStatus
  mergeCommitSha diffHeadSha author{name username} labels{nodes{title}} headPipeline{status path} project{fullPath}
  reviewers{nodes{username mergeRequestInteraction{reviewState}}}`

type Json = Record<string, any>
export type MergeRequest = ReturnType<typeof mergeRequest>
type Release = {
  pipelines: string[]
  environments: Record<string, string>
  production: string | null
  unknown: string | null
}

function failure(reason: string): ToolError {
  if (/401|unauthenticated|unauthorized|not logged in|authentication required|auth login|invalid.token/i.test(reason))
    return new ToolError('GitLab login required', `Run glab auth login --hostname ${HOST} in your terminal.`, 'AUTH', STATUS)
  if (/403|forbidden|permission denied|access denied/i.test(reason))
    return new ToolError('GitLab denied access (403)', 'Check your account and ask the project owner for read access.', 'FORBIDDEN', STATUS)
  if (/404|not found/i.test(reason))
    return new ToolError('GitLab project or MR missing or private', 'Check the project path, MR number and account access.', 'NOT_FOUND', STATUS)
  if (/429|rate limit/i.test(reason))
    return new ToolError('GitLab rate limit reached', 'Retry in a minute.', 'RATE_LIMITED')
  return new ToolError('GitLab API request failed', `Check the VPN and your glab login for ${HOST}.`, 'GITLAB', STATUS)
}

function invalid(): never {
  throw new ToolError('Unexpected response from GitLab', 'Check VPN access and the glab version, then retry.', 'RESPONSE', STATUS)
}

function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) invalid()
  return iso(value)
}

async function api(...args: string[]): Promise<Json> {
  const raw = await run('glab', ['api', '--hostname', HOST, ...args], { timeout: args[0] === 'graphql' ? 45_000 : 30_000 })
  try {
    return JSON.parse(raw, (_, value) => typeof value === 'string' ? value.replace(/\bATATT[\w.=-]+/g, '[redacted]') : value)
  } catch {
    invalid()
  }
}

function rows(value: unknown): Json[] {
  if (!Array.isArray(value) || !value.every(v => v && typeof v === 'object')) invalid()
  return value
}

async function rest(path: string): Promise<Json[]> {
  return rows(await api(path))
}

async function graphql(root: string, selection: string, problems: ToolError[]): Promise<Json> {
  const got = await api('graphql', '-f', `query=query{${root}{ ${selection} }}`)
  if (!got) invalid()
  const user = root === 'currentUser'
  const result = user ? got.data?.currentUser : got.data?.project
  if (got.errors?.length) {
    const error = failure(String(got.errors[0]?.message))
    if (!result) throw error
    problems.push(error)
  }
  if (result === null) throw failure(user ? '401' : '404')
  return result ?? invalid()
}

function projectPath(name: string): string {
  const path = [...TEAM.keys()].find(p => p.endsWith('/' + name)) ?? name
  if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(path) || path.split('/').some(s => s === '.' || s === '..'))
    throw new ToolError('Invalid GitLab project', `Use ${['group/project', ...NAMES].join(' or ')}.`, 'USAGE')
  return path
}

function mergeRequest(m: Json) {
  if (!m.project?.fullPath || !/^\d+$/.test(m.iid) || !m.state) invalid()
  const open = m.state === 'opened'
  const pipeline = m.headPipeline
  const reviewers = Object.fromEntries(rows(m.reviewers?.nodes).map(r =>
    [line(r.username), line(r.mergeRequestInteraction?.reviewState || 'unknown').toLowerCase()]))
  return {
    ref: `${line(m.project.fullPath)}!${m.iid}`,
    title: line(m.title, 160),
    state: open && m.draft ? 'draft' : line(m.state),
    author: line(m.author?.name || 'unknown', 60),
    branch: line(m.sourceBranch, 255),
    target: line(m.targetBranch, 255),
    updated_at: timestamp(m.updatedAt),
    url: safeUrl(line(m.webUrl, 2048)) ?? '',
    merged_at: m.mergedAt ? timestamp(m.mergedAt) : null,
    merge_status: open ? line(m.detailedMergeStatus ?? '').toLowerCase() : null,
    pipeline: line(pipeline?.status ?? '').toLowerCase() || null,
    pipeline_url: pipeline?.path ? safeUrl(`https://${HOST}${line(pipeline.path, 2048)}`) ?? null : null,
    reviewers,
    labels: rows(m.labels?.nodes).map(l => line(l.title, 60)),
    merge_commit: m.mergedAt ? line(m.mergeCommitSha || m.diffHeadSha || '') || null : null,
  }
}

function problem(where: string, error: unknown): ToolError {
  if (!(error instanceof ToolError)) throw error
  return new ToolError(`${where}: ${error.message}`, error.fix, error.kind, error.verify)
}

async function list(root: string, name: string, all: boolean, problems: ToolError[]): Promise<MergeRequest[]> {
  const selection = `${name}(first:100, sort:UPDATED_DESC${all ? '' : ', state:opened'}){ count nodes{ ${FIELDS} } }`
  try {
    const page = (await graphql(root, selection, problems))[name]
    if (page?.count > 100)
      problems.push(new ToolError(`${root}: only the 100 most recently updated of ${Number(page.count)} MRs were read`,
        'Narrow the project or use glab to page through older results.', 'LIMIT'))
    return rows(page?.nodes).map(mergeRequest)
  } catch (e) {
    problems.push(problem(root, e))
    return []
  }
}

function brief(m: MergeRequest): string {
  const reviews = Object.entries(m.reviewers).map(([name, state]) => `${name} ${state}`).join(', ')
  const facts = [m.state, m.author, `CI ${m.pipeline || 'unknown'}`, m.merge_status,
    reviews && `reviewers: ${reviews}`, m.labels.length && `labels: ${m.labels.join(', ')}`, age(m.updated_at)]
  return `${m.ref}  ${m.title}\n    ${facts.filter(Boolean).join(' · ')}\n    ${m.url}`
}

async function mrs({ positionals, flags }: Args): Promise<Result> {
  configured('gitlab')
  const limit = Number(flags.limit ?? 30)
  if (!/^\d+$/.test(String(flags.limit ?? 30)) || !Number.isSafeInteger(limit) || limit < 1)
    throw new ToolError('Invalid --limit', 'Use a positive integer.', 'USAGE')
  const problems: ToolError[] = []
  const project = String(flags.project ?? '')
  const mine = flags.mine ? 'authoredMergeRequests' : flags.review ? 'reviewRequestedMergeRequests' : undefined
  let found: MergeRequest[]
  if (mine) {
    found = (await list('currentUser', mine, !!flags.all, problems)).filter(m => m.ref.includes(project))
  } else {
    const paths = project ? [projectPath(project)] : [...TEAM.keys()]
    requireTool('glab')
    const lists = await Promise.all(paths.map(p => list(`project(fullPath:"${p}")`, 'mergeRequests', !!flags.all, problems)))
    found = lists.flat().sort((a, b) => b.updated_at.localeCompare(a.updated_at))
  }
  found = found.filter(({ reviewers, ...rest }) => matches(positionals[0], ...Object.values(rest), ...Object.entries(reviewers).flat()))
  const data = found.slice(0, limit)
  const more = found.length > limit ? `\n${found.length - limit} more: use --limit or a query` : ''
  return { data, problems, text: data.length ? data.map(brief).join('\n') + more : problems.length ? '' : 'No MR matches.' }
}

async function release(m: MergeRequest, problems: ToolError[]): Promise<Release> {
  const [path, iid] = m.ref.split('!')
  const base = `projects/${encodeURIComponent(path)}`
  const since = m.merged_at!
  const out: Release = { pipelines: [], environments: Object.create(null), production: TEAM.get(path) ?? null, unknown: null }
  if (!m.merge_commit) {
    out.unknown = 'GitLab provided no merge or head SHA'
    problems.push(new ToolError(out.unknown, 'Check the merged commit in GitLab.', 'RESPONSE'))
    return out
  }
  try {
    const runs = await rest(`${base}/pipelines?sha=${encodeURIComponent(m.merge_commit)}&per_page=5`)
    out.pipelines = runs.map(p => `${line(p.status)} ${safeUrl(line(p.web_url, 2048)) ?? ''}`)
  } catch (e) {
    problems.push(problem('pipelines', e))
  }
  try {
    const deployments = await rest(`${base}/deployments?order_by=updated_at&sort=desc&per_page=100&updated_after=${since}`)
    if (deployments.length === 100) out.unknown = 'only the last 100 deployments were looked at'
    for (const d of deployments.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))) {
      const name = line(d.environment?.name)
      if (!name || !d.status) invalid()
      const at = timestamp(d.created_at)
      if (at < since || out.environments[name]?.startsWith('success')) continue
      if (d.sha !== m.merge_commit) {
        if (d.status !== 'success') continue
        if (!/^\d+$/.test(d.id)) invalid()
        const included = await rest(`${base}/deployments/${d.id}/merge_requests?per_page=100`)
        if (!included.some(x => String(x.iid) === iid)) continue
      }
      out.environments[name] = `${line(d.status)} ${age(at)}`
    }
  } catch (e) {
    const error = problem('deployments', e)
    problems.push(error)
    out.unknown = error.kind === 'FORBIDDEN' ? 'deployments are not readable with this account' : 'deployment lookup incomplete'
  }
  return out
}

async function mr({ positionals: [ref] }: Args): Promise<Result> {
  configured('gitlab')
  const site = `https://${HOST}/`
  const match = /^([\w./-]+?)(?:!|\/-\/merge_requests\/)(\d+)(?:[/?#].*)?$/.exec(ref.startsWith(site) ? ref.slice(site.length) : ref)
  if (!match) throw new ToolError('Invalid MR reference', `Use '${EXAMPLE}!12', 'group/project!12' or its URL. Quote ! in zsh.`, 'USAGE')
  const path = projectPath(match[1])
  const problems: ToolError[] = []
  const found = await graphql(`project(fullPath:"${path}")`, 
    `mergeRequest(iid:"${match[2]}"){ ${FIELDS} notes(filter:ONLY_COMMENTS, last:5){nodes{body createdAt author{name}}} }`, problems)
  if (!found.mergeRequest) throw failure('404')
  const m = mergeRequest(found.mergeRequest)
  const after = m.merged_at ? await release(m, problems) : null
  const lines = [brief(m), `    ${m.branch} -> ${m.target}`, `    pipeline ${m.pipeline_url ?? 'unknown'}`]
  if (after && m.merged_at) {
    const where = Object.entries(after.environments).map(([name, status]) => `${name} ${status}`).join(', ')
    const production = after.production ? `; production is \`${after.production}\`` : ''
    lines.push(`    merged ${age(m.merged_at)}, then: ${after.pipelines.join(', ') || (problems.length ? 'unknown' : 'no pipeline')}`)
    lines.push(`    deployments: ${where || (after.unknown ? 'unknown' : 'none recorded')}${production}`)
    if (after.unknown) lines.push(`    ${after.unknown}`)
  }
  // The query takes the last five. Show the newest first.
  const comments = rows(found.mergeRequest.notes?.nodes).map(n =>
    ({ author: line(n.author?.name || 'unknown', 60), at: timestamp(n.createdAt), text: paragraphs(n.body, 1200) }))
    .sort((a, b) => b.at.localeCompare(a.at))
  lines.push(comments.length ? '\nComments, newest first (up to 5)' : '\nNo comments')
  for (const c of comments) lines.push(`${c.author}, ${age(c.at)}: ${c.text}`)
  return { data: { mr: m, after_merge: after, comments }, text: lines.join('\n'), problems }
}

/** GitLab searches titles and descriptions, so branch-only references cannot be discovered. */
export async function naming(key: string, problems: ToolError[]): Promise<string[]> {
  const out: string[] = []
  const pattern = new RegExp(`(?<![A-Za-z0-9])${key}(?!\\d)`, 'i')
  try {
    requireTool('glab')
  } catch (e) {
    problems.push(problem('linked MRs', e))
    return out
  }
  for (const path of TEAM.keys()) {
    try {
      const query = `state=all&in=title,description&search=${encodeURIComponent(key)}&per_page=50`
      const found = await rest(`projects/${encodeURIComponent(path)}/merge_requests?${query}`)
      for (const m of found) {
        const title = pattern.test(`${m.title} ${m.source_branch}`)
        if (!title && !pattern.test(m.description ?? '')) continue
        const where = title ? '' : ', only in its description'
        out.push(`${path}!${line(m.iid)}  ${line(m.state)}  ${line(m.title, 120)}  (${age(timestamp(m.updated_at))}${where})`)
      }
    } catch (e) {
      problems.push(problem(path, e))
    }
  }
  return out
}

export const commands: Command[] = [
  {
    name: 'mrs', summary: 'Open merge requests for the team or your account', usage: '[QUERY]', max: 1, run: mrs,
    options: { review: 'boolean', mine: 'boolean', project: 'string', all: 'boolean', limit: 'string' },
    help: `All query words must match. Defaults to the projects in config.ts: ${NAMES.join(', ') || 'none yet'}.
  --review            MRs requesting your review across projects
  --mine              Your MRs across projects
  --project PROJECT   group/project, or the last part of a configured one
  --all               Include merged and closed MRs
  --limit N           Show up to N matches (default 30)
  mgr mrs --review
  mgr mrs --all APP-123`,
  },
  {
    name: 'mr', summary: 'One merge request with reviews, labels, comments, CI and deployments', usage: 'PROJECT!NUMBER',
    min: 1, max: 1, run: mr,
    help: `Use '${EXAMPLE}!12', 'group/project!12' or a GitLab URL. Quote it because zsh expands !.
  mgr mr '${EXAMPLE}!12'
Only a successful production deployment counts as shipped. "None recorded" means unknown.
Comments are the newest five, shortened. Use glab for older ones, diffs and job logs.`,
  },
]
