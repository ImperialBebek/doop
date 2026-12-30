import type { ComposedHtml } from './frameHtml.ts'
import { findComponent, isHollow, type ComponentDef } from './components.ts'
import {
  TOKEN_BLOCK,
  referencedTokens,
  tokenDependencyNames,
  tokensCss,
  placeTokenBlock,
  tokensUsedBy,
  type DesignToken,
} from './designTokens.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import { withoutBlocks } from './htmlBlocks.ts'
import { headSlots } from './htmlSlots.ts'

/** Clients without this header need self-contained documents. */
export const COMPOSES_HEADER = 'x-doop-composes-frames'

/** What a component contributes to the frames using it. */
export type SharedComponent = Pick<ComponentDef, 'id' | 'name' | 'template' | 'css' | 'head'> &
  Partial<Pick<ComponentDef, 'status' | 'createdAt'>>

/** What a canvas supplies to every one of its frames. */
export interface FrameResources {
  tokens: readonly DesignToken[]
  themes: readonly string[]
  components: readonly SharedComponent[]
}

export interface ComposeOptions {
  /** the document is still streaming in: nothing is added until its top has settled */
  partial?: boolean
}

/** A complete `<head>` or `<body>` tag: before one has arrived, the place a block
 *  would go in a document can still be a half-written tag (`<!doctype html><ht`). */
const SETTLED_TOP = /<(?:head|body)\b[^>]*>/i
const LEADING_COMMENTS = /^\s*(?:<!--[\s\S]*?-->\s*)*/
const HTML_OPEN = /^<html(?:[\s>/]|$)/i

/** Whether a stream so far is, or may still turn out to be, a whole document: it opens
 *  (after any comments) with a doctype, an `<html>` tag, a comment not yet closed, or a
 *  first tag too short to tell from `<html`. Anything else is a fragment, which
 *  create_frame accepts and agents stream, and which never gets a head or body tag. */
function mayBeDocument(html: string): boolean {
  const top = html.replace(LEADING_COMMENTS, '')
  if (!top || top.startsWith('<!') || HTML_OPEN.test(top)) return true
  return top.length < '<html'.length && '<html'.startsWith(top.toLowerCase())
}

/** Whether blocks can be placed in a document still streaming in: a fragment takes them
 *  at its start from its first chunk; a document once its head or body tag is complete. */
export function topSettled(html: string): boolean {
  return SETTLED_TOP.test(html) || !mayBeDocument(html)
}

/** Every component an instance in this document uses, nested ones included. */
export function usedComponentIds(html: string): Set<string> {
  const ids = new Set<string>()
  /* the leading space: an element's attribute, not a selector in a stylesheet */
  for (const match of html.matchAll(new RegExp(`\\s${DOOP_ATTR.instance}="([^"]+)"`, 'g'))) ids.add(match[1]!)
  return ids
}

/** These components and every one their templates are built from, deleted ones
 *  included (their instances still wear their styles), dependencies first. */
export function componentClosure<T extends SharedComponent>(ids: Iterable<string>, defs: readonly T[]): T[] {
  const seen = new Map<string, T>()
  const stack = [...ids]
  for (let id = stack.pop(); id; id = stack.pop()) {
    if (seen.has(id)) continue
    const def = defs.find((candidate) => candidate.id === id)
    if (!def) continue
    seen.set(id, def)
    for (const match of def.template.matchAll(/component="([^"]+)"/g)) {
      const nested = findComponent(defs, match[1] ?? '')
      if (nested) stack.push(nested.id)
    }
  }
  /* dependencies first, so a nested component's rules come before the ones built on them */
  return [...seen.values()].reverse()
}

/** The components whose blocks this document carries when composed. */
export function componentsUsedBy<T extends SharedComponent>(html: string, defs: readonly T[]): T[] {
  if (!defs.length || !html.includes(DOOP_ATTR.instance)) return []
  return componentClosure(usedComponentIds(html), defs)
}

const COMPONENT_CSS = new RegExp(`\\b${DOOP_ATTR.componentCss}="([^"]*)"`, 'i')
const COMPONENT_HEAD = new RegExp(`\\s${DOOP_ATTR.componentHead}(?=[\\s=/>])`, 'i')

/** Everything a component put in the head: its stylesheet, and the links and scripts it brought.
 *  The stylesheets of the components in `keep` stay. */
export function stripComponentHead(html: string, keep: ReadonlySet<string> = new Set()): string {
  if (!html.includes(DOOP_ATTR.componentCss) && !html.includes(DOOP_ATTR.componentHead)) return html
  const styled = withoutBlocks(html, 'style', COMPONENT_CSS, {
    line: true,
    drop: ({ tag }) => !keep.has(COMPONENT_CSS.exec(tag)?.[1] ?? ''),
  })
  const scripted = withoutBlocks(styled, 'script', COMPONENT_HEAD, { line: true })
  return withoutBlocks(scripted, 'link', COMPONENT_HEAD, { line: true })
}

/** A head tag with the mark that says a component brought it, so `frameHeadTags` and the next
 *  `syncComponentHead` can tell it from the frame's own. */
