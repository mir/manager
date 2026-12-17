/** Read-only Confluence Cloud search and page reader for the team's site. */
import type { Args, Command, Result } from './cli.ts'
import { SITE, adf, connect, invalid as malformed, type Json, type Product } from './atlassian.ts'
import { ToolError, age, iso, line, paragraphs } from './core.ts'

const WIKI = SITE + '/wiki'
const CONFLUENCE: Product = { name: 'Confluence', api: 'wiki/rest/api', me: 'user/current', verify: 'mgr confluence --help' }
const PAGE_LENGTH = 30_000
type Hit = { id: string, title: string, space: string, updated_at: string, url: string, excerpt: string }

function invalid(): never {
  malformed(CONFLUENCE)
}

function misuse(message: string, fix: string): never {
  throw new ToolError(message, fix, 'USAGE', 'mgr confluence --help')
}

/** Page ID from a bare ID, a page or blog link, or a short /wiki/x/ link. */
function pageId(query: string): string | undefined {
  if (/^\d{5,}$/.test(query)) return query
  if (!/^https?:\/\//i.test(query)) return
  if (URL.canParse(query)) {
    const url = new URL(query)
    if (url.origin === SITE) {
      const id = url.pathname.match(/^\/wiki\/spaces\/[^/]+\/(?:pages|blog)\/(?:[\w-]+\/)*?(\d{5,})(?:\/|$)/)?.[1] ??
        url.searchParams.get('pageId')
      if (id && /^\d+$/.test(id)) return id
      // Short links encode the ID as little-endian bytes in URL-safe base64.
      const tiny = url.pathname.match(/^\/wiki\/x\/([\w-]+)$/)?.[1]
      if (tiny) return String(Buffer.from(tiny, 'base64url').reduceRight((id, byte) => id * 256n + BigInt(byte), 0n))
    }
  }
  misuse('Not a Confluence page link', `Use a page link from ${WIKI}, a page ID or search words.`)
}

function link(path: unknown): string {
  if (typeof path !== 'string' || !path.startsWith('/')) invalid()
  return WIKI + path
}

// Search marks matched words with @@@hl@@@ and escapes HTML.
function plain(value: unknown): string {
  return String(value ?? '').replace(/@@@(?:end)?hl@@@/g, '').replace(/&(quot|#39|lt|gt|amp);/g,
    (_, name: string) => ({ quot: '"', '#39': "'", lt: '<', gt: '>', amp: '&' })[name]!)
}

function hit(r: Json): Hit {
  if (typeof r?.content?.id !== 'string' || !Number.isFinite(Date.parse(r.lastModified))) invalid()
  return {
    id: r.content.id, title: line(plain(r.title), 160), space: line(plain(r.resultGlobalContainer?.title), 80),
    updated_at: iso(r.lastModified), url: link(r.url), excerpt: line(plain(r.excerpt), 300),
  }
}

function brief(h: Hit): string {
  return [h.title, `${h.space} · ${age(h.updated_at)} · ${h.id}`, h.url, h.excerpt].filter(Boolean).join('\n    ')
}

function body(content: Json): string {
  try {
    return adf(JSON.parse(content.body.atlas_doc_format.value))
  } catch { invalid() }
}

async function page(id: string): Promise<Result> {
  const problems: ToolError[] = []
  const get = await connect(CONFLUENCE)
  const p = await get('content/' + id, { expand: 'space,version,ancestors,body.atlas_doc_format' })
  if (typeof p.title !== 'string' || !Number.isFinite(Date.parse(p.version?.when))) invalid()
  const full = body(p)
  const comments: string[] = []
  try {
    const { results } = await get(`content/${id}/child/comment`,
      { expand: 'history,body.atlas_doc_format', depth: 'all', limit: '100' })
    if (!Array.isArray(results)) invalid()
    if (results.some(c => !Number.isFinite(Date.parse(c?.history?.createdDate)))) invalid()
    results.sort((a, b) => Date.parse(b.history.createdDate) - Date.parse(a.history.createdDate))
    for (const c of results.slice(0, 10))
      comments.push(`${line(c.history.createdBy?.displayName, 80)}, ${age(iso(c.history.createdDate))}: ${paragraphs(body(c), 1200)}`)
  } catch (e) {
    if (!(e instanceof ToolError)) throw e
    problems.push(new ToolError('Comments: ' + e.message, e.fix, e.kind, e.verify))
  }
  const text = paragraphs(full, PAGE_LENGTH)
  if (text.endsWith(' …'))
    problems.push(new ToolError('The page is longer than shown', 'Open the page link for the rest.', 'LIMIT'))
  const data = {
    id, title: line(p.title, 160), space: line(p.space?.name, 80),
    parents: (p.ancestors ?? []).map((a: Json) => line(a?.title, 160)),
    updated_at: iso(p.version.when), updated_by: line(p.version.by?.displayName, 80),
    url: link(p._links?.webui), text, comments,
  }
  const head = [data.title, [data.space, ...data.parents].join(' › '),
    `updated ${age(data.updated_at)} by ${data.updated_by || 'unknown'}`, data.url].join('\n    ')
  const sections = [head, text || 'No text on this page.']
  if (comments.length) sections.push('Comments, newest first', ...comments)
  return { data, text: sections.join('\n\n'), problems }
}

async function confluence({ positionals, flags }: Args): Promise<Result> {
  const query = positionals.join(' ').trim()
  const id = pageId(query)
  if (id) return page(id)
  const limit = Number(flags.limit ?? 10)
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) misuse('--limit must be from 1 to 50', 'Choose a smaller number.')
  const quote = (s: string) => `"${s.replace(/["\\]/g, '\\$&')}"`
  const cql = [`siteSearch ~ ${quote(query)}`, 'type in (page, blogpost)',
    ...(flags.space ? [`space = ${quote(String(flags.space))}`] : []),
    ...(flags.mine ? ['contributor = currentUser()'] : [])].join(' AND ') +
    (flags.recent ? ' ORDER BY lastmodified DESC' : '')
  const get = await connect(CONFLUENCE)
  const { results, totalSize } = await get('search', { cql, limit: String(limit) })
  if (!Array.isArray(results)) invalid()
  const pages = results.slice(0, limit).map(hit)
  const total = Number(totalSize) || pages.length
  const text = pages.length ? [...pages.map(brief), `Showing ${pages.length} of ${total} matches.`].join('\n') : 'No page matches.'
  return { data: { total, pages }, text }
}

export const commands: Command[] = [{
  name: 'confluence', summary: 'Search Confluence or read one page', usage: 'QUERY|PAGE', min: 1, max: Infinity, run: confluence,
  options: { space: 'string', mine: 'boolean', recent: 'boolean', limit: 'string' },
  help: `  mgr confluence laptop setup              Best matches across all spaces you can read
  mgr confluence roadmap --space TEAM      Only one space, by its key
  mgr confluence planning --mine --recent  Pages you contributed to, newest edit first
  mgr confluence PAGE                      Text and newest 10 comments, from a page link or ID
  --limit N                                Show up to N matches (default 10, at most 50)
Uses the same Atlassian sign-in as mgr jira. See mgr jira --help for its setup.
This command only reads. Images, attachments and macro output are not shown.`,
}]
