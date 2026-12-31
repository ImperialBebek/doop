import type { InstanceChange } from '../../shared/componentCommands'
import {
  directBindings,
  parseBindings,
  activeComponents,
  isDeleted,
  isHollow,
  renderRevOf,
  stableJson,
  toPropName,
  type WireComponentDef,
} from '../../shared/components'
import { elementIdSelector, isElementId } from '../../shared/elementId'
import { elementPath } from '../../shared/elementPath'
import { plainSlotText } from '../../shared/propertySlots'
import type { PropertyPosition } from '../../shared/propertyPath'
import { propertyTemplate, type PropertyTemplate, isStoredPart, type StoredPart } from '../../shared/propertyTemplate'
import { propertyTree } from '../../shared/propertyTree'
import type { Frame } from '../../shared/types'
import { api } from './api'
import { trackComponentInteraction } from './componentEvents'
import { recordCreate, recordUpdate, recordUpdates } from './history'
import { t } from './i18n'
import { navigate } from './navigate'
import { readDocument, rootPartKey } from './layers'
import { isLayerLocked, linkedLayers, replaceLayerHtml } from './layerEdits'
import { canEditOpenCanvas, useStore } from './store'
import { tellEditFailed } from './tellEditFailed'
import { actorHtmlCurrent, noteRoomHtml } from './actorReads'
import { whenFrameSaved } from './frameSaves'
import { frameHtmlReady } from './pages'
import { queueInstanceEdit } from './instanceEdits'
import { editorSession } from './editorSession'
import { savedByOthersSince } from './theirSaves'
import { clientToWorld, frameAtPoint } from './commentMove'
import { DOOP_ATTR } from '../../shared/doopAttrs'

/**
 * The editor's side of components. The server owns rendering and merging; this
 * reads what a selected element is from the frame's saved HTML and asks for
 * changes. See .context/reference/component-model.md.
 */

export type ComponentContext =
  | {
      kind: 'main'
      def: WireComponentDef
      /** the selection is the main's root, not an element inside it */
      isRoot: boolean
      selector: string
      rootSelector: string
    }
  | {
      kind: 'instance'
      def: WireComponentDef
      isRoot: boolean
      selector: string
      rootSelector: string
      instanceId: string
      props: Record<string, string>
      localPart?: StoredPart
      slot?: { name: string; value?: string }
      /** the selected element's own key, when it is an element of the template */
      part?: string
    }