function markedHeadTag(tag: string): string {
  return tag.replace(/^<(link|script)\b/i, `<$1 ${DOOP_ATTR.componentHead}`)
}

/** Put exactly the component stylesheets this document needs into its head. */
export function syncComponentHead(html: string, defs: readonly SharedComponent[]): string {
  /* a hollow component has no stylesheet to put back: its instances keep the one they have */
  const stripped = stripComponentHead(html, new Set(defs.filter(isHollow).map((def) => def.id)))
  const blocks: string[] = []
  for (const def of defs) {
    /* a tag the frame has of its own, or one another component already brought, is not repeated */
    for (const tag of def.head) {
      const marked = markedHeadTag(tag)
      if (!stripped.includes(tag) && !blocks.includes(marked)) blocks.push(marked)
    }
    if (def.css.trim()) blocks.push(`<style ${DOOP_ATTR.componentCss}="${def.id}">\n${def.css}\n</style>`)
  }
  if (!blocks.length) return stripped === html ? html : stripped
  return insertIntoHead(stripped, blocks.join('\n'))
}

export function insertIntoHead(html: string, block: string): string {
  const { start, headOpenEnd, headClose, bodyStart } = headSlots(html)
  const insert = (at: number, text: string) => `${html.slice(0, at)}${text}${html.slice(at)}`
  if (headClose !== undefined) return insert(headClose, `${block}\n`)
  if (headOpenEnd !== undefined) return insert(headOpenEnd, `\n${block}`)
  if (bodyStart !== undefined) return insert(bodyStart, `<head>\n${block}\n</head>`)
  return insert(start, `${block}\n`)
}

/** The hollow components this document has instances of: their stylesheets are the
 *  only copy left, so they stay in the frame (shared/components.ts `isHollow`). */
function hollowIdsIn(html: string, defs: readonly SharedComponent[]): Set<string> {
  return new Set(
    componentsUsedBy(html, defs)
      .filter(isHollow)
      .map((def) => def.id),
  )
}

/** Keep styles for hollow components because their definitions cannot supply replacements. */
export function stripSharedBlocks(html: string, keep: ReadonlySet<string> = new Set()): string {
  return stripTokenBlocks(stripComponentHead(html, keep))
}

function stripTokenBlocks(html: string): string {
  return html.includes(DOOP_ATTR.tokens) ? withoutBlocks(html, 'style', TOKEN_BLOCK) : html
}

/** The source of a document on a canvas with these components. */
export function sourceOf(html: string, components: readonly SharedComponent[]): string {
  return stripSharedBlocks(html, hollowIdsIn(html, components))
}

/** A composed document as a frame is stored: its source where frames are stored lean (the
 *  server's `DOOP_LEAN_FRAME_STORAGE`), else the document itself. */
export function storedForm(composed: string, components: readonly SharedComponent[], leanFrames: boolean): string {
  return leanFrames ? sourceOf(composed, components) : composed
}

/** Ignore legacy embedded styles when comparing stored source. */
export function sameSource(
  next: string,
  current: string,
  components: readonly SharedComponent[],
  leanFrames: boolean,
): boolean {
  if (next === current) return true
  return leanFrames && next === sourceOf(current, components)
}

export interface ComposedFrame {
  html: ComposedHtml
  /** what the canvas supplied to it: equal for two compositions exactly when the same
   *  stylesheets, head tags and token values went in, whatever the source was */
  shared: string
}

/** Composition must be idempotent because older frames may already contain the supplied blocks. */
export function composeFrame(source: string, resources: FrameResources, options: ComposeOptions = {}): ComposedFrame {
  if (options.partial && !topSettled(source)) return { html: source as ComposedHtml, shared: '' }
  /* from the source every time: a token block the document already carries would
     otherwise keep the place it has, and the result depend on what was there */
  const design = stripTokenBlocks(source)
  const defs = componentsUsedBy(design, resources.components)
  const withComponents = syncComponentHead(design, defs)
  const tokens = tokensCss(tokensUsedBy(withComponents, resources.tokens), resources.themes)
  const html = placeTokenBlock(withComponents, tokens)
  const shared = [tokens, ...defs.map((def) => `${def.id}\n${def.css}\n${def.head.join('\n')}`)].join('\u0000')
  return { html: (html === source ? source : html) as ComposedHtml, shared }
}

/** The self-contained document alone (`composeFrame`). */
export function composeFrameHtml(
  source: string,
  resources: FrameResources,
  options: ComposeOptions = {},
): ComposedHtml {
  return composeFrame(source, resources, options).html
}

/** Track undefined token names too so defining one invalidates the composed document. */
export function sharedDependencies(
  source: string,
  resources: FrameResources,
): { tokens: string[]; components: string[] } {
  const design = stripTokenBlocks(source)
  const defs = componentsUsedBy(design, resources.components)
  const withComponents = syncComponentHead(design, defs)
  const tokens = tokenDependencyNames(withComponents, resources.tokens)
  for (const name of referencedTokens(withComponents)) tokens.add(name)
  return { tokens: [...tokens], components: defs.map((def) => def.id) }
}
