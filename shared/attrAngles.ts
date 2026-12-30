import { htmlTokens } from './htmlTokens.ts'
import { holdsOverrides, readValue, valuesInTag, writeValue, type QuotedValue } from './quotedValues.ts'
import { withoutSlotKeys } from './slotKeys.ts'

/** Every quoted attribute value that holds an `&`, in document order. Text, comments and raw text
 *  (a script's source, a stylesheet) hold none: there an escape is content. */
function* valuesWithEscapes(html: string): Generator<QuotedValue> {
  /* the next `&` at or after the tag being read: most tags hold none and are not walked */
  let amp = html.indexOf('&')
  for (const token of htmlTokens(html)) {
    if (amp === -1) return
    if (token.kind !== 'tag' || token.closing) continue
    if (amp < token.start) amp = html.indexOf('&', token.start)
    if (amp === -1 || amp >= token.end) continue
    for (const value of valuesInTag(html, token.name, token.start, token.end)) {
      if (amp < value.start) amp = html.indexOf('&', value.start)
      if (amp === -1) return
      if (amp < value.end) yield value
    }
  }
}

const ESCAPED_ANGLE = /&(lt|gt);/g

const withLiteralAngles = (value: string) => value.replace(ESCAPED_ANGLE, (_, name) => (name === 'lt' ? '<' : '>'))

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value)

/* overrides by part, as shared/components.ts has them (`PartOverride`): `html` and `slot` are
   markup, `use` is a nested instance's own overrides */
function comparableParts(parts: Json): Json {
  const out: Json = {}
  for (const [key, part] of Object.entries(parts)) {
    if (!isRecord(part)) {
      out[key] = part
      continue
    }
    const next: Json = { ...part }
    if (typeof part.html === 'string') next.html = comparableMarkup(part.html)
    if (typeof part.slot === 'string') next.slot = comparableMarkup(part.slot)
    if (isRecord(part.use) && isRecord(part.use.parts))
      next.use = { ...part.use, parts: comparableParts(part.use.parts) }
    out[key] = next
  }
  return out
}

/**
 * An overrides attribute's value with the markup inside it comparable too. That markup was
 * serialized on its own and then escaped again as part of this value, so its escapes are one
 * level down (`&amp;gt;`) and are only told from text by reading it: the value is decoded, its
 * `html` and `slot` strings made comparable, and it is written back as parse5 8.0 escaped a value.
 * Undefined for a value that is not such JSON (an agent's hand-written one, mid-edit).
 */
function comparableOverridesValue(raw: string, quote: string): string | undefined {
  const json = readValue(raw)
  if (json === undefined) return undefined
  let parts: unknown
  try {
    parts = JSON.parse(json)
  } catch {
    return undefined
  }
  if (!isRecord(parts)) return undefined
  return writeValue(JSON.stringify(comparableParts(parts)), quote)
}

/**
 * Markup in the one form it is compared in: every `&lt;` and `&gt;` of a quoted attribute value as
 * the character itself, and slot content without the key of its slot (shared/slotKeys.ts), in the
 * markup an overrides attribute holds too, and nothing else touched. Two serializations of one DOM
 * that differ only in that give the same text. It is what parse5 wrote up to 8.0, so a fingerprint
 * taken of it equals one kept from then. For comparing and fingerprinting only: never stored.
 */
export function comparableMarkup(markup: string): string {
  const html = withoutSlotKeys(markup)
  let out = ''
  let from = 0
  for (const value of valuesWithEscapes(html)) {
    const raw = html.slice(value.start, value.end)
    /* markup one level down shows as `&amp;`: without one there is none to read */
    const deep = holdsOverrides(value) && raw.includes('&amp;')
    const comparable =
      (deep ? comparableOverridesValue(raw, html[value.start - 1]!) : undefined) ?? withLiteralAngles(raw)
    if (comparable === raw) continue
    out += html.slice(from, value.start) + comparable
    from = value.end
  }
  return from ? out + html.slice(from) : html
}

/** Are these the same markup, however `<` and `>` in their attribute values are written? */
export function sameMarkup(a: string, b: string): boolean {
  return a === b || comparableMarkup(a) === comparableMarkup(b)
}

/** `sameMarkup`, for two lists of tags (a component's head tags). */
export function sameMarkupList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((tag, at) => sameMarkup(tag, b[at]!))
}

/**
 * `find` looked for in `html` with the attribute values of `html` unescaped: for text that has
 * `<` and `>` themselves where `html` has `&lt;` / `&gt;` in an attribute value (text an agent
 * copied before the markup was serialized again, or typed the way a class is written in code).
 * Answers how often it stands there and where the first one is, as offsets into `html` itself;
 * undefined when `html` holds no such escape or `find` is not there. One level only: markup
 * inside an overrides attribute is matched as it is written.
 */
export function findInComparable(
  html: string,
  find: string,
): { count: number; start: number; end: number } | undefined {
  if (!find || (!html.includes('&lt;') && !html.includes('&gt;'))) return undefined
  /* where each escape starts in `html`; each is three characters shorter once unescaped */
  const escapes: number[] = []
  let unescaped = ''
  let from = 0
  for (const value of valuesWithEscapes(html)) {
    /* within this value only: a search of `html` from here would run on to the next escape,
       however far off, for every value that has none */
    for (const match of html.slice(value.start, value.end).matchAll(ESCAPED_ANGLE)) {
      const at = value.start + match.index
      escapes.push(at)
      unescaped += html.slice(from, at) + (match[1] === 'lt' ? '<' : '>')
      from = at + 4
    }
  }
  if (!escapes.length) return undefined
  unescaped += html.slice(from)
  const first = unescaped.indexOf(find)
  if (first === -1) return undefined
  const inSource = (offset: number) => {
    let before = 0
    while (before < escapes.length && escapes[before]! - 3 * before < offset) before++
    return offset + 3 * before
  }
  return { count: unescaped.split(find).length - 1, start: inSource(first), end: inSource(first + find.length) }
}
