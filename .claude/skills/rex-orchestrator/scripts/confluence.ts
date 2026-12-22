/** Search inside Confluence with acli, which can only list spaces and open single pages. Read-only. */
import type { Command, Result } from './cli.ts'
import { safeUrl } from './config.ts'
import { ToolError, line, matches, run, type Json } from './core.ts'

const AT_ONCE = 8
// acli refuses more in one call and has no paging.
const SPACES = 250

type Page = { id: string, title: string, updated: string, text: string, url?: string, children: { id: string, title: string }[] }
type Read = (id: string) => Promise<Page>
export type Walk = { pages: Page[], failed: string[], left: number }

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', hellip: '…' }

/** Confluence storage format as one line of text. */
export function plain(html: string): string {
  return html.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, code) => code.replace(/&/g, '&amp;').replace(/</g, '&lt;')).replace(/<[^>]*>/g, ' ')
    .replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (whole, dec, hex, name) => {
      const code = dec ? Number(dec) : hex ? parseInt(hex, 16) : undefined
      if (code !== undefined) return code <= 0x10ffff ? String.fromCodePoint(code) : ' '
      return entities[name] ?? whole
    }).replace(/\s+/g, ' ').trim()
}

async function acli(...args: string[]): Promise<Json> {
  const out = await run('acli', ['confluence', ...args, '--json'], { timeout: 25_000 })
  try { return JSON.parse(out) }
  catch { throw new ToolError('acli printed no JSON', 'Check acli confluence auth status, then acli --version.', 'COMMAND', 'acli confluence auth status') }
}

const readPage: Read = async id => {
  const p = await acli('page', 'view', '--id', id, '--include-direct-children', '--include-version', '--body-format', 'storage')
  const children = Array.isArray(p.directChildren) ? p.directChildren : p.directChildren?.results ?? []
  const url = p._links?.base && p._links.webui ? safeUrl(p._links.base + p._links.webui) : undefined
  return {
    id: String(p.id), title: String(p.title ?? ''), updated: String(p.version?.createdAt ?? '').slice(0, 10),
    text: plain(String(p.body?.storage?.value ?? '')), ...(url && { url }),
    children: children.map((c: Json) => ({ id: String(c.id), title: String(c.title ?? '') })),
  }
}

/** Read a page and everything below it, pages with a matching title first, until done or out of time or pages. */
export async function walk(root: string, query: string, most: number, until: number, read: Read = readPage): Promise<Walk> {
  const queue = [root], known = new Set(queue), pages: Page[] = [], failed: string[] = []
  let active = 0, denied: ToolError | undefined
  const anyWord = query.toLowerCase().split(/\s+/)
  const worker = async (): Promise<void> => {
    while (!denied && Date.now() < until) {
      if (pages.length + failed.length + active >= most) return
      const id = queue.shift()
      if (!id) {
        if (!active) return
        await new Promise(resolve => { setTimeout(resolve, 20) })
        continue
      }
      active++
      try {
        const page = await read(id)
        pages.push(page)
        for (const c of page.children) {
          if (known.has(c.id)) continue
          known.add(c.id)
          if (anyWord.some(w => c.title.toLowerCase().includes(w))) queue.unshift(c.id)
          else queue.push(c.id)
        }
      } catch (e) {
        if (!(e instanceof ToolError)) throw e
        if (e.kind === 'AUTH' || id === root) denied = e
        failed.push(id)
      } finally { active-- }
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, worker))
  if (denied) throw denied
  return { pages, failed, left: queue.length }
}

/** The text around the first place where a query word appears. */
export function snippet(text: string, query: string, size = 240): string {
  const lower = text.toLowerCase()
  const at = Math.min(...query.toLowerCase().split(/\s+/).map(w => lower.indexOf(w)).filter(i => i >= 0))
  if (!Number.isFinite(at)) return ''
  const from = Math.max(0, at - 80)
  return (from ? '…' : '') + line(text.slice(from, from + size), size) + (from + size < text.length ? '…' : '')
}

export function pickSpace(spaces: Json[], name: string): Json {
  const same = (x: unknown) => String(x ?? '').toLowerCase() === name.toLowerCase()
  const exact = spaces.filter(s => same(s.key)).concat(spaces.filter(s => !same(s.key) && same(s.name)))
  if (exact.length) return exact[0]
  const near = spaces.filter(s => matches(name, s.key, s.name))
  if (near.length === 1) return near[0]
  throw new ToolError(`${near.length || 'No'} spaces match "${line(name, 60)}"${near.length ? ': ' + near.slice(0, 10).map(s => `${s.key} (${line(s.name, 50)})`).join(', ') : ''}`,
    'Use a space key from mgr confluence, or the ID of a page, the number in its link.', 'USAGE', 'mgr confluence')
}

