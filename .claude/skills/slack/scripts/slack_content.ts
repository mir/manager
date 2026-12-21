// What a message says: its text plus what bots and shares put in attachments and blocks, and what is left out.
import type { Json } from './core.ts'

const PART = 1500

export type Content = { attached: string[], files: Json[], notShown: string[] }

function clip(s: string): string {
  const chars = Array.from(s.trim())
  return chars.length > PART ? chars.slice(0, PART).join('') + '…' : chars.join('')
}

function words(t: Json | undefined): string {
  return typeof t?.text === 'string' ? t.text : ''
}

// rich_text elements nest sections, lists, quotes and code blocks of inline elements.
function rich(e: Json): string {
  switch (e.type) {
    case 'text': return e.text ?? ''
    case 'link': return e.text ? `<${e.url}|${e.text}>` : `<${e.url}>`
    case 'user': return `<@${e.user_id}>`
    case 'usergroup': return `<!subteam^${e.usergroup_id}>`
    case 'channel': return `<#${e.channel_id}>`
    case 'emoji': return `:${e.name}:`
    case 'broadcast': return `@${e.range}`
    case 'date': return e.fallback ?? ''
    case 'rich_text_list': return (e.elements ?? []).map((x: Json) => '• ' + rich(x)).join('\n')
    default: return Array.isArray(e.elements) ? e.elements.map(rich).join('') + (e.type === 'rich_text_section' ? '' : '\n') : ''
  }
}

function blocks(list: Json[], out: string[], skipped: Map<string, number>): void {
  for (const b of list) {
    let s = ''
    switch (b.type) {
      case 'header': s = words(b.text); break
      case 'section': s = [words(b.text), ...(b.fields ?? []).map(words)].filter(Boolean).join('\n'); break
      case 'context': s = (b.elements ?? []).map((e: Json) => words(e) || e.alt_text || '').filter(Boolean).join(' · '); break
      case 'rich_text': s = (b.elements ?? []).map(rich).join('').trim(); break
      case 'markdown': s = b.text ?? ''; break
      case 'divider': case 'actions': continue
      default: skipped.set(b.type ?? 'unknown', (skipped.get(b.type ?? 'unknown') ?? 0) + 1); continue
    }
    if (s.trim()) out.push(s)
  }
}

function attachment(a: Json, skipped: Map<string, number>): string {
  if (a.is_share || a.is_msg_unfurl) {
    const who = a.author_name || a.author_subname || 'someone'
    return `Shared message from ${who}: ${a.text || a.fallback || ''}`
  }
  const parts: string[] = []
  if (a.from_url && !a.is_share) parts.push(`Link preview ${a.from_url}`)
  for (const s of [a.pretext, a.author_name, a.title && (a.title_link ? `<${a.title_link}|${a.title}>` : a.title), a.text])
    if (s) parts.push(s)
  for (const f of a.fields ?? []) if (f.title || f.value) parts.push([f.title, f.value].filter(Boolean).join(': '))
  if (Array.isArray(a.blocks)) blocks(a.blocks, parts, skipped)
  if (a.footer) parts.push(a.footer)
  if (!parts.length && a.fallback) parts.push(a.fallback)
  if (a.image_url || a.thumb_url) skipped.set('image', (skipped.get('image') ?? 0) + 1)
  return parts.join('\n')
}

/** Everything readable beyond m.text, without repeating it, and what could not be shown. */
export function content(m: Json): Content {
  const text = (m.text ?? '').trim()
  const seen = new Set([text])
  const skipped = new Map<string, number>()
  const found: string[] = []
  for (const a of m.attachments ?? []) found.push(attachment(a, skipped))
  // A person's rich_text blocks repeat the text. Bots often put everything only in blocks.
  const own = (m.blocks ?? []).filter((b: Json) => !(text && b.type === 'rich_text'))
  blocks(own, found, skipped)
  const attached: string[] = []
  for (const s of found.map(clip)) {
    if (!s || seen.has(s)) continue
    seen.add(s)
    attached.push(s)
  }
  const files = (m.files ?? []).map((f: Json) => ({
    name: f.name || f.title || f.id || 'file', ...(f.pretty_type || f.filetype ? { type: f.pretty_type || f.filetype } : {}),
  }))
  const notShown = [...skipped].map(([type, n]) => `${n} ${type === 'image' ? 'image' : `"${type}" block`}${n > 1 ? 's' : ''}`)
  if (files.length) notShown.push(`contents of ${files.length} file${files.length > 1 ? 's' : ''}`)
  if (!text && !attached.length && !files.length && m.subtype) notShown.push(`a "${m.subtype}" event without text`)
  return { attached, files, notShown }
}

/** A bot or app wrote it, not a person. */
export function isBot(m: Json): boolean {
  return Boolean(m.bot_id || m.bot_profile || m.subtype === 'bot_message' || m.user === 'USLACKBOT' || (!m.user && m.username))
}
