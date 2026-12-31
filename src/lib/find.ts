/* Find: one search over the canvas, as the Layers tab's Find lists it. On the open page it reads frame names, layer
   names and the text a person reads; on every other page only the page's and its frames' names, since a page not
   opened yet has no HTML in this browser. Pure: the canvas in, a flat list of rows out. */

import type { WireComponentDef } from '../../shared/components'
import { readingOrder } from '../../shared/frameOrder'
import { canvasPages, framePageId } from '../../shared/pages'
import type { Canvas, CanvasPageInfo, Frame } from '../../shared/types'
import { findInRuns, queryPattern, textRuns, type FindOptions, type TextMatch, type TextRun } from './actions/findText'
import { componentRowName, layerTreeOf, rootPartKey, standaloneSelector, type LayerNode } from './layers'

/** The kinds of thing the results can be narrowed to. */
export const FIND_TYPES = ['text', 'frame', 'component', 'instance', 'image', 'shape'] as const
export type FindType = (typeof FIND_TYPES)[number]

/** Where a name matched: the slice `[start, end)` the row marks. */
export interface NameMatch {
  start: number
  end: number
}

export type TextRow = { kind: 'text'; key: string; frame: Frame; n: number; match: TextMatch }
type LayerRow = {
  kind: 'layer'
  key: string
  frame: Frame
  node: LayerNode
  name: string
  match: NameMatch
  /** what tells it from others of its name: a text layer's text, else the layer it sits in */
  context: string
}

/** One line of the results. A page or a frame that did not match itself (`match` null) is there as the heading of
 *  what did, and is not a result. */
export type FindRow =
  | { kind: 'page'; key: string; page: CanvasPageInfo; match: NameMatch | null }
  | {
      kind: 'frame'
      key: string
      frame: Frame
      match: NameMatch | null
      /** a shape on the canvas with no frame around it: its one layer */
      shape?: LayerNode
    }
  | LayerRow
  | TextRow

export function isResult(row: FindRow): boolean {
  return row.kind === 'layer' || row.kind === 'text' || !!row.match
}

/** Each frame's text, read from its HTML once per change of it and kept for as long as the frame is searched. */
export interface TextIndex {
  runs(frame: Frame): TextRun[]
  /** drops every frame not in `frames` */
  retain(frames: Frame[]): void
}

export function createTextIndex(): TextIndex {
  const held = new Map<string, { html: string; runs: TextRun[] }>()
  return {
    runs(frame) {
      const hit = held.get(frame.id)
      if (hit?.html === frame.html) return hit.runs
      const runs = textRuns(frame.html)
      held.set(frame.id, { html: frame.html, runs })
      return runs
    },
    retain(frames) {
      const ids = new Set(frames.map((frame) => frame.id))
      for (const id of held.keys()) if (!ids.has(id)) held.delete(id)
    },
  }
}

/** Reads a match off the name itself, so the slice is the name's own letters. */
function nameMatcher(query: string, options: FindOptions): (name: string) => NameMatch | null {
  const pattern = queryPattern(query.trim(), options)
  return (name) => {
    const hit = pattern.exec(name)
    return hit ? { start: hit.index, end: hit.index + hit[0].length } : null
  }
}

/** What a layer is called in the results: the name its row in the Layers panel shows, or its tag with the id or class
 *  beside it (`div.hero`). A layer the panel labels with its own text goes by its tag, and the text search finds it
 *  by what it says. */
function layerNames(components: readonly WireComponentDef[] | undefined) {
  const named = new Map<string, { component: WireComponentDef; rootKey: string | undefined }>()
  const componentOf = (id: string) => {
    const known = named.get(id)
    if (known) return known
    const component = components?.find((def) => def.id === id)
    if (!component) return undefined
    const entry = { component, rootKey: rootPartKey(component) }
    named.set(id, entry)
    return entry
  }
  return (node: LayerNode): string => {
    const known = node.componentId ? componentOf(node.componentId) : undefined
    if (known) return componentRowName(node, known.component, known.rootKey)
    if (node.named) return node.label
    return node.kind === 'text' ? node.tag : node.label + node.detail
  }
}

export interface FindRequest {
  canvas: Pick<Canvas, 'id' | 'pages'> & { components?: readonly WireComponentDef[] }
  /** every frame of the canvas, for the names on the other pages */
  frames: readonly Frame[]
  activePageId: string | null
  /** the open page's frames, with their HTML */
  pageFrames: readonly Frame[]
  query: string
  options: FindOptions
  index: TextIndex
}

/** `here` is the open page: frames in reading order, and inside a frame its layers and text in document order.
 *  `elsewhere` is the other pages in the page list's order, each heading its frames. */
export interface Found {
  here: FindRow[]
  elsewhere: FindRow[]
}

