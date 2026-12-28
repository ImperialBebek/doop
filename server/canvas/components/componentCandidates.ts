import type { DefaultTreeAdapterTypes as Tree } from 'parse5'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import type { Frame } from '../../../shared/types.ts'
import { attrOf, isElement, kidsOf, measureTree } from './componentEngine.ts'
import { parse } from '../workBudget.ts'
import { pushAll } from '../../../shared/pushAll.ts'

/* Finding what should be a component: structures a canvas repeats by hand. It reads the frames it is given and
   nothing else, so it runs on a worker as well (server/canvas/frames/frameChange/reviewFrame.ts). */

type Element = Tree.Element

/** What it reads of a frame. */
export type CandidateFrame = Pick<Frame, 'id' | 'name' | 'html' | 'demo'>

interface Occurrence {
  frame: CandidateFrame
  el: Element
}

const NOT_CANDIDATES = new Set([
  'svg',
  'path',
  'style',
  'script',
  'html',
  'head',
  'body',
  'br',
  'hr',
  'option',
  'title',
  'meta',
  'link',
])

function collectShapes(frames: readonly CandidateFrame[]): {
  shapes: Map<string, Occurrence[]>
  sizes: Map<Element, number>
} {
  const shapes = new Map<string, Occurrence[]>()
  const sizes = new Map<Element, number>()
  for (const frame of frames) {
    if (frame.demo) continue
    const doc = parse(frame.html, { sourceCodeLocationInfo: true })
    const measured = measureTree(doc)
    const stack: Tree.ChildNode[] = [...doc.childNodes]
    for (let node = stack.pop(); node; node = stack.pop()) {
      if (!isElement(node)) continue
      if (attrOf(node, DOOP_ATTR.instance) !== undefined || attrOf(node, DOOP_ATTR.component) !== undefined) continue
      if (node.tagName === 'svg' || node.tagName === 'head' || node.tagName === 'style' || node.tagName === 'script')
        continue
      pushAll(stack, node.childNodes)
      if (NOT_CANDIDATES.has(node.tagName)) continue
      const info = measured.get(node)
      /* something worth naming: styled, or more than a lone tag */
      if (!info?.shape || (info.size < 2 && !attrOf(node, 'class'))) continue
      sizes.set(node, info.size)
      const list = shapes.get(info.shape)
      if (list) list.push({ frame, el: node })
      else shapes.set(info.shape, [{ frame, el: node }])
    }
  }
  return { shapes, sizes }
}

function pathTo(el: Element): string {
  const steps: string[] = []
  let node: Element | undefined = el
  while (node && node.tagName !== 'html') {
    const parent: Tree.ParentNode | null = node.parentNode
    if (!parent) break
    const tag: string = node.tagName
    const nth = kidsOf(parent)
      .filter((kid) => kid.tagName === tag)
      .indexOf(node)
    steps.unshift(`${tag}:nth-of-type(${nth + 1})`)
    node = isElement(parent as Element) ? (parent as Element) : undefined
  }
  return steps.join(' > ')
}

function textSample(el: Element): string {
  const parts: string[] = []
  const stack: Tree.ChildNode[] = [...el.childNodes].reverse()
  for (let node = stack.pop(); node && parts.join(' ').length < 80; node = stack.pop()) {
    if (node.nodeName === '#text') parts.push((node as Tree.TextNode).value.trim())
    else if (isElement(node)) stack.push(...[...node.childNodes].reverse())
  }
  return parts.filter(Boolean).join(' ').slice(0, 80)
}

function suggestedName(el: Element): string {
  const fromClass = attrOf(el, 'class')
    ?.split(/\s+/)
    .find((name) => /^[a-zA-Z][a-zA-Z-]{2,}$/.test(name) && !/^(flex|grid|block|inline|relative|absolute)/.test(name))
  const raw = attrOf(el, 'data-name') ?? fromClass ?? el.tagName
  return raw
    .split(/[-_\s]+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

/** Repeated structures on a canvas, largest payoff first: what an agent or a person
 *  should turn into components, typically in a canvas that grew without any. Groups
 *  under `minOccurrences`, or spread over fewer than `minFrames` frames, never hide the
 *  repeats inside them. */
export function findComponentCandidates(
  frames: readonly CandidateFrame[],
  limit = 12,
  minOccurrences = 2,
  minFrames = 1,
) {
  const { shapes, sizes } = collectShapes(frames)
  const groups = [...shapes]
    .filter(([, occurrences]) => occurrences.length >= minOccurrences)
    .map(([shape, occurrences]) => ({ shape, occurrences, size: sizes.get(occurrences[0]!.el) ?? 1 }))
    .sort((a, b) => b.size * b.occurrences.length - a.size * a.occurrences.length)
  const covered = new Set<Element>()
  const candidates: ReturnType<typeof describeCandidate>[] = []
  for (const group of groups) {
    const fresh = group.occurrences.filter((occurrence) => !covered.has(occurrence.el))
    if (fresh.length < minOccurrences) continue
    if (new Set(fresh.map((occurrence) => occurrence.frame.id)).size < minFrames) continue
    /* everything inside a repeated block is repeated as well: the block is the finding */
    for (const occurrence of fresh) markCovered(occurrence.el, covered)
    candidates.push(describeCandidate(group.shape, fresh, group.size))
    if (candidates.length >= limit) break
  }
  return candidates
}

function markCovered(el: Element, covered: Set<Element>) {
  const stack = [el]
  for (let next = stack.pop(); next; next = stack.pop()) {
    covered.add(next)
    pushAll(stack, kidsOf(next))
  }
}

function describeCandidate(shape: string, occurrences: Occurrence[], size: number) {
  const first = occurrences[0]!
  return {
    suggested_name: suggestedName(first.el),
    occurrences: occurrences.length,
    frames: new Set(occurrences.map((occurrence) => occurrence.frame.id)).size,
    elements_each: size,
    sample_text: textSample(first.el),
    example: { frame_id: first.frame.id, frame_name: first.frame.name, element: pathTo(first.el) },
    shape: shape.slice(0, 160),
  }
}