function parseRecord(value: string | null): Record<string, unknown> {
  if (!value) return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** What the selected element is to the component system, if anything. An instance wins
 *  over the main around it: that is the thing whose edits go where the person expects. */
export function componentContextOf(html: string, selector: string, defs: WireComponentDef[]): ComponentContext | null {
  if (!defs.length || (!html.includes(DOOP_ATTR.instance) && !html.includes(DOOP_ATTR.component))) return null
  let el: Element | null
  try {
    el = readDocument(html).querySelector(selector)
  } catch {
    return null
  }
  if (!el) return null
  const instance = el.closest(`[${DOOP_ATTR.instance}]`)
  if (instance) {
    const def = defs.find((candidate) => candidate.id === instance.getAttribute(DOOP_ATTR.instance))
    if (!def) return null
    const props: Record<string, string> = {}
    for (const [name, value] of Object.entries(parseRecord(instance.getAttribute(DOOP_ATTR.props)))) {
      if (typeof value === 'string') props[name] = value
    }
    const part = el === instance ? rootPartKey(def) : el.getAttribute(DOOP_ATTR.part)
    const local = part && parseRecord(instance.getAttribute(DOOP_ATTR.overrides))[part]
    const name = el.getAttribute(DOOP_ATTR.slot)
    const value = name ? plainSlotText(el) : undefined
    return {
      kind: 'instance',
      def,
      isRoot: instance === el,
      selector,
      rootSelector: elementPath(instance),
      instanceId: instance.getAttribute(DOOP_ATTR.id) ?? '',
      props,
      ...(part ? { part } : {}),
      ...(isStoredPart(local) ? { localPart: local } : {}),
      ...(name ? { slot: { name, value } } : {}),
    }
  }
  const main = el.closest(`[${DOOP_ATTR.component}]`)
  const def = main && defs.find((candidate) => candidate.id === main.getAttribute(DOOP_ATTR.component))
  /* the main of a deleted component is ordinary markup: editing it edits this frame only */
  if (!main || !def || isDeleted(def)) return null
  return { kind: 'main', def, isRoot: main === el, selector, rootSelector: elementPath(main) }
}

/** Structural commands target the entire outer reference. The writer
 * verifies round-trip safety even for fields the inspector cannot edit. */
export function isOuterInstance(html: string, def: WireComponentDef, id: string) {
  if (!isElementId(id) || isDeleted(def) || isHollow(def)) return false
  const matches = readDocument(html).querySelectorAll(elementIdSelector(id))
  const root = matches[0]
  return (
    matches.length === 1 &&
    !!root &&
    root.getAttribute(DOOP_ATTR.instance) === def.id &&
    Number(root.getAttribute(DOOP_ATTR.rev)) === renderRevOf(def) &&
    !root.parentElement?.closest(`[${DOOP_ATTR.instance}],[${DOOP_ATTR.component}]`)
  )
}

function componentTemplate(def: Pick<WireComponentDef, 'template'>) {
  return new DOMParser().parseFromString(`<template>${def.template}</template>`, 'text/html').querySelector('template')
}

export function slotDefault(def: WireComponentDef, part: string, name: string) {
  const slots = componentTemplate(def)?.content.querySelectorAll('[' + DOOP_ATTR.slot + ']')
  const slot =
    slots &&
    [...slots].find((el) => el.getAttribute(DOOP_ATTR.part) === part && el.getAttribute(DOOP_ATTR.slot) === name)
  if (slot) return plainSlotText(slot)
}

export function browserPropertyTemplate(
  def: WireComponentDef,
  definition: (id: string) => WireComponentDef | undefined = () => undefined,
) {
  return propertyTemplate(
    componentTemplate(def)?.content.querySelectorAll('*') ?? [],
    (el, key) => el.getAttribute(key),
    (el) => el.parentElement,
    (el) => el.getAttributeNames(),
    definition,
    (el) => (el.childElementCount ? undefined : el.textContent?.replace(/\s+/g, ' ').trim()),
  )
}

// readDocument reuses the parsed document for unchanged HTML. Key this
// index by that document, never by a mutable frame ID or source offsets.
const instanceTrees = new WeakMap<Document, ReturnType<typeof propertyTree<Element>> | null>()

export function simplePropertyTarget(
  html: string,
  defs: readonly WireComponentDef[],
  target: string,
  reset?: Map<Element, string[]>,
): PropertyPosition | undefined {
  const doc = readDocument(html)
  let resolve = instanceTrees.get(doc)
  if (resolve === undefined) {
    resolve = doc.querySelector(
      `template,doop-use,[${DOOP_ATTR.overrides}]:not([${DOOP_ATTR.instance}]),[${DOOP_ATTR.lostUse}]`,
    )
      ? null
      : propertyTree(
          doc.querySelectorAll(`[${DOOP_ATTR.instance}]`),
          doc.querySelectorAll(`[${DOOP_ATTR.slot}]`),
          (el, key) => el.getAttribute(key),
          (el) => el.parentElement,
        )
    instanceTrees.set(doc, resolve)
  }
  if (!resolve) return
  const byId = new Map(defs.map((def) => [def.id, def]))
  if (byId.size !== defs.length) return
  const templates = new Map<string, PropertyTemplate>()
  const definition = (id: string) => byId.get(id)
  function templateOf(owner: Element) {
    const def = definition(owner.getAttribute(DOOP_ATTR.instance)!)
    if (!def) return
    if (!templates.has(def.id)) templates.set(def.id, browserPropertyTemplate(def, definition))
    return templates.get(def.id)
  }
  return resolve(
    target,
    definition,
    (def) => [...(componentTemplate(def)?.content.querySelectorAll('*') ?? [])],
    templateOf,
    reset,
  )
}

/** The visible marker holds only local overrides and swaps. Rebuild
 * assigned children from the inside out, excluding the target's own
 * placement and any siblings. Slot owners also own arbitrary fill HTML. */
export function instanceResetTarget(html: string, defs: readonly WireComponentDef[], target: string) {
  if (!isElementId(target)) return
  const selector = `[${DOOP_ATTR.instance}]`
  const root = readDocument(html).querySelector(selector + elementIdSelector(target))
  if (!root || root.hasAttribute(DOOP_ATTR.slot) || root.querySelector(`[${DOOP_ATTR.slot}]`)) return
  const inherited = new Map<Element, string[]>()
  const position = simplePropertyTarget(html, defs, target, inherited)
  if (!position) return
  type ChildAssignment = { use: object; inheritProps?: true }
  const children = new Map<Element, Map<string, ChildAssignment>>()
  for (const node of [root, ...root.querySelectorAll(selector)].reverse()) {
    const props = parseRecord(node.getAttribute(DOOP_ATTR.props))
    for (const key of inherited.get(node) ?? []) delete props[key]
    const parts = parseRecord(node.getAttribute(DOOP_ATTR.overrides))
    for (const [key, child] of children.get(node) ?? []) {
      const swap = parts[key]
      if (swap || Object.keys(child.use).length) parts[key] = { ...(typeof swap === 'object' ? swap : {}), ...child }
    }
    const assignment = {
      ...(Object.keys(props).length ? { props } : {}),
      ...(Object.keys(parts).length ? { parts } : {}),
    }
    if (node === root)
      return { ...(position.parent && { parent: position.parent }), expectedInstance: stableJson(assignment) }
    const owner = node.parentElement?.closest(selector)
    const key = node.getAttribute(DOOP_ATTR.part)
    if (!owner || !key || key in Object.prototype) return
    const uses = children.get(owner) ?? new Map<string, ChildAssignment>()
    uses.set(key, { use: assignment, ...(node.hasAttribute(DOOP_ATTR.inherited) && { inheritProps: true }) })
    children.set(owner, uses)
  }
}

/** Match the runtime's direct text and raw attributes. A missing URL is
 * null, distinct from an explicit empty string and from an unsupported binding. */
export function bindingDefaults(def: Pick<WireComponentDef, 'template' | 'props'>) {
  const defaults = new Map<string, string | null>()
  const root = componentTemplate(def)
  const elements = root?.content.querySelectorAll(`[${DOOP_ATTR.prop}]`) ?? []
  for (const [name, { element, target }] of directBindings(def.props, elements, (el) =>
    el.getAttribute(DOOP_ATTR.prop),
  )) {
    if (target !== null) {
      defaults.set(name, element.getAttribute(target))
      continue
    }
    const text = [...element.childNodes]
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.textContent)
      .join('')
    defaults.set(name, text.replace(/\s+/g, ' ').trim())
  }
  return defaults
}

