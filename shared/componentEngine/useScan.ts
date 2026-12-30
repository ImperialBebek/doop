import { indexOfAscii } from '../asciiSearch.ts'
import { USE_TAG, type ComponentIssue } from '../components.ts'
import { opaqueRanges, tagEndAt } from '../htmlTokens.ts'

/* Scan the source because an HTML parser can move a <doop-use> out of a table and rewrite unrelated markup. */

function tagEnd(html: string, from: number): number {
  let quote = ''
  for (let i = from; i < html.length; i++) {
    const char = html[i]
    if (quote) {
      if (char === quote) quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '>') return i
  }
  return -1
}

export interface UseSpan {
  start: number
  end: number
  openEnd: number
  closeStart: number
  selfClosing: boolean
  unclosed?: boolean
}

/** Query offsets in increasing order. Expanding a reference inside an attribute can corrupt override JSON. */
export function tagWalker(html: string, opaque: [number, number][]): (at: number) => boolean {
  let from = 0
  let ahead = 0
  return (at) => {
    while (from < at) {
      const open = html.indexOf('<', from)
      if (open === -1 || open >= at) return false
      while (ahead < opaque.length && opaque[ahead]![1] <= open) ahead++
      const skipped = opaque[ahead]
      if (skipped && open >= skipped[0]) {
        from = skipped[1]
        continue
      }
      const next = html[open + 1]
      if (!next || !/[a-zA-Z/!?]/.test(next)) {
        from = open + 1
        continue
      }
      const end = tagEndAt(html, open)
      /* An incomplete start tag may span streaming chunks. */
      if (end === -1 || at < end) return true
      from = end + 1
    }
    return false
  }
}

function nextTag(html: string, tag: string, from: number, opaque: [number, number][]): number {
  let at = indexOfAscii(html, tag, from)
  while (at !== -1) {
    const following = html[at + tag.length]
    const inOpaque = opaque.some(([a, b]) => at >= a && at < b)
    if (following && /[\s/>]/.test(following) && !inOpaque) return at
    at = indexOfAscii(html, tag, at + 1)
  }
  return -1
}

/** Wait for closing tags while streaming. A final write treats an unmatched opening tag as an empty use. */
export function nextUse(
  html: string,
  from: number,
  opaque: [number, number][],
  insideTag: (at: number) => boolean,
  lenient = false,
): UseSpan | undefined {
  const open = `<${USE_TAG}`
  const close = `</${USE_TAG}`
  let start = nextTag(html, open, from, opaque)
  while (start !== -1 && insideTag(start)) start = nextTag(html, open, start + 1, opaque)
  if (start === -1) return undefined
  const openEnd = tagEnd(html, start)
  if (openEnd === -1) return undefined
  if (html[openEnd - 1] === '/') {
    return { start, end: openEnd + 1, openEnd, closeStart: openEnd + 1, selfClosing: true }
  }
  let depth = 1
  let cursor = openEnd + 1
  while (depth > 0) {
    const nextOpen = nextTag(html, open, cursor, opaque)
    const nextClose = nextTag(html, close, cursor, opaque)
    if (nextClose === -1)
      return lenient
        ? { start, end: openEnd + 1, openEnd, closeStart: openEnd + 1, selfClosing: true, unclosed: true }
        : undefined
    if (nextOpen !== -1 && nextOpen < nextClose) {
      const innerEnd = tagEnd(html, nextOpen)
      if (innerEnd === -1) return undefined
      if (html[innerEnd - 1] !== '/') depth++
      cursor = innerEnd + 1
    } else {
      depth--
      const closeEnd = html.indexOf('>', nextClose)
      if (closeEnd === -1) return undefined
      if (depth === 0) return { start, end: closeEnd + 1, openEnd, closeStart: nextClose, selfClosing: false }
      cursor = closeEnd + 1
    }
  }
  return undefined
}

/* Avoid matching a suffix such as data-component. */
const COMPONENT_ATTR_VALUE = /\scomponent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+))/i

export function componentRefIn(openTag: string): string {
  const match = COMPONENT_ATTR_VALUE.exec(openTag)
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? ''
}

export function unclosedIssue(ref: string): ComponentIssue {
  return {
    code: 'unclosed_use',
    component: ref,
    message: `<${USE_TAG} component="${ref}"> was never closed with </${USE_TAG}>, so it was placed with no slot content. Close every <${USE_TAG}>, or write it self-closing.`,
  }
}

/** An unterminated opening tag stops expansion. Report it while preserving the remaining source. */
export function stuckUse(html: string, from: number, opaque: [number, number][]): string | undefined {
  /* Use a fresh walker because the first one may have passed these offsets. */
  const insideTag = tagWalker(html, opaque)
  let at = nextTag(html, `<${USE_TAG}`, from, opaque)
  while (at !== -1 && insideTag(at)) at = nextTag(html, `<${USE_TAG}`, at + 1, opaque)
  if (at === -1) return undefined
  const end = html.indexOf('>', at)
  return componentRefIn(html.slice(at, end === -1 ? undefined : end + 1))
}

/** A direct edit requires the parser and the resolver to see exactly the same
 * references. HTML tree building can discard tags, for example inside select. */
export function matchesUseRanges(html: string, ranges: ReadonlyMap<number, number>): boolean {
  const opaque = opaqueRanges(html)
  const insideTag = tagWalker(html, opaque)
  let count = 0
  for (
    let span = nextUse(html, 0, opaque, insideTag, true);
    span;
    span = nextUse(html, span.end, opaque, insideTag, true)
  ) {
    if (span.unclosed || ranges.get(span.start) !== span.end) return false
    count++
  }
  return count === ranges.size
}

export function unclosedUses(html: string): string[] {
  if (indexOfAscii(html, `<${USE_TAG}`) === -1) return []
  const opaque = opaqueRanges(html)
  const refs: string[] = []
  let cursor = 0
  const insideTag = tagWalker(html, opaque)
  for (
    let span = nextUse(html, 0, opaque, insideTag, true);
    span;
    span = nextUse(html, cursor, opaque, insideTag, true)
  ) {
    if (span.unclosed) refs.push(componentRefIn(html.slice(span.start, span.openEnd)))
    cursor = span.end
  }
  const stuck = stuckUse(html, cursor, opaque)
  return stuck === undefined ? refs : [...refs, stuck]
}

export const BALANCED_TAGS = [USE_TAG, 'template'] as const

export type BalancedTag = (typeof BALANCED_TAGS)[number]

const BALANCED_TAG = /<(\/?)(doop-use|template)(?=[\s/>]|$)/gi

/** `net` counts opens minus closes. A negative `low` means a prefix closed tags opened before the edit. */
export interface TagCount {
  net: number
  low: number
}

/** A self-closing <doop-use/> is complete, but HTML treats <template/> as an opening tag. */
export function tagBalance(html: string): Record<BalancedTag, TagCount> {
  const balance: Record<BalancedTag, TagCount> = { [USE_TAG]: { net: 0, low: 0 }, template: { net: 0, low: 0 } }
  const opaque = opaqueRanges(html)
  const insideTag = tagWalker(html, opaque)
  for (const match of html.matchAll(BALANCED_TAG)) {
    const at = match.index
    if (opaque.some(([a, b]) => at >= a && at < b) || insideTag(at)) continue
    const tag = match[2]!.toLowerCase() as BalancedTag
    const count = balance[tag]
    if (match[1]) {
      count.net--
      count.low = Math.min(count.low, count.net)
      continue
    }
    const end = tagEnd(html, at)
    if (tag === USE_TAG && end !== -1 && html[end - 1] === '/') continue
    count.net++
  }
  return balance
}
