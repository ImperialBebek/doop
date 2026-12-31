import { DOOP_ATTR } from '../../shared/doopAttrs'
import { elementPath } from '../../shared/elementPath'
import { find, readDocument, standaloneSelector } from './layers'

const MARKS = new Set<string>(Object.values(DOOP_ATTR))

/** What an element goes by in every version of its document, the surest first: the id Doop gave it, its author's, and for a
 *  part of a component's instance what an override is pinned to: that instance and the part's key. */
function namesOf(el: Element): string[] {
  const names = [DOOP_ATTR.id, 'id']
    .filter((key) => el.getAttribute(key))
    .map((key) => `${key} ${el.getAttribute(key)}`)
  const part = el.getAttribute(DOOP_ATTR.part)
  const instance = el.closest(`[${DOOP_ATTR.instance}]`)
  const instanceId = instance?.getAttribute(DOOP_ATTR.id)
  if (part && instance && instanceId && instance !== el)
    names.push(`part ${instanceId} ${instance.getAttribute(DOOP_ATTR.instance)} ${part}`)
  return names
}

const NAMED = `[id],[${DOOP_ATTR.id}],[${DOOP_ATTR.part}]`

/** The elements of a document by name, null for a name that several have. */
function namedIn(doc: Document): Map<string, Element | null> {
  const named = new Map<string, Element | null>()
  for (const el of doc.querySelectorAll(NAMED))
    for (const name of namesOf(el)) named.set(name, named.has(name) ? null : el)
  return named
}

const isName = (selector: string) => /^[#[]/.test(selector) && !selector.includes(' > ')

/**
 * The picked layers of a frame after somebody else has changed its document from `before` to `after`, those left out
 * of which nobody can say where they are now. A pick is a path, which counts elements: in another document it may lead
 * to another layer. So only ids tell which layer is which: its own, or that of the nearest layer around it (else the
 * body), as long as that holds what it did. What is in a layer with an id of its own may change, as a component's
 * instances do, and so may Doop's marks; an id that is gone took its layer with it.
 *
 * `unsaved`: the frame has a change made here that `after` may lack.
 */
export function followPicks(before: string, after: string, picked: readonly string[], unsaved = false): string[] {
  const was = readDocument(before)
  const now = readDocument(after)
  const [old, current] = [namedIn(was), namedIn(now)]
  const surestName = (el: Element) => namesOf(el).find((name) => old.get(name))
  const names = new Map<Element, string>()
  const places = new Map<Element, Element>()
  for (const el of was.querySelectorAll(NAMED)) {
    const name = surestName(el)
    if (!name) continue
    names.set(el, name)
    const there = current.get(name)
    /* its author's id can have moved to a layer that Doop's own says is another */
    if (!there || old.get(surestName(there)!) !== el) continue
    names.set(there, name)
    places.set(el, there)
  }

  function contentOf(root: Element): Element {
    const copy = root.cloneNode(true) as Element
    for (const attribute of copy.getAttributeNames()) copy.removeAttribute(attribute)
    const originals = root.querySelectorAll('*')
    copy.querySelectorAll('*').forEach((el, i) => {
      const name = names.get(originals[i]!)
      for (const attribute of el.getAttributeNames()) if (name || MARKS.has(attribute)) el.removeAttribute(attribute)
      if (!name) return
      el.replaceChildren()
      el.id = name
    })
    return copy
  }
  const unchanged = new Map<Element, boolean>()
  function holdsTheSame(el: Element, there: Element): boolean {
    const same = unchanged.get(el) ?? contentOf(el).isEqualNode(contentOf(there))
    unchanged.set(el, same)
    return same
  }

  const shape = standaloneSelector({ html: before })
  return picked.flatMap((selector) => {
    /* a shape on the canvas is its frame */
    if (selector === shape) return standaloneSelector({ html: after }) ?? []
    const el = find(was, selector)
    if (isName(selector) && (!el || unsaved)) return selector
    if (!el) return holdsTheSame(was.body, now.body) ? selector : []
    const steps: number[] = []
    let around = el
    while (around !== was.body && !names.has(around)) {
      const parent = around.parentElement
      if (!parent) return []
      steps.unshift([...parent.children].indexOf(around))
      around = parent
    }
    const there = around === was.body ? now.body : places.get(around)
    if (!there || (around !== el && !holdsTheSame(around, there))) return []
    const layer = steps.reduce((at, step) => at.children[step]!, there)
    const path = elementPath(layer)
    /* an author's id that a copy has too leads to the first of them */
    return find(now, path) === layer ? path : []
  })
}
