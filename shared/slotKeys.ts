import { DOOP_ATTR } from './doopAttrs.ts'
import { htmlTokens } from './htmlTokens.ts'
import { holdsOverrides, readValue, valuesInTag, writeValue } from './quotedValues.ts'

/* Slot keys survive renames. Older references may have only a name. */

interface SlotFill {
  /** as the attributes have them, escaped */
  name: string
  key?: string
}

const FILL = new RegExp(`^<template slot="([^"]*)"(?: ${DOOP_ATTR.slotKey}="([^"]*)")?>$`)
const STRINGS = /"(?:[^"\\]|\\.)*"/g

const tagOf = ({ name, key }: SlotFill) =>
  `<template slot="${name}"${key === undefined ? '' : ` ${DOOP_ATTR.slotKey}="${key}"`}>`

/** The markup with the tag of every slot's content put through `change`. */
function mapFills(markup: string, change: (fill: SlotFill) => string): string {
  if (!markup.includes('template')) return markup
  let out = ''
  let from = 0
  const put = (start: number, end: number, text: string) => {
    out += markup.slice(from, start) + text
    from = end
  }
  for (const token of htmlTokens(markup)) {
    if (token.kind !== 'tag' || token.closing) continue
    if (token.name === 'template') {
      const [, name, key] = FILL.exec(markup.slice(token.start, token.end)) ?? []
      if (name !== undefined) put(token.start, token.end, change({ name, key }))
      continue
    }
    for (const value of valuesInTag(markup, token.name, token.start, token.end)) {
      const raw = holdsOverrides(value) ? markup.slice(value.start, value.end) : ''
      const json = raw.includes('template') ? readValue(raw) : undefined
      if (json === undefined) continue
      const next = mapOverrides(json, change)
      if (next !== json) put(value.start, value.end, writeValue(next, markup[value.start - 1]!).replace(/</g, '&lt;'))
    }
  }
  return from ? out + markup.slice(from) : markup
}

/** The same in overrides as JSON, whose strings are markup or have none. */
function mapOverrides(json: string, change: (fill: SlotFill) => string): string {
  return json.replace(STRINGS, (literal) => {
    if (!literal.includes('template')) return literal
    let text: string
    try {
      text = JSON.parse(literal) as string
    } catch {
      return literal
    }
    const next = mapFills(text, change)
    return next === text ? literal : JSON.stringify(next)
  })
}

/** Are these the attributes of a slot's content as references write it: its name, then its key
 *  when stored, and nothing else? */
export function isSlotFill(attrs: ArrayLike<{ name: string }>): boolean {
  return (
    attrs[0]?.name === 'slot' && (attrs.length === 1 || (attrs.length === 2 && attrs[1]?.name === DOOP_ATTR.slotKey))
  )
}

export function withoutSlotKeys(markup: string): string {
  return markup.includes(DOOP_ATTR.slotKey) ? mapFills(markup, ({ name }) => tagOf({ name })) : markup
}

/** Stored markup as someone edited it from `before`. Content they gave another slot's name goes to
 *  that slot: the key left beside the name is dropped. */
export function slotsAsEdited(markup: string, before: string): string {
  if (!markup.includes(DOOP_ATTR.slotKey)) return markup
  const known = new Set<string>()
  mapFills(before, (fill) => {
    known.add(tagOf(fill))
    return ''
  })
  return mapFills(markup, (fill) => (known.has(tagOf(fill)) ? tagOf(fill) : tagOf({ name: fill.name })))
}

/** Do two stored texts say the same? Each slot is told by its key where both have one, else by
 *  its name; the rest is compared as it stands. */
export function sameStored(a: string, b: string): boolean {
  return a === b || sameBut(mapFills, a, b)
}

/** `sameStored`, for the JSON two overrides attributes hold. */
export function sameOverrides(a = '', b = ''): boolean {
  return a === b || sameBut(mapOverrides, a, b)
}

function sameBut(map: typeof mapFills, a: string, b: string): boolean {
  const slots: SlotFill[] = []
  const others: SlotFill[] = []
  const collect = (into: SlotFill[]) => (fill: SlotFill) => {
    into.push(fill)
    return '<template>'
  }
  return (
    map(a, collect(slots)) === map(b, collect(others)) &&
    slots.length === others.length &&
    slots.every(({ name, key }, at) => {
      const other = others[at]!
      return key !== undefined && other.key !== undefined ? key === other.key : name === other.name
    })
  )
}
