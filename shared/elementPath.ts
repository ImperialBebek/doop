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
  const parts: string[] = []
  for (let at = el; at && at !== at.ownerDocument.documentElement; at = at.parentElement) {
    if (at.id) {
      parts.unshift('#' + escapeIdent(at.id))
      break
    }
    let nth = 1
    for (let s = at.previousElementSibling; s; s = s.previousElementSibling) {
      if (s.tagName === at.tagName) nth++
    }
    parts.unshift(`${at.tagName.toLowerCase()}:nth-of-type(${nth})`)
  }
  return parts.join(' > ')
}

/** The body's own path, while it has no id. */
export const BODY_PATH = 'body:nth-of-type(1)'

/** A path's last step, which an element no layer tree has (a script made it) goes by. */
export function lastStep(path: string): string {
  return path.split(' > ').at(-1) ?? path
}

function escapeIdent(id: string): string {
  return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id
}
