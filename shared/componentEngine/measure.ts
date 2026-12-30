import { pushAll } from '../pushAll.ts'
import { type Element, type ChildNode, type ParentNode, isElement, attrOf, elementKids } from './tree.ts'

const MAX_SHAPE_ELEMENTS = 200

export interface Measured {
  /** Includes the element itself. */
  size: number
  /** Omitted for subtrees over the size limit. */
  shape?: string
}

const skipsShape = (el: Element) => el.tagName === 'style' || el.tagName === 'script'

/** Untrusted HTML can exceed the call stack. Walk iteratively and ignore text when comparing layouts. */
export function measureTree(root: ParentNode): Map<Element, Measured> {
  const measured = new Map<Element, Measured>()
  const order: Element[] = []
  const stack: Element[] = elementKids(root)
  if (isElement(root as ChildNode)) stack.push(root as Element)
  for (let el = stack.pop(); el; el = stack.pop()) {
    order.push(el)
    pushAll(stack, elementKids(el))
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const el = order[i]!
    const kids = elementKids(el)
    const kidValues = kids.map((kid) => measured.get(kid))
    const size = 1 + kidValues.reduce((total, kid) => total + (kid?.size ?? 0), 0)
    const counted = kids.flatMap((kid, index) => (skipsShape(kid) ? [] : [kidValues[index]]))
    if (size > MAX_SHAPE_ELEMENTS || counted.some((kid) => kid?.shape === undefined)) {
      measured.set(el, { size })
      continue
    }
    const classes = (attrOf(el, 'class') ?? '').split(/\s+/).filter(Boolean).sort().join('.')
    const inner = counted.map((kid) => kid?.shape).join(',')
    measured.set(el, { size, shape: `${el.tagName}${classes ? `.${classes}` : ''}(${inner})` })
  }
  return measured
}
