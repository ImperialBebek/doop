/**
 * How the editor names an element of a frame's document: the CSS selector of its place in it,
 * `body:nth-of-type(1) > main:nth-of-type(1) > …`, or `#id > …` from the nearest id. The frame's
 * runtime names what it hits this way, the Layers panel what it reads from the saved HTML, and the
 * two meet because both ask here. Nothing else builds or takes apart such a name (but
 * shared/elementIds.ts, which reads one over parse5), so giving elements another kind of name is a
 * change to this file. What must outlive an edit names an element by its `data-doop-id` instead
 * (shared/elementId.ts), which is a selector too and is read the same way.
 */
export function elementPath(el: Element | null): string {
  return pathOf(el, true)
}

/** The same counted from the body, whatever ids it passes: a design can use one twice. */
export function pathFromBody(el: Element | null): string {
  return pathOf(el, false)
}

/** An element's children with their paths, made from its own `path`. Asked for one by one, the paths
 *  of a few thousand elements side by side take seconds. */
export function childPaths(el: Element, path: string): [child: Element, path: string][] {
  const seen = new Map<string, number>()
  return Array.from(el.children, (child) => {
    const nth = (seen.get(child.tagName) ?? 0) + 1
    seen.set(child.tagName, nth)
    return [child, child.id ? idStep(child) : `${path} > ${placeStep(child, nth)}`]
  })
}

/** The body's own path, while it has no id. */
export const BODY_PATH = 'body:nth-of-type(1)'

/** A path's last step, which an element no layer tree has (a script made it) goes by. */
export function lastStep(path: string): string {
  return path.split(' > ').at(-1) ?? path
}

function pathOf(el: Element | null, byId: boolean): string {
  const steps: string[] = []
  for (let at = el; at && at !== at.ownerDocument.documentElement; at = at.parentElement) {
    if (byId && at.id) {
      steps.unshift(idStep(at))
      break
    }
    let nth = 1
    for (let s = at.previousElementSibling; s; s = s.previousElementSibling) {
      if (s.tagName === at.tagName) nth++
    }
    steps.unshift(placeStep(at, nth))
  }
  return steps.join(' > ')
}

const idStep = (el: Element) => '#' + escapeIdent(el.id)
const placeStep = (el: Element, nth: number) => `${escapeIdent(el.localName)}:nth-of-type(${nth})`

function escapeIdent(name: string): string {
  return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(name) : name
}
