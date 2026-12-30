import { serializeOuter } from 'parse5'
import type { ComponentDef } from '../components.ts'
import { DOOP_ATTR } from '../doopAttrs.ts'
import { insertIntoHead } from '../frameCompose.ts'
import { pushAll } from '../pushAll.ts'
import { type Element, attrOf, setAttr, elementKids } from './tree.ts'

/** Keep a revision-specific marker so detached CSS still applies. */
export function detachedMarkup(el: Element, def: Pick<ComponentDef, 'id' | 'rev'> | undefined): string {
  for (const name of [DOOP_ATTR.instance, DOOP_ATTR.rev, DOOP_ATTR.props, DOOP_ATTR.inherited, DOOP_ATTR.overrides])
    setAttr(el, name, null)
  if (def) setAttr(el, DOOP_ATTR.detachedFrom, detachedKey(def))
  const stack: Element[] = [el]
  for (let node = stack.pop(); node; node = stack.pop()) {
    setAttr(node, DOOP_ATTR.part, null)
    pushAll(
      stack,
      elementKids(node).filter((kid) => !attrOf(kid, DOOP_ATTR.instance)),
    )
  }
  return serializeOuter(el)
}

const detachedKey = (def: Pick<ComponentDef, 'id' | 'rev'>) => `${def.id}.${def.rev}`

/** Preserve the detached revision's CSS and head dependencies when the last linked instance disappears. */
export function withDetachedCss(html: string, def: Pick<ComponentDef, 'id' | 'rev' | 'css' | 'head'>): string {
  const own = def.head.filter((tag) => !html.includes(tag))
  if (own.length) html = insertIntoHead(html, own.join('\n'))
  const key = detachedKey(def)
  if (!def.css.trim() || html.includes(`${DOOP_ATTR.detachedCss}="${key}"`)) return html
  const css = def.css
    .replaceAll(`[${DOOP_ATTR.instance}="${def.id}"]`, `[${DOOP_ATTR.detachedFrom}="${key}"]`)
    .replaceAll(`__${def.id}`, `__${def.id}-${def.rev}`)
  return insertIntoHead(html, `<style ${DOOP_ATTR.detachedCss}="${key}">\n${css}\n</style>`)
}
