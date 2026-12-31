import { isDeepStrictEqual } from 'node:util'
import { readPage, storedPage } from '../db/pageRevisions.ts'

/**
 * The way back from one change of a record in memory, and from that one only. By the time an operation is undone
 * (server/db/writes/journal.ts) others may have changed the same record and been answered: a page was copied next to the one it
 * renamed, somebody moved the frame it rewrote. So a change goes back field by field, and in a list item by item: what is
 * still as it left it is again what it found, and everything else stays.
 *
 * How it left a field is known only later: it is what the next change found there, or what the record holds now. So each
 * change remembers the record first, one that is never undone included.
 */

type Fields = Record<string, PropertyDescriptor | undefined>

interface Change {
  /** the fields it may touch; all of them when undefined */
  names: readonly string[] | undefined
  /** as it found them */
  found: Fields
  next?: Change
}

/** record -> the last change of it, for as long as an undo may still ask what came after its own */
const latest = new WeakMap<object, WeakRef<Change>>()

/** To be called just before a record is changed: keeps these fields of it (all of them when none are named) and answers
 *  what takes the change back. */
export function rememberFields(record: object, names?: readonly string[]): () => void {
  const found = Object.fromEntries((names ?? Object.keys(record)).map((name) => [name, copied(fieldOf(record, name))]))
  const change: Change = { names, found }
  const previous = latest.get(record)?.deref()
  if (previous) previous.next = change
  latest.set(record, new WeakRef(change))
  return () => takeBack(record, change)
}

function takeBack(record: object, change: Change) {
  const names = change.names ?? [record, change.found, change.next?.found ?? {}].flatMap(Object.keys)
  for (const name of new Set(names)) {
    const before = change.found[name]
    const after = leftBy(change, record, name)
    for (let later = change.next; later; later = later.next)
      if (touches(later, name)) later.found[name] = copied(fieldWithout(later.found[name], before, after))
    const left = copied(fieldWithout(fieldOf(record, name), before, after))
    if (name === 'pages' && Array.isArray(left?.value)) left.value = left.value.map(readPage)
    if (left) Object.defineProperty(record, name, left)
    else Reflect.deleteProperty(record, name)
  }
}

const touches = ({ names }: Change, name: string) => !names || names.includes(name)

function leftBy(change: Change, record: object, name: string): PropertyDescriptor | undefined {
  for (let later = change.next; later; later = later.next) if (touches(later, name)) return later.found[name]
  return fieldOf(record, name)
}

/** A field as it is defined: a frame's HTML may be written out by a getter, which is not called for this. */
function fieldOf(record: object, name: string) {
  const field = Object.getOwnPropertyDescriptor(record, name)
  if (name === 'pages' && Array.isArray(field?.value)) field.value = field.value.map(storedPage)
  return field
}

/** A list with its items, which some change in place (tokens, style guides): shared with the record, one that was
 *  remembered would change with it. */
function copied(field: PropertyDescriptor | undefined): PropertyDescriptor | undefined {
  return Array.isArray(field?.value) ? { ...field, value: structuredClone(field.value) } : field
}

function fieldWithout(now: PropertyDescriptor | undefined, before?: PropertyDescriptor, after?: PropertyDescriptor) {
  if (isDeepStrictEqual(now, after)) return before
  if (!now || now.get) return now
  return { ...now, value: without(now.value, before?.value, after?.value) }
}

/** `now` without the step from `before` to `after`. */
function without(now: unknown, before: unknown, after: unknown): unknown {
  if (isDeepStrictEqual(before, after)) return now
  if (isDeepStrictEqual(now, after)) return before
  if (Array.isArray(now)) return listWithout(now, listOf(before), listOf(after))
  if (!isRecord(now) || !isRecord(before) || !isRecord(after)) return now
  const names = [now, before, after].flatMap(Object.keys)
  return Object.fromEntries(names.map((name) => [name, without(now[name], before[name], after[name])]))
}

function listWithout(now: unknown[], before: unknown[], after: unknown[]): unknown[] {
  const [was, became] = [byKey(before), byKey(after)]
  const left = now
    .filter((item) => was.has(keyOf(item)) || !became.has(keyOf(item)))
    .map((item) => without(item, was.get(keyOf(item)), became.get(keyOf(item))))
  /* what it had taken out goes back behind those it came after */
  for (const [at, item] of before.entries()) {
    if (became.has(keyOf(item)) || byKey(left).has(keyOf(item))) continue
    const ahead = byKey(before.slice(0, at))
    left.splice(left.map((other) => ahead.has(keyOf(other))).lastIndexOf(true) + 1, 0, item)
  }
  return left
}

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const byKey = (list: unknown[]) => new Map(list.map((item) => [keyOf(item), item]))

function keyOf(item: unknown): unknown {
  return isRecord(item) ? (item.id ?? item.name ?? item) : item
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