/** The value a text-like prop shows when an instance has not set it: the template's own. */
export function templateValue(def: WireComponentDef, prop: string): string {
  const root = componentTemplate(def)
  for (const el of root?.content.querySelectorAll(`[${DOOP_ATTR.prop}]`) ?? []) {
    for (const binding of parseBindings(el.getAttribute(DOOP_ATTR.prop) ?? '', el.tagName)) {
      if (binding.prop !== prop) continue
      if (binding.target === null) return el.textContent?.trim() ?? ''
      if (!binding.target.startsWith('style.') && !binding.target.startsWith('--'))
        return el.getAttribute(binding.target) ?? ''
    }
  }
  return ''
}

function notifyFailure(
  error: unknown,
  what: string,
  where: { canvasId: string | undefined; frameId?: string; shown?: boolean },
) {
  tellEditFailed(what, { ...where, error, says: error instanceof Error && error.message ? error.message : what })
}

/** A server-side change to one frame, adopted locally as one undo step. */
function adopt(before: Frame, after: Frame) {
  useStore.getState().upsertFrame(after)
  if (before.html !== after.html) recordUpdate(after.id, { html: before.html }, { html: after.html }, true)
}

/** Locked layers take no edits from here, the same as everywhere else on the stage. */
function refuseLocked(frame: Frame, selector: string): boolean {
  if (!isLayerLocked(frame, selector)) return false
  tellEditFailed(t('components.locked'), { frameId: frame.id })
  return true
}

/** An element picked in a frame is named by its place in the document on screen then. Waits until the server has that
 *  document, and answers whether it is still the one on screen. Fails if the frame is saved with another one: code
 *  typed in the Inspector is not on screen until the room has it back. */
async function savedWithPick({ id, html }: Frame): Promise<() => boolean> {
  const { htmlDrafts } = editorSession()
  const typed = htmlDrafts.getState()[id]
  const stands = () => useStore.getState().canvas?.frames.find((frame) => frame.id === id)?.html === html
  await whenFrameSaved(id)
  const typedSince = htmlDrafts.getState()[id]
  if (!stands() || typed?.state === 'dirty' || (typedSince && typedSince !== typed))
    throw new Error(t('actions.frameChanged'))
  return stands
}