/** What a query finds; a blank one finds nothing. */
export function findInCanvas(request: FindRequest): Found {
  const { canvas, frames, activePageId, pageFrames, query, options, index } = request
  index.retain([...pageFrames])
  if (!query.trim()) return { here: [], elsewhere: [] }
  const matchName = nameMatcher(query, options)
  const nameOf = layerNames(canvas.components)
  const pages = canvasPages(canvas)
  const openId = activePageId ?? pages[0]!.id

  const inFrame = (frame: Frame): FindRow[] => {
    const tree = layerTreeOf(frame)
    const standalone = standaloneSelector(frame)
    const shape = standalone ? tree.find((node) => node.selector === standalone) : undefined
    const layers = layerRows(frame, tree, shape, nameOf, matchName)
    const text = textRows(frame, findInRuns(index.runs(frame), query, options))
    const inside = inDocumentOrder(layers.rows, text, layers.order)
    const match = matchName(frame.name)
    if (!match && !inside.length) return []
    return [{ kind: 'frame', key: `frame:${frame.id}`, frame, match, ...(shape ? { shape } : {}) }, ...inside]
  }

  const pageRow = (page: CanvasPageInfo): FindRow => ({
    kind: 'page',
    key: `page:${page.id}`,
    page,
    match: matchName(page.name),
  })
  const openPage = pages.find((page) => page.id === openId)
  const here = readingOrder(pageFrames).flatMap(inFrame)
  if (openPage && matchName(openPage.name)) here.unshift(pageRow(openPage))

  const named = new Map<string, Frame[]>()
  for (const frame of frames) {
    const pageId = framePageId(canvas, frame)
    if (pageId === openId || !matchName(frame.name)) continue
    const onPage = named.get(pageId)
    if (onPage) onPage.push(frame)
    else named.set(pageId, [frame])
  }
  const elsewhere = pages.flatMap((page): FindRow[] => {
    if (page.id === openId) return []
    const rows = readingOrder(named.get(page.id) ?? []).map((frame): FindRow => ({
      kind: 'frame',
      key: `frame:${frame.id}`,
      frame,
      match: matchName(frame.name),
    }))
    const heading = pageRow(page)
    return rows.length || isResult(heading) ? [heading, ...rows] : []
  })
  return { here, elsewhere }
}

/** What a result is, for the filter: null for a page, which only an unfiltered search lists. */
export function typeOf(row: FindRow): FindType | null {
  if (row.kind === 'page') return null
  if (row.kind === 'text') return 'text'
  const node = row.kind === 'layer' ? row.node : row.shape
  if (!node) return 'frame'
  if (node.component) return node.component === 'main' ? 'component' : 'instance'
  if (node.kind === 'svg') return 'shape'
  /* a box on the canvas with no frame around it is a shape; one inside a frame groups what is in it */
  return node.kind === 'box' ? (row.kind === 'layer' ? 'frame' : 'shape') : node.kind
}

/** The results `keep` takes, each under its headings: a page or frame that matched but is not kept itself still
 *  heads what is, unmarked. */
export function narrow(rows: FindRow[], keep: (row: FindRow) => boolean): FindRow[] {
  const out: FindRow[] = []
  let headings: FindRow[] = []
  for (const row of rows) {
    if (isResult(row) && keep(row)) {
      out.push(...headings, row)
      headings = []
    } else if (row.kind === 'page') headings = [{ ...row, match: null }]
    else if (row.kind === 'frame') headings = [...headings.filter((h) => h.kind === 'page'), { ...row, match: null }]
  }
  return out
}

/** A row for each of a frame's text matches, numbered in reading order. */
export function textRows(frame: Frame, matches: TextMatch[]): TextRow[] {
  return matches.map((match, n) => ({ kind: 'text', key: `text:${frame.id}:${n}`, frame, n, match }))
}

/** The layers whose name matches, and every layer's place in the document. A standalone shape's one layer is its
 *  frame's row, so it is not listed a second time. */
function layerRows(
  frame: Frame,
  tree: LayerNode[],
  shape: LayerNode | undefined,
  nameOf: (node: LayerNode) => string,
  matchName: (name: string) => NameMatch | null,
): { rows: LayerRow[]; order: Map<string, number> } {
  const rows: LayerRow[] = []
  const order = new Map<string, number>()
  const walk = (nodes: LayerNode[], parent: string) => {
    for (const node of nodes) {
      order.set(node.selector, order.size)
      const name = nameOf(node)
      const match = node === shape ? null : matchName(name)
      if (match) {
        const context = node.kind === 'text' && !node.named && !node.componentId ? node.label : parent
        rows.push({ kind: 'layer', key: `layer:${frame.id}:${node.selector}`, frame, node, name, match, context })
      }
      walk(node.children, name)
    }
  }
  walk(tree, '')
  return { rows, order }
}

/** Layers and text in one run, each in its own order already. Text the tree has no row for (inside an SVG) stays
 *  with the text before it. */
function inDocumentOrder(layers: LayerRow[], text: TextRow[], order: Map<string, number>): FindRow[] {
  const out: FindRow[] = []
  let next = 0
  let reached = 0
  for (const row of text) {
    reached = Math.max(reached, order.get(row.match.selector) ?? 0)
    while (next < layers.length && order.get(layers[next]!.node.selector)! <= reached) out.push(layers[next++]!)
    out.push(row)
  }
  return [...out, ...layers.slice(next)]
}
