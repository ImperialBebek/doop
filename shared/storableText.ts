/**
 * Two things a JavaScript string may hold and Postgres does not take. U+0000 has no place in its text
 * (`invalid byte sequence for encoding "UTF8": 0x00`), and an HTML parser discards it anyway. Half of a
 * surrogate pair has none in its jsonb (a text column turns it into U+FFFD, as is done here). A model now
 * and then writes one into a tool call's JSON, and text cut by its length ends in half an emoji; a write
 * that holds one fails every time it is tried, and everything stored with it.
 */
const NUL = '\u0000'

/** `value` with the text in it as Postgres can hold it, to any depth of plain objects and arrays.
 *  The same value back, not a copy, when there was nothing to change. */
export function storable<T>(value: T): T {
  if (typeof value === 'string') return storableText(value) as T
  if (Array.isArray(value)) {
    const cleaned = value.map((item: unknown) => storable(item))
    return (cleaned.some((item, index) => item !== value[index]) ? cleaned : value) as T
  }
  if (!isPlainObject(value)) return value
  let cleaned: Record<string, unknown> | undefined
  for (const [key, item] of Object.entries(value)) {
    const next = storable(item)
    if (next !== item) (cleaned ??= { ...value })[key] = next
  }
  return (cleaned ?? value) as T
}

function storableText(text: string): string {
  const whole = text.isWellFormed() ? text : text.toWellFormed()
  return whole.includes(NUL) ? whole.replaceAll(NUL, '') : whole
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
