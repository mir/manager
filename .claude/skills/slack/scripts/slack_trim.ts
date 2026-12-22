// The caller decides which parts of each message are worth reading. What was left out is always named.
import type { Option } from './cli.ts'
import type { Json } from './core.ts'
import { SlackError } from './slack_base.ts'

/** Every field a message or an Activity item can have, in the order the CLI prints them. */
export const FIELDS = [
  'id', 'type', 'what', 'where', 'time', 'from', 'bot', 'mine', 'text', 'truncated', 'attached', 'files', 'notShown',
  'reply', 'replies', 'match', 'threadTs', 'sources', 'channel', 'ts', 'permalink',
  'boundary', 'unreadMessages', 'markable', 'why', 'reaction', 'thread', 'note',
]
// Each repeats id or permalink, or only matters for a write.
const REPEATED = ['threadTs', 'sources', 'channel', 'ts', 'boundary']

export type Trim = { compact?: boolean, fields?: string[], omit?: string[], chars?: number }

export const TRIM: Record<string, Option> = {
  compact: { type: 'boolean', help: 'Leave out fields that repeat id. A reply keeps its permalink, which names its thread' },
  fields: { type: 'string', value: 'LIST', help: 'Only these message fields, such as time,from,text. Replaces --compact' },
  omit: { type: 'string', value: 'LIST', help: 'Leave out these message fields, also after --compact or --fields' },
  chars: { type: 'integer', min: 20, max: 4000, help: 'Cut text and each attached part to N characters' },
}

export const TRIM_HELP = `Trimming: start with --compact, then tune it with --omit or --chars, or name exact --fields.
Fields: ${FIELDS.slice(0, 14).join(', ')},
${FIELDS.slice(14).join(', ')}.
leftOut names fields that had a value but were left out. Cut messages say truncated.`

function names(value: unknown, option: string): string[] | undefined {
  if (value === undefined) return
  const list = String(value).split(',').map(s => s.trim()).filter(Boolean)
  const wrong = list.filter(f => !FIELDS.includes(f))
  if (!list.length || wrong.length)
    throw new SlackError('USAGE', `--${option} has ${wrong.length ? 'unknown fields: ' + wrong.join(', ') : 'no field'}. Fields: ${FIELDS.join(', ')}`)
  return list
}

export function trimOptions(flags: Record<string, unknown>): Trim {
  return {
    compact: flags.compact === true, fields: names(flags.fields, 'fields'), omit: names(flags.omit, 'omit'),
    ...(flags.chars !== undefined && { chars: Number(flags.chars) }),
  }
}

/** sameWhere: every item is in one conversation, which the result already names. */
export function trim(items: Json[], o: Trim, sameWhere = false): { items: Json[], leftOut: string[] } {
  const leftOut = new Set<string>()
  const dropped = (field: string, item: Json): boolean => {
    if (o.omit?.includes(field)) return true
    if (o.fields) return !o.fields.includes(field)
    if (!o.compact) return false
    return REPEATED.includes(field) || (field === 'where' && sameWhere) || (field === 'permalink' && !item.reply)
  }
  const cut = (s: string): string => {
    const chars = Array.from(s)
    return o.chars !== undefined && chars.length > o.chars ? chars.slice(0, o.chars).join('') + '…' : s
  }
  const one = (item: Json): Json => {
    // A thread or Activity item with its messages. Only the messages are cut to --fields.
    const group = Array.isArray(item.messages)
    const out: Json = {}
    let short = false
    for (const [field, value] of Object.entries(item)) {
      if (field === 'messages' && group) { out.messages = value.map(one); continue }
      if (FIELDS.includes(field) && (group && o.fields ? o.omit?.includes(field) : dropped(field, item))) {
        leftOut.add(field)
        continue
      }
      if (field === 'text' && typeof value === 'string') out.text = cut(value)
      else if (field === 'attached' && Array.isArray(value)) out.attached = value.map(cut)
      else { out[field] = value; continue }
      short ||= JSON.stringify(out[field]) !== JSON.stringify(value)
    }
    return short ? { ...out, truncated: true } : out
  }
  const kept = items.map(one)
  return { items: kept, leftOut: FIELDS.filter(f => leftOut.has(f)) }
}

/** The same result with its items trimmed. */
export function trimmed(result: Json, o: Trim, sameWhere = false): Json {
  if (!o.compact && !o.fields && !o.omit && o.chars === undefined) return result
  const { items, leftOut } = trim(result.items, o, sameWhere)
  return { ...result, ...(leftOut.length && { leftOut }), items }
}
