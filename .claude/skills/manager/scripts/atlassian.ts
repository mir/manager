/** Shared read-only Atlassian Cloud access for Jira and Confluence. */
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { ToolError, WORK, age, configured, iso, line, paragraphs, run, which, type Json } from './core.ts'
import { config } from './settings.ts'

export const SITE = config.atlassian?.site ?? 'https://example.atlassian.net'
const TOKEN_HELP = 'Create an API token at https://id.atlassian.com/manage-profile/security/api-tokens and set JIRA_TOKEN privately in your shell. Set JIRA_EMAIL to your Atlassian account email.'
// api is the REST base under SITE. me is the path that identifies the signed-in account.
export type Product = { name: string, api: string, me: string, verify: string }

async function credentials(verify: string) {
  let token = process.env.JIRA_TOKEN?.trim()
  let email = process.env.JIRA_EMAIL?.trim() || process.env.ATLASSIAN_EMAIL?.trim()
  for (const file of config.atlassian?.envFiles ?? []) {
    if (token && (!token.startsWith('ATATT') || email)) break
    try {
      // No shell expansion, execution or changes to process.env.
      const source = await readFile(resolve(WORK, file), 'utf8')
      const vars = parseEnv(source.split(/\r?\n/).filter(s =>
        /^\s*(?:export\s+)?(?:JIRA_TOKEN|JIRA_EMAIL|ATLASSIAN_EMAIL)\s*=/.test(s)).join('\n'))
      token ||= vars.JIRA_TOKEN?.trim()
      email ||= vars.JIRA_EMAIL?.trim() || vars.ATLASSIAN_EMAIL?.trim()
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new ToolError(`Cannot read ${file}`, 'Check its permissions or set JIRA_TOKEN and JIRA_EMAIL in your shell.', 'CONFIG', verify)
    }
  }
  if (!token || /\s/.test(token))
    throw new ToolError('Missing or invalid JIRA_TOKEN', TOKEN_HELP, 'AUTH', verify)
  if (!token.startsWith('ATATT')) return { token, authorization: 'Bearer ' + token }
  if (!email && which('git')) {
    try {
      email = await run('git', ['config', 'user.email'], { timeout: 5000 })
    } catch { /* An explicit email works even without a configured git identity. */ }
  }
  if (!email || !/^[^\s:@]+@[^\s:@]+$/.test(email))
    throw new ToolError('This Atlassian token requires an account email', 'Set JIRA_EMAIL or ATLASSIAN_EMAIL to your Atlassian account email, or configure git config user.email.', 'AUTH', verify)
  return { token, authorization: 'Basic ' + Buffer.from(email + ':' + token).toString('base64') }
}

function failure({ name, verify }: Product, status: number): ToolError {
  const error = (kind: string, fix: string) => new ToolError(`${name} returned HTTP ${status}`, fix, kind, verify)
  if (status === 401) return error('AUTH', TOKEN_HELP)
  if (status === 403) return error('FORBIDDEN', `Check ${name} permissions and token scopes with your administrator.`)
  if (status === 404) return error('NOT_FOUND', 'Check the ticket key or page ID and your access. It may have moved or be private.')
  if (status === 429) return error('RATE_LIMITED', 'Wait a minute before retrying.')
  if (status >= 300 && status < 400) return error('REDIRECT', `Redirect refused. Check your connection and account access at ${SITE}.`)
  if (status === 400) return error('QUERY', 'Check the ticket key or page ID or try simpler search words.')
  return error('SERVER', `Check ${name} availability and retry.`)
}

export function invalid({ name, verify }: Product): never {
  throw new ToolError(`Unexpected response from ${name}`, `Check your account and connectivity at ${SITE}.`, 'RESPONSE', verify)
}

/** Verify the account, then return a read-only JSON getter for one product. */
export async function connect(product: Product) {
  configured('atlassian')
  const { name, verify } = product
  const { token, authorization } = await credentials(verify)
  const encoded = authorization.split(' ')[1]
  async function get(path: string, params: Record<string, string> = {}): Promise<Json> {
    const url = new URL(`${SITE}/${product.api}/${path}`)
    url.search = new URLSearchParams(params).toString()
    const signal = AbortSignal.timeout(30_000)
    try {
      const response = await fetch(url, { headers: { authorization, accept: 'application/json' }, redirect: 'manual', signal })
      if (!response.ok) {
        await response.body?.cancel()
        throw failure(product, response.status)
      }
      // Do not forward error bodies, headers, or echoed credentials to the CLI.
      const answer = JSON.parse(await response.text(), (_, v) => typeof v === 'string'
        ? v.replaceAll(encoded, '[redacted]').replaceAll(token, '[redacted]').replace(/\bATATT[\w.=-]+/g, '[redacted]') : v)
      if (!answer || typeof answer !== 'object' || Array.isArray(answer)) invalid(product)
      return answer
    } catch (e) {
      if (e instanceof ToolError) throw e
      if (e instanceof SyntaxError) invalid(product)
      throw new ToolError(signal.aborted ? `${name} request timed out` : `Cannot reach ${name}`,
        `Check VPN, DNS and TLS connectivity to ${SITE} and retry.`, signal.aborted ? 'TIMEOUT' : 'NETWORK', verify)
    }
  }
  // Both products may silently return an anonymous empty search for invalid credentials.
  const me = await get(product.me)
  if (!me.accountId || me.active === false) throw failure(product, 401)
  return get
}

/** One comment as text. Jira and Confluence name the author and date differently. */
export function comment(author: Json | undefined, at: string, body: string): string {
  return `${line(author?.displayName, 80)}, ${age(iso(at))}: ${paragraphs(body, 1200)}`
}

/** Render Atlassian Document Format, keeping paragraph breaks and inline spacing. */
export function adf(node?: Json | string, depth = 0): string {
  if (typeof node === 'string') return node
  if (!node || depth > 64) return ''
  const attrs = node.attrs ?? {}
  const children: string[] = Array.isArray(node.content) ? node.content.map((c: Json) => adf(c, depth + 1)) : []
  const text = children.join('')
  switch (node.type) {
    case 'text': {
      const href = node.marks?.find((m: Json) => m?.type === 'link')?.attrs?.href
      const text = node.text ?? ''
      return href && /^https?:/.test(href) && href !== text.trim() ? `${text} (${href})` : text
    }
    case 'hardBreak': return '\n'
    case 'mention': case 'status': return attrs.text || attrs.displayName || ''
    case 'emoji': return attrs.text || attrs.shortName || ''
    case 'inlineCard': case 'blockCard': return attrs.url || ''
    case 'media': return attrs.alt || ''
    case 'rule': return '\n\n'
    case 'bulletList': case 'orderedList': case 'taskList':
      return children.map((item, i) => (node.type === 'orderedList' ? `${Number(attrs.order || 1) + i}. ` : '- ') + item.trim()).join('\n\n')
    case 'tableRow': return children.join(' | ')
    case 'doc': case 'table': case 'listItem': case 'tableCell': case 'tableHeader': case 'panel': case 'blockquote':
      return children.join('\n\n')
    default: return text
  }
}