async function makeComponent(frame: Frame, selector: string, name: string) {
  if (refuseLocked(frame, selector) || linkedLayers(frame, [selector])) return null
  trackComponentInteraction('create')
  const framesBefore = useStore.getState().canvas?.frames ?? []
  try {
    const { component, frames } = await api.createComponent(
      frame.canvasId,
      { name, frameId: frame.id, element: selector },
      await savedWithPick(frame),
    )
    const items = (frames ?? []).flatMap((after) => {
      const before = framesBefore.find((candidate) => candidate.id === after.id)
      useStore.getState().upsertFrame(after)
      return before && before.html !== after.html
        ? [{ frameId: after.id, before: { html: before.html }, after: { html: after.html } }]
        : []
    })
    if (items.length) recordUpdates(items)
    useStore.getState().pushNotice(t('components.created', { name: component.name }))
    return component
  } catch (error) {
    notifyFailure(error, t('components.createFailed'), { canvasId: frame.canvasId, frameId: frame.id })
    return null
  }
}

/** The name a new component starts with: the element's own, else its first class, in title case. */
function suggestedName(frame: Frame, selector: string): string {
  const el = new DOMParser().parseFromString(frame.html, 'text/html').querySelector(selector)
  const raw =
    el?.getAttribute('data-name') ??
    el?.getAttribute('class')?.split(/\s+/)[0] ??
    el?.tagName.toLowerCase() ??
    'Component'
  const base = raw
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
  const taken = new Set(activeComponents(useStore.getState().canvas?.components).map((def) => def.name.toLowerCase()))
  let name = base
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} ${n}`
  return name
}

/** ⌘⌥K and the context menu: named from the element straight away, as renaming is one click later. */
export function promptMakeComponent(frame: Frame, selector: string) {
  void makeComponent(frame, selector, suggestedName(frame, selector))
}

/** Serialize inspector and context menu edits to each frame for this visit.
 * A queued edit takes its undo baseline from the preceding acknowledgement.
 * Never let a response replace a newer room update or revive a deleted frame. */
export function changeInstance(frame: Frame, change: InstanceChange) {
  trackComponentInteraction(change.detach ? 'detach' : change.reset ? 'reset_overrides' : 'edit_property')
  const session = editorSession()
  return queueInstanceEdit(frame, async (current) => {
    try {
      const before = current()
      if (
        !before ||
        !canEditOpenCanvas(useStore.getState()) ||
        refuseLocked(before, elementIdSelector(change.instanceId))
      )
        return
      if (savedByOthersSince(frame.id, frame.updatedAt) || session.htmlDrafts.getState()[frame.id]?.state === 'dirty') {
        tellEditFailed(t('components.changeFailed'), { frameId: frame.id })
        return
      }
      // Capture readiness before sending. The HTML may arrive while we wait,
      // but that cannot make an older undo baseline safe.
      const ready = frameHtmlReady(useStore.getState(), frame.id) && actorHtmlCurrent(before)
      const { frame: next, missing } = await api.changeInstances(frame.id, [change])
      const held = current()
      if (!held || next.id !== frame.id || next.canvasId !== frame.canvasId || held.updatedAt > next.updatedAt) return
      if (missing.length) {
        tellEditFailed(t('components.changeFailed'), { frameId: frame.id })
        return
      }
      if (session.htmlDrafts.getState()[frame.id]?.state === 'dirty') return
      // An actor may announce the new version before the HTML arrives. The
      // old HTML at that version still needs the full acknowledgement.
      const different = held.html !== before.html && held.html !== next.html
      if (different && (held.updatedAt === before.updatedAt || held.updatedAt === next.updatedAt)) return
      // If someone else saved in between, a whole-document undo could
      // discard their work. Only take the newly acknowledged frame.
      noteRoomHtml(next)
      if (!ready || different || savedByOthersSince(frame.id, before.updatedAt)) {
        useStore.getState().upsertFrame(next, { theirs: true })
        return
      }
      adopt(before, next)
    } catch (error) {
      const { canvasId, id: frameId } = frame
      notifyFailure(error, t('components.changeFailed'), { canvasId, frameId, shown: !!current() })
    }
  })
}

/** Into the selected element when there is one, else at the end of the selected frame,
 *  else onto the canvas in a frame of its own. */
export async function placeComponent(def: WireComponentDef) {
  const s = useStore.getState()
  const frame = s.selectedId ? s.canvas?.frames.find((candidate) => candidate.id === s.selectedId) : undefined
  try {
    if (frame) {
      const target = s.selectedElement?.frameId === frame.id ? s.selectedElement.selector : undefined
      if (target && linkedLayers(frame, [target]) === 'internal') {
        tellEditFailed(t('components.detachFirst'), { frameId: frame.id })
        return
      }
      if (frame.locked || (target && isLayerLocked(frame, target))) {
        tellEditFailed(t('components.locked'), { frameId: frame.id })
        return
      }
      const { frame: next } = target
        ? await api.insertInstance(
            frame.id,
            { component: def.id, target, position: 'after' },
            await savedWithPick(frame),
          )
        : await api.insertInstance(frame.id, { component: def.id })
      adopt(frame, next)
      return
    }
    if (!s.canvas) return
    const created = await api.createFrame(s.canvas.id, {
      name: def.name,
      ...(s.activePageId ? { pageId: s.activePageId } : {}),
      html: `<!doctype html><html><head></head><body style="margin:0"><doop-use component="${def.id}"></doop-use></body></html>`,
    })
    useStore.getState().upsertFrame(created)
    recordCreate(created)
    useStore.getState().select(created.id)
  } catch (error) {
    notifyFailure(error, t('components.placeFailed'), { canvasId: s.canvas?.id, frameId: frame?.id })
  }
}

/** The drag payload a component card carries; the canvas drop reads the component id from it. */
export const COMPONENT_DRAG_TYPE = 'application/x-doop-component'

/** The payload of a workspace library's card, for a component this canvas does not
 *  use yet: nothing is imported until the card is let go over the canvas. */
export const LIBRARY_COMPONENT_DRAG_TYPE = 'application/x-doop-library-component'

export interface LibraryComponentDrag {
  /** the library's canvas */
  libraryCanvasId: string
  componentId: string
}

export function libraryDragData(drag: LibraryComponentDrag): string {
  return JSON.stringify(drag)
}

/** Reads a drag's library payload; anything else that came under the type is no drop. */
export function parseLibraryDrag(data: string): LibraryComponentDrag | null {
  try {
    const parsed: unknown = JSON.parse(data)
    if (!parsed || typeof parsed !== 'object') return null
    const { libraryCanvasId, componentId } = parsed as Record<string, unknown>
    if (typeof libraryCanvasId !== 'string' || typeof componentId !== 'string') return null
    return libraryCanvasId && componentId ? { libraryCanvasId, componentId } : null
  } catch {
    return null
  }
}

type ClientPoint = { x: number; y: number }

/** A library card let go over the canvas: the component is taken up here first,
 *  then lands where one of the canvas's own would. A drop a locked frame refuses
 *  takes nothing up. */
export async function dropLibraryComponent(drag: LibraryComponentDrag, client: ClientPoint) {
  const s = useStore.getState()
  if (!s.canvas) return
  const canvasId = s.canvas.id
  if (frameAtPoint(s.canvas, s.activePageId ?? null, clientToWorld(client.x, client.y))?.locked) {
    tellEditFailed(t('components.locked'))
    return
  }
  let def: WireComponentDef
  try {
    def = await api.importComponent(canvasId, drag.libraryCanvasId, drag.componentId)
  } catch (error) {
    tellEditFailed(t('components.importFailed'), { error, canvasId })
    return
  }
  /* the person may have left for another canvas while the library answered */
  if (useStore.getState().canvas?.id !== canvasId) return
  /* the room's message may not have landed yet, and the drop reads the store */
  useStore.getState().setComponentLocal(def.id, def)
  await dropComponent(def.id, client)
}

/** A component card let go over the canvas: into the frame under the pointer,
 *  or as a new frame at that point when it lands on the paper. */
export async function dropComponent(componentId: string, client: ClientPoint) {
  const s = useStore.getState()
  const def = s.canvas?.components?.find((candidate) => candidate.id === componentId)
  if (!s.canvas || !def) return
  const point = clientToWorld(client.x, client.y)
  const frame = frameAtPoint(s.canvas, s.activePageId ?? null, point)
  try {
    if (frame) {
      if (frame.locked) {
        tellEditFailed(t('components.locked'), { frameId: frame.id })
        return
      }
      const { frame: next } = await api.insertInstance(frame.id, { component: def.id })
      adopt(frame, next)
      s.select(frame.id)
      return
    }
    const main = def.mainFrameId ? s.canvas.frames.find((candidate) => candidate.id === def.mainFrameId) : undefined
    const created = await api.createFrame(s.canvas.id, {
      name: def.name,
      ...(s.activePageId ? { pageId: s.activePageId } : {}),
      x: Math.round(point.x),
      y: Math.round(point.y),
      ...(main ? { width: main.width, height: main.height } : {}),
      html: `<!doctype html><html><head></head><body style="margin:0"><doop-use component="${def.id}"></doop-use></body></html>`,
    })
    useStore.getState().upsertFrame(created)
    recordCreate(created)
    useStore.getState().select(created.id)
  } catch (error) {
    notifyFailure(error, t('components.placeFailed'), { canvasId: s.canvas?.id, frameId: frame?.id })
  }
}

/** Delete a component. Nothing on the canvas changes: its instances keep their markup and
 *  stop following it, and it can be restored from any of them (restoreDeletedComponent). */
export async function removeComponent(def: WireComponentDef) {
  const s = useStore.getState()
  if (!s.canvas) return
  trackComponentInteraction('delete')
  try {
    const { instances_kept } = await api.deleteComponent(s.canvas.id, def.id)
    useStore
      .getState()
      .pushNotice(
        instances_kept
          ? t('components.deleted', { name: def.name, count: instances_kept })
          : t('components.deletedUnused', { name: def.name }),
      )
  } catch (error) {
    notifyFailure(error, t('components.deleteFailed'), { canvasId: s.canvas.id })
  }
}

/** Bring a deleted component back: its instances, never changed, follow it again. */
export async function restoreDeletedComponent(def: WireComponentDef) {
  const s = useStore.getState()
  if (!s.canvas) return
  trackComponentInteraction('restore')
  try {
    const { component } = await api.undeleteComponent(s.canvas.id, def.id)
    if (useStore.getState().canvas?.id === s.canvas.id) useStore.getState().setComponentLocal(component.id, component)
    useStore.getState().pushNotice(t('components.restored', { name: component.name }))
  } catch (error) {
    notifyFailure(error, t('components.restoreFailed'), { canvasId: s.canvas.id })
  }
}

/** Rename a component. Its instances are linked by id, so they keep working; the server
 *  refuses a name another component here has, and that reason is what the person sees.
 *  Not undoable, like its description. Resolves to the name the component now has (the
 *  server cleans what it is given), or null when it could not be saved. */
export async function renameComponent(def: WireComponentDef, value: string): Promise<string | null> {
  const name = value.trim()
  const s = useStore.getState()
  if (!s.canvas || !name) return null
  if (name === def.name) return def.name
  trackComponentInteraction('rename')
  try {
    const { component } = await api.updateComponent(s.canvas.id, def.id, { name })
    if (useStore.getState().canvas?.id === s.canvas.id) useStore.getState().setComponentLocal(component.id, component)
    return component.name
  } catch (error) {
    notifyFailure(error, t('components.renameFailed'), { canvasId: s.canvas.id })
    return null
  }
}

export function goToMain(def: WireComponentDef) {
  trackComponentInteraction('go_to_main')
  const s = useStore.getState()
  /* a library component's main lives on its library canvas */
  if (def.source?.library) {
    navigate(`/c/${def.source.canvasId}`)
    return
  }
  const frame = def.mainFrameId ? s.canvas?.frames.find((candidate) => candidate.id === def.mainFrameId) : undefined
  if (!frame) {
    tellEditFailed(t('components.mainGone', { name: def.name }))
    return
  }
  if (frame.pageId) s.setActivePage(frame.pageId)
  s.select(frame.id)
  s.requestFlyTo(frame.id)
}

/** Mark an element of a main as something each instance can set, or fill. */
export function exposeOnMain(
  frame: Frame,
  selector: string,
  attribute: typeof DOOP_ATTR.prop | typeof DOOP_ATTR.slot,
): boolean {
  const doc = new DOMParser().parseFromString(frame.html, 'text/html')
  const el = doc.querySelector(selector)
  if (!el) return false
  const base = toPropName(el.getAttribute('data-name') ?? el.getAttribute('class')?.split(/\s+/).at(-1) ?? el.tagName)
  el.setAttribute(attribute, attribute === DOOP_ATTR.prop ? (el.tagName === 'IMG' ? `src:${base}` : base) : base)
  trackComponentInteraction(attribute === DOOP_ATTR.prop ? 'expose_property' : 'expose_slot')
  return replaceLayerHtml(frame, selector, el.outerHTML)
}
