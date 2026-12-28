/* Find and replace over frame HTML: the text a person reads, never markup,
   scripts or styles. A match lives inside one text node (as a browser's own
   find does it across a styled run, it is two matches here, which is what a
   replace can change safely). Pure: HTML in, matches or HTML out. */

import { elementPath } from '../../../shared/elementPath'
import { readDocument } from '../layers'
import { USE_TAG } from '../../../shared/components'
import { DOOP_ATTR } from '../../../shared/doopAttrs'

const SKIPPED = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TITLE', 'TEXTAREA'])

export interface FindOptions {
  matchCase?: boolean
  wholeWords?: boolean
}

/** One text node of a frame: what a search reads, kept without the document. */
export interface TextRun {
  /** the element whose text it is, as the Layers panel paths it */
  selector: string
  text: string
  /** protected from a direct HTML replacement */
  locked: boolean
}

export interface TextMatch {
  /** the element whose text holds the match, as the Layers panel paths it */
  selector: string
  /** the text around the match, for the results list */
  before: string
  text: string
  after: string
  /** found but protected from a direct HTML replacement */
  locked: boolean
}

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html')
}

function textNodes(doc: Document): Text[] {
  const out: Text[] = []
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      for (let el = node.parentElement; el; el = el.parentElement) {
        if (SKIPPED.has(el.tagName)) return NodeFilter.FILTER_REJECT
      }
      return NodeFilter.FILTER_ACCEPT
    },
  })
  for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n as Text)
  return out
}

// Linked text is searchable. Only the guarded editor can change its assignments.
const protectedText = `[${DOOP_ATTR.locked}], [${DOOP_ATTR.instance}], [${DOOP_ATTR.lostUse}], ${USE_TAG}`
const isLocked = (node: Text) => !!node.parentElement?.closest(protectedText)

const WORD = '[\\p{L}\\p{N}_]'
const startsWord = new RegExp(`^${WORD}`, 'u')
const endsWord = new RegExp(`${WORD}$`, 'u')

/** The pattern a query searches with, its characters taken literally. A case-insensitive regular expression rather
 *  than lower-casing both sides: lower-casing can change a string's length (İ becomes i plus a dot), which would
 *  shift every offset after it. Whole words are bounded only where the query itself starts or ends in one. */
export function queryPattern(query: string, { matchCase, wholeWords }: FindOptions, flags = ''): RegExp {
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const before = wholeWords && startsWord.test(query) ? `(?<!${WORD})` : ''
  const after = wholeWords && endsWord.test(query) ? `(?!${WORD})` : ''
  return new RegExp(before + literal + after, `${flags}${matchCase ? '' : 'i'}u`)
}

/** Every match of `query` in `text`, left to right, never overlapping, as offsets and lengths in `text` itself. */
function matchesIn(text: string, query: string, options: FindOptions): { at: number; length: number }[] {
  if (!query) return []
  return [...text.matchAll(queryPattern(query, options, 'g'))].map((m) => ({ at: m.index, length: m[0].length }))
}

/* what a narrow results row shows around a match: a little before it, so the match itself stays in view */
const BEFORE = 16
const AFTER = 40

/** The text before a match, cut at a word where it is long. */
function textBefore(text: string, at: number): string {
  if (at <= BEFORE) return text.slice(0, at).trimStart()
  const cut = text.slice(at - BEFORE, at)
  const word = cut.search(/\s/)
  return `…${word === -1 ? cut : cut.slice(word).trimStart()}`
}

/** Every text node of the frame, in reading order. */
export function textRuns(html: string): TextRun[] {
  if (!html) return []
  return textNodes(readDocument(html)).flatMap((node) =>
    node.parentElement && node.data.trim()
      ? [{ selector: elementPath(node.parentElement), text: node.data, locked: isLocked(node) }]
      : [],
  )
}

/** Every match of `query` in the frame's text, in reading order. */
export function findInRuns(runs: TextRun[], query: string, options: FindOptions = {}): TextMatch[] {
  if (!query.trim()) return []
  return runs.flatMap(({ selector, text, locked }) =>
    matchesIn(text, query, options).map(({ at, length }) => ({
      selector,
      before: textBefore(text, at),
      text: text.slice(at, at + length),
      after: text.slice(at + length, at + length + AFTER).trimEnd(),
      locked,
    })),
  )
}

/** The frame's HTML with `query` replaced: every match, or only the
 *  `only`-th (0-based, in the order `findInRuns` lists them). Matches in
 *  protected layers are counted, so the numbering agrees with the search, and
 *  left as they are. Null when nothing was replaced. With `only`, `next` numbers the first match after the new text
 *  as the changed frame is searched: what was put in can hold a match, or make one with the text beside it. */
export function replaceInHtml(
  html: string,
  query: string,
  replacement: string,
  { only, ...options }: FindOptions & { only?: number } = {},
): { html: string; count: number; next?: number } | null {
  if (!query.trim()) return null
  const doc = parse(html)
  let seen = 0
  let count = 0
  let next: number | undefined
  for (const node of textNodes(doc)) {
    const offsets = matchesIn(node.data, query, options)
    if (!offsets.length) continue
    /* right to left, so the earlier offsets still hold after each swap */
    const picked = offsets
      .map(({ at, length }, i) => ({ at, length, n: seen + i }))
      .filter(({ n }) => only === undefined || n === only)
      .reverse()
    seen += offsets.length
    if (isLocked(node)) {
      if (only !== undefined && seen > only) break
      continue
    }
    for (const { at, length } of picked) {
      if (node.data.slice(at, at + length) === replacement) continue
      node.replaceData(at, length, replacement)
      count++
      if (only === undefined) continue
      const upTo = matchesIn(node.data, query, options).filter((m) => m.at < at + replacement.length)
      next = seen - offsets.length + upTo.length
    }
    if (only !== undefined && seen > only) break
  }
  if (!count) return null
  return { html: '<!doctype html>\n' + doc.documentElement.outerHTML, count, ...(next === undefined ? {} : { next }) }
}
