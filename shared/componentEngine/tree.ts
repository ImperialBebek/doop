import type { DefaultTreeAdapterTypes as Tree } from 'parse5'

export type Element = Tree.Element

export type ChildNode = Tree.ChildNode

export type ParentNode = Tree.ParentNode

export const isElement = (node: ChildNode | ParentNode): node is Element => 'tagName' in node

export const attrOf = (el: Element, name: string): string | undefined =>
  el.attrs.find((attr) => attr.name === name)?.value

export function setAttr(el: Element, name: string, value: string | null) {
  const at = el.attrs.findIndex((attr) => attr.name === name)
  if (value === null) {
    if (at !== -1) el.attrs.splice(at, 1)
  } else if (at === -1) el.attrs.push({ name, value })
  else el.attrs[at]!.value = value
}

export const elementKids = (node: ParentNode): Element[] => node.childNodes.filter(isElement)

export function setText(el: Element, value: string) {
  el.childNodes = [{ nodeName: '#text', value, parentNode: el } as Tree.TextNode]
}

export function directText(el: Element): string {
  return el.childNodes
    .map((child) => (child.nodeName === '#text' ? (child as Tree.TextNode).value : ''))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
}

/* parse5 serializes a template from its separate content fragment. Slot edits must target that same fragment. */
export function childContainer(el: Element | Tree.Template): ParentNode {
  return el.tagName === 'template' && 'content' in el ? el.content : el
}

export function cloneNode<N extends ChildNode>(node: N, parent: ParentNode): N {
  if (!isElement(node)) return { ...node, parentNode: parent }
  const copy = { ...node, attrs: node.attrs.map((attr) => ({ ...attr })), parentNode: parent } as Element
  copy.childNodes = node.childNodes.map((child) => cloneNode(child, copy))
  const content = (node as Tree.Template).content as Tree.DocumentFragment | undefined
  if (content) {
    const fragment = { ...content } as Tree.DocumentFragment
    fragment.childNodes = content.childNodes.map((child) => cloneNode(child, fragment))
    ;(copy as Tree.Template).content = fragment
  }
  return copy as N
}

export function kidsOf(el: ParentNode): Element[] {
  return elementKids(el)
}
