import { serializeOuter } from 'parse5'
import { isDeleted, isHollow } from '../components.ts'
import { DOOP_ATTR } from '../doopAttrs.ts'
import { newElementId } from '../elementId.ts'
import { stripComponentHead, usedComponentIds } from '../frameCompose.ts'
import { pushAll } from '../pushAll.ts'
import { type EngineContext, UnrenderableUse } from './context.ts'
import { type Located, findMarked, splice } from './marked.ts'
import { reconcileInstance, useTagFor } from './readInstance.ts'
import { renderInstance } from './render.ts'
import { validateEnumValues } from './useAttrs.ts'
import { type Element, isElement, attrOf, setAttr, elementKids } from './tree.ts'

/** Use `keepUnknown` on storage reads so an unresolved component keeps its instance markers. */
export function prepareInstances(html: string, ctx: EngineContext, options: PrepareInstances = {}): string {
  const edits = instanceEdits(html, ctx, options)
  return edits.length ? splice(html, edits) : html
}

interface PrepareInstances {
  keepUnknown?: boolean
  uniqueIds?: boolean
}

/** IDs in `taken` already belong to earlier elements in the frame. */
export function instanceEdits(
  html: string,
  ctx: EngineContext,
  {
    keepUnknown = false,
    uniqueIds = false,
    instances = findMarked(html, DOOP_ATTR.instance),
    taken = new Set(),
  }: PrepareInstances & { instances?: Located[]; taken?: ReadonlySet<string> } = {},
): { start: number; end: number; text: string }[] {
  const edits: { start: number; end: number; text: string }[] = []
  // Only a write can allocate IDs. Keep the first occurrence as the anchor for existing
  // comments. Reserve later IDs too, so allocating a new one cannot steal another anchor.
  const reserved = uniqueIds ? new Set([...taken, ...instances.map(({ el }) => attrOf(el, DOOP_ATTR.id))]) : undefined
  const seen = new Set(taken)
  for (const found of instances) {
    const original = attrOf(found.el, DOOP_ATTR.id)
    const duplicate = reserved && original && seen.has(original)
    if (reserved && original) seen.add(original)
    const id = attrOf(found.el, DOOP_ATTR.instance) ?? ''
    const def = ctx.find(id)
    if (!def) {
      if (keepUnknown) continue
      for (const name of [DOOP_ATTR.instance, DOOP_ATTR.rev, DOOP_ATTR.props, DOOP_ATTR.inherited, DOOP_ATTR.overrides])
        setAttr(found.el, name, null)
      edits.push({ start: found.start, end: found.end, text: serializeOuter(found.el) })
      continue
    }
    /* Re-rendering a hollow component would erase its existing markup, even inside another instance. */
    if (isDeleted(def) || holdsHollow(found.el, ctx)) continue
    const before = serializeOuter(found.el)
    const state = reconcileInstance(found.el, ctx)
    if (!state) continue
    if (uniqueIds && state.overrides.props)
      validateEnumValues(state.overrides.props, def, ctx, duplicate ? undefined : original)
    // Render with the new owner ID so keyed nested instances follow it too.
    let instanceId = state.instanceId
    if (reserved && duplicate) {
      do {
        instanceId = newElementId()
      } while (reserved.has(instanceId))
      reserved.add(instanceId)
    }
    let rendered: Element | undefined
    try {
      rendered = renderInstance(def, def, state.overrides, instanceId, { ctx, stack: [] })
    } catch (error) {
      if (!(error instanceof UnrenderableUse)) throw error
      continue
    }
    if (!rendered) continue
    /* Preserve the parent template's key so its overrides still target this instance. */
    setAttr(rendered, DOOP_ATTR.part, attrOf(found.el, DOOP_ATTR.part) ?? null)
    const after = serializeOuter(rendered)
    if (after !== before) edits.push({ start: found.start, end: found.end, text: after })
  }
  return edits
}

export function compactDocument(html: string, ctx: EngineContext): string {
  if (!html.includes(DOOP_ATTR.instance) && !html.includes(DOOP_ATTR.componentCss)) return html
  return stripComponentHead(splice(html, compactEdits(html, ctx)), hollowIds(html, ctx))
}

export function compactEdits(html: string, ctx: EngineContext): (Located & { text: string })[] {
  if (!html.includes(DOOP_ATTR.instance)) return []
  /* A deleted component would reject a new placement. A hollow one would lose its markup on expansion. */
  const instances = findInstancesEverywhere(html).filter(
    (found) => !isDeleted(ctx.find(attrOf(found.el, DOOP_ATTR.instance) ?? '')) && !holdsHollow(found.el, ctx),
  )
  /* Inside a main, overrides depend on part keys while comments and links depend on element IDs. */
  return instances.map((found) => ({
    ...found,
    text: insideMain(found.el) ? useTagFor(found.el, ctx, true, false, false, true) : useTagFor(found.el, ctx),
  }))
}

function findInstancesEverywhere(html: string): Located[] {
  return findMarked(html, DOOP_ATTR.instance)
}

function insideMain(el: Element): boolean {
  for (let node = el.parentNode; node && isElement(node); node = node.parentNode)
    if (attrOf(node, DOOP_ATTR.component) !== undefined) return true
  return false
}

export function holdsHollow(el: Element, ctx: EngineContext): boolean {
  const stack: Element[] = [el]
  for (let node = stack.pop(); node; node = stack.pop()) {
    const id = attrOf(node, DOOP_ATTR.instance)
    if (id !== undefined && isHollow(ctx.find(id))) return true
    pushAll(stack, elementKids(node))
  }
  return false
}

function hollowIds(html: string, ctx: EngineContext): Set<string> {
  return new Set([...usedComponentIds(html)].filter((id) => isHollow(ctx.find(id))))
}