async function confluence({ positionals: [where, query], flags }: { positionals: string[], flags: Json }): Promise<Result> {
  let root = where
  let name = `page ${where}`
  if (!where || !/^\d+$/.test(where)) {
    // --keys is ignored by acli, so choose here.
    const spaces: Json[] = (await acli('space', 'list', '--type', 'global', '--limit', String(SPACES))).results ?? []
    const problems = spaces.length < SPACES ? [] : [new ToolError(`acli lists only ${SPACES} spaces, so some are missing`,
      'Search below a page instead: use the number in its link.', 'INCOMPLETE', 'mgr confluence --help')]
    if (!where) {
      const rows = spaces.map(s => ({ key: String(s.key), name: line(s.name), homepage: String(s.homepageId ?? '') }))
      return { data: rows, text: rows.map(r => `${r.key.padEnd(16)}  ${r.name}`).join('\n'), problems }
    }
    let space: Json
    try { space = pickSpace(spaces, where) }
    catch (e) { if (problems.length) throw problems[0]; throw e }
    if (!space.homepageId) throw new ToolError(`Space ${space.key} has no homepage to start from`, 'Use the ID of one of its pages.', 'USAGE', 'mgr confluence')
    root = String(space.homepageId)
    name = `${space.key} (${line(space.name)})`
  }
  if (!query?.trim()) throw new ToolError('Give words to search for', 'For example: mgr confluence DOCS "rate limit".', 'USAGE', 'mgr confluence --help')
  const { pages, failed, left } = await walk(root, query, Number(flags.pages), Date.now() + Number(flags.seconds) * 1000)
  const found = pages.filter(p => matches(query, p.title, p.text))
    .sort((a, b) => Number(matches(query, b.title)) - Number(matches(query, a.title)) || b.updated.localeCompare(a.updated))
  const rows = found.slice(0, Number(flags.limit)).map(p => ({
    id: p.id, title: line(p.title), updated: p.updated, ...(p.url && { url: p.url }), snippet: snippet(p.text, query),
  }))
  const text = rows.flatMap(r => [`${r.id}  ${r.title}  (updated ${r.updated || 'unknown'})`, ...(r.url ? ['  ' + r.url] : []), ...(r.snippet ? ['  ' + r.snippet] : [])])
  text.push(`${found.length} of ${pages.length} pages read in ${name} match${found.length > rows.length ? `, ${rows.length} shown` : ''}.`)
  const problems: ToolError[] = []
  if (left) problems.push(new ToolError(`At least ${left} more pages were not read, so a match may be missing`,
    'Raise --seconds or --pages (over 100 seconds, run it in the background), or search below one page by its ID.', 'INCOMPLETE', 'mgr confluence --help'))
  if (failed.length) problems.push(new ToolError(`${failed.length} pages could not be read: ${failed.slice(0, 5).join(', ')}`,
    'You may lack access. Open one in the browser to check.', 'INCOMPLETE', `acli confluence page view --id ${failed[0]}`))
  return { data: { pagesRead: pages.length, notRead: left, failed, matches: found.length, items: rows }, text: text.join('\n'), problems }
}

export const commands: Command[] = [{
  name: 'confluence', usage: '[SPACE|PAGE_ID QUERY]', max: 2,
  options: {
    limit: { type: 'integer', min: 1, max: 100, default: 20, help: 'Show up to N matching pages' },
    seconds: { type: 'integer', min: 5, max: 600, default: 50, help: 'Stop reading after this long' },
    pages: { type: 'integer', min: 1, max: 5000, default: 1000, help: 'Read at most N pages' },
  },
  summary: 'Search the text of a Confluence space, or list the spaces', run: confluence,
  help: `Read-only. Uses the acli sign-in, so it works without an MCP server.
Without arguments it lists the shared spaces. SPACE is a key or name; PAGE_ID searches that page and all below it.
A page matches when its title and text together contain every word of QUERY.
It opens every page below the start, about 300 a minute, so for a big space give a PAGE_ID. Pages whose title
matches are opened first. Pages outside the homepage tree and text included from other pages are not searched.
A PROBLEM means some pages were not read: then no match does not mean there is none.
Read a whole page with acli confluence page view --id PAGE_ID --body-format storage --json.
  mgr confluence DOCS "rate limit"
  mgr confluence 123456789 "release checklist" --seconds 90`,
}]
