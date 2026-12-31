import type { EditorSession } from './editorSession'
import { prepareCaptureStyles, captureLoadFailed } from './captureStyleAssets'
import type { Frame } from '../../shared/types'
import { stackOf, sortByStack } from '../../shared/frameStack'
import { frameConflict } from './frameMutations'
import { api } from './api'
import { currentPageCanvas } from './pages'
import { useStore } from './store'
import { tellEditFailed } from './tellEditFailed'
import { dropEntry, keepShell, noteSaved, recordShellRewrite, trackSave, type HistoryEntry } from './history'
import { buildLayerTree, elementHtml, placeElement, setElementsHidden, type LayerNode } from './layers'
import { isStackLocked, standaloneDocument, standaloneSelector } from './layerEdits'
import { carriedCss, newScope, renameInCss, scopeMarkup, withCarriedCss } from './styleCarry'
import { DOOP_ATTR } from '../../shared/doopAttrs'

const GROUP = 'group'
const COMPONENT_MAIN = `[${DOOP_ATTR.component}]`

interface Box {
  x: number
  y: number
  width: number
  height: number
}

type ShellPatch = Pick<Frame, 'html' | 'name' | 'x' | 'y' | 'width' | 'height' | 'hidden'>

const round2 = (n: number) => Math.round(n * 100) / 100
const pct = (n: number, of: number) => `${round2((n / of) * 100)}%`

function shapeOf(frame: Frame): { node: LayerNode; html: string } | null {
  const selector = standaloneSelector(frame)
  const node = selector ? buildLayerTree(frame.html)[0] : undefined
  const html = selector ? elementHtml(frame.html, selector) : null
  return node && html !== null ? { node, html } : null
}

function holdsMain(html: string): boolean {
  return !!new DOMParser().parseFromString(html, 'text/html').querySelector(COMPONENT_MAIN)
}

function hasComments(frameId: string): boolean {
  return useStore.getState().comments.some((c) => c.frameId === frameId)
}

/* A frame-relative pin would shift when grouping changes the frame bounds. */
function hasFramePins(frameId: string): boolean {
  return useStore.getState().comments.some((c) => c.frameId === frameId && !c.elementId && c.x !== undefined)
}

const FRAME_PINS = 'has comments pinned to its frame, which would move with the frame’s corner'

/* Child boxes alone cannot capture transforms on the parent. */
function transformed(el: Element | null): boolean {
  if (!(el instanceof HTMLElement || el instanceof SVGElement)) return false
  const { style } = el
  return [style.transform, style.rotate, style.scale, style.translate].some((v) => v && v !== 'none')
}

function lengthIn(value: string, of: number): number | null {
  const v = value.trim()
  if (v === '' || v === '0') return 0
  const px = /^(-?[\d.]+)px$/.exec(v)
  if (px) return Number(px[1])
  const percent = /^(-?[\d.]+)%$/.exec(v)
  return percent ? (Number(percent[1]) / 100) * of : null
}

function boxIn(el: HTMLElement | SVGElement, frame: Box): Box | null {
  const { style } = el
  if (style.position !== 'absolute') return null
  const x = lengthIn(style.left, frame.width)
  const y = lengthIn(style.top, frame.height)
  const width = lengthIn(style.width, frame.width)
  const height = lengthIn(style.height, frame.height)
  if (x === null || y === null || width === null || height === null) return null
  return { x, y, width, height }
}

function elementOf(markup: string): HTMLElement | SVGElement | null {
  const tpl = document.createElement('template')
  tpl.innerHTML = markup
  const el = tpl.content.firstElementChild
  return el instanceof HTMLElement || el instanceof SVGElement ? el : null
}

/** A rotated frame's box may differ from its visible position. */
export function groupableCanvasShapes(frames: Frame[]): Frame[] | null {
  if (frames.length < 2) return null
  const pageId = frames[0]!.pageId
  const ok = frames.every(
    (f) => f.pageId === pageId && !f.rotation && !isStackLocked(f) && standaloneSelector(f) !== null,
  )
  return ok ? sortByStack(frames) : null
}

/** Keep the frontmost frame as the group. Comments and component mains cannot move off their original frames. */
export function groupCanvasShapes(shapes: Frame[], name: string): boolean {
  const ready = prepareCaptureStyles(...shapes.map((f) => f.html))
  if (ready) {
    trackSave(
      ready
        .then(() => {
          const current = useStore.getState().canvas?.frames
          if (shapes.every((shape) => current?.find((f) => f.id === shape.id) === shape))
            groupCanvasShapes(shapes, name)
        })
        .catch((error: unknown) => captureLoadFailed(error, shapes[0]!.canvasId)),
    )
    return true
  }
  const host = shapes.at(-1)
  const others = shapes.slice(0, -1)
  if (!host || !others.length) return false
  const keeps = others.find((f) => hasComments(f.id) || holdsMain(f.html))
  if (keeps) {
    tellEditFailed(`“${keeps.name}” has comments or a component main, so it can only be grouped as the frontmost shape`)
    return false
  }
  const x = Math.min(...shapes.map((f) => f.x))
  const y = Math.min(...shapes.map((f) => f.y))
  const box: Box = {
    x,
    y,
    width: Math.max(1, Math.max(...shapes.map((f) => f.x + f.width)) - x),
    height: Math.max(1, Math.max(...shapes.map((f) => f.y + f.height)) - y),
  }
  if ((box.x !== host.x || box.y !== host.y) && hasFramePins(host.id)) {
    tellEditFailed(`“${host.name}” ${FRAME_PINS}`)
    return false
  }
  const group = document.createElement('div')
  group.setAttribute(DOOP_ATTR.drawing, GROUP)
  group.setAttribute('data-name', name)
  let html = standaloneDocument(group.outerHTML, { measured: false })
  const groupPath = buildLayerTree(html)[0]?.selector
  if (!groupPath) return false
  const scopes = new Map<string, string>()
  /* Prepend from front to back to preserve stacking order. */
  for (const shape of [...shapes].reverse()) {
    const found = shapeOf(shape)
    const scope = newScope()
    const el = found && elementOf(scopeMarkup(found.html, scope))
    const at = el && boxIn(el, shape)
    if (!found || !el || !at) {
      tellEditFailed(`“${shape.name}” is placed in a way a group can’t keep yet`)
      return false
    }
    /* Use percentages so resizing the group scales the shapes together. */
    el.style.setProperty('left', pct(shape.x - box.x + at.x, box.width))
    el.style.setProperty('top', pct(shape.y - box.y + at.y, box.height))
    el.style.setProperty('width', pct(at.width, box.width))
    el.style.setProperty('height', pct(at.height, box.height))
    if (shape.name !== found.node.label) el.setAttribute(DOOP_ATTR.name, shape.name)
    const moved = placeElement(html, { selector: groupPath, place: 'inside' }, el.outerHTML)
    if (!moved) {
      tellEditFailed(`Couldn’t group “${shape.name}”`)
      return false
    }
    /* Scope styles per shape and remap colliding IDs with their references. */
    const css = renameInCss(carriedCss(shape.html, found.node.selector, scope), moved.renamed)
    html = withCarriedCss(moved.html, css, scope)
    scopes.set(shape.id, scope)
  }
  const children = buildLayerTree(html)[0]?.children ?? []
  const hidden = shapes.flatMap((f, i) => (f.hidden && children[i] ? [children[i].selector] : []))
  if (hidden.length) html = setElementsHidden(html, hidden, true) ?? html
  const patch: ShellPatch = {
    html,
    name,
    x: Math.round(box.x),
    y: Math.round(box.y),
    width: Math.round(box.width),
    height: Math.round(box.height),
    hidden: false,
  }
  const store = useStore.getState()
  const hostAfter = { ...host, ...patch }
  store.patchFrameLocal(host.id, patch)
  for (const f of others) store.removeFrame(f.id)
  store.select(host.id)
  store.setSelectedElement({ frameId: host.id, selector: groupPath })
  const entry = recordShellRewrite({ before: host, after: hostAfter }, [], others)
  trackSave(saveGroup(host, patch, others, scopes, entry))
  return true
}

/*
 * Save the group before deleting source frames. If a collaborator edited a source, remove its copy from the
 * group.
 */
async function saveGroup(
  host: Frame,
  patch: ShellPatch,
  others: Frame[],
  scopes: Map<string, string>,
  entry: ReturnType<typeof recordShellRewrite>,
) {
  let saved: Frame
  try {
    saved = await api.updateFrame(host.id, patch, host.updatedAt)
    noteSaved(entry, saved)
  } catch (err) {
    dropEntry(entry)
    const s = useStore.getState()
    const remote = frameConflict(err)
    if (remote?.id === host.id) s.upsertFrame(remote, { theirs: true })
    else restore(host)
    for (const f of others) restore(f)
    tellEditFailed('Couldn’t group the shapes', { error: err, frameId: host.id, canvasId: host.canvasId })
    return
  }
  let html = patch.html
  for (const f of others) {
    try {
      await api.deleteFrame(f.id, f.updatedAt)
    } catch (err) {
      const remote = frameConflict(err)
      useStore.getState().upsertFrame(remote?.id === f.id ? remote : f)
      html = withoutScope(html, scopes.get(f.id))
      try {
        saved = await api.updateFrame(host.id, { html }, saved.updatedAt)
        noteSaved(entry, saved)
        useStore.getState().patchFrameLocal(host.id, { html })
        keepShell(entry, f.id, { html })
        tellEditFailed(`“${f.name}” changed while grouping and stayed out of the group`, {
          frameId: f.id,
          canvasId: f.canvasId,
        })
      } catch {
        /* A subsequent group edit may have retained the copy. */
        keepShell(entry, f.id, {})
        tellEditFailed(`“${f.name}” changed while grouping; check the group for a second copy`, {
          frameId: f.id,
          canvasId: f.canvasId,
        })
      }
    }
  }
}

/* Never restore over a newer save. */
function restore(frame: Frame) {
  const s = useStore.getState()
  const current = s.canvas?.frames.find((f) => f.id === frame.id)
  if (!current || current.updatedAt <= frame.updatedAt) s.upsertFrame(frame)
}

function withoutScope(html: string, scope: string | undefined): string {
  if (!scope) return html
  const doc = new DOMParser().parseFromString(html, 'text/html')
  for (const el of doc.querySelectorAll(`[${DOOP_ATTR.carriedScope}="${scope}"]`)) el.remove()
  return '<!doctype html>\n' + doc.documentElement.outerHTML
}

/** Null means the frame is not a standalone shape. A reason explains why a shape must stay. */
export type ShapeVerdict = 'shape' | { reason: string } | null

const staysReason = (name: string) => `“${name}” has comments or a component main, so it stayed on the canvas`

export function htmlVerdict(frame: Frame): ShapeVerdict {
  if (standaloneSelector(frame) === null) return null
  if (holdsMain(frame.html)) return { reason: staysReason(frame.name) }
  const found = shapeOf(frame)
  const el = found && elementOf(found.html)
  if (!found || !el || !boxIn(el, frame)) return { reason: `“${frame.name}” is placed in a way a frame can’t keep yet` }
  return 'shape'
}

/** Check comments separately because the HTML cache cannot see new pins. */
export function commentsVerdict(frame: Frame, verdict: ShapeVerdict): ShapeVerdict {
  return verdict !== null && hasComments(frame.id) ? { reason: staysReason(frame.name) } : verdict
}

export function shapeVerdict(frame: Frame): ShapeVerdict {
  return commentsVerdict(frame, htmlVerdict(frame))
}

/* Measure coverage relative to the shape's own area. */
function covered(f: Frame, box: Box): boolean {
  const x = Math.min(f.x + f.width, box.x + box.width) - Math.max(f.x, box.x)
  const y = Math.min(f.y + f.height, box.y + box.height) - Math.max(f.y, box.y)
  return x > 0 && y > 0 && x * y * 2 >= f.width * f.height
}

/** Cache only the eligibility checks that stay valid as a drag moves. */
export function shapesInside(
  frames: Frame[],
  box: Box,
  pageId: string | null,
  probe: (frame: Frame) => ShapeVerdict = shapeVerdict,
): { shapes: Frame[]; skipped: { frame: Frame; reason: string }[] } {
  const inside = frames.filter(
    (f) => (f.pageId ?? null) === pageId && !f.hidden && !f.rotation && covered(f, box) && !isStackLocked(f),
  )
  const skipped: { frame: Frame; reason: string }[] = []
  const shapes: Frame[] = []
  for (const frame of sortByStack(inside)) {
    const verdict = probe(frame)
    if (verdict === 'shape') shapes.push(frame)
    else if (verdict) skipped.push({ frame, reason: verdict.reason })
  }
  return { shapes, skipped }
}

/** Keep one scope per source so a failed removal can be undone independently. */
export function framedShapesDocument(
  frameHtml: string,
  box: Box,
  shapes: Frame[],
): { html: string; scopes: Map<string, string> } | null {
  let html = frameHtml
  let after: string | null = null
  const scopes = new Map<string, string>()
  for (const shape of shapes) {
    const found = shapeOf(shape)
    const scope = newScope()
    const el = found && elementOf(scopeMarkup(found.html, scope))
    const at = el && boxIn(el, shape)
    if (!found || !el || !at) return null
    el.style.setProperty('left', `${round2(shape.x - box.x + at.x)}px`)
    el.style.setProperty('top', `${round2(shape.y - box.y + at.y)}px`)
    el.style.setProperty('width', `${round2(at.width)}px`)
    el.style.setProperty('height', `${round2(at.height)}px`)
    /* A z-index that did nothing in an isolated frame could reorder the combined shapes. */
    el.style.setProperty('isolation', 'isolate')
    el.style.setProperty('z-index', 'auto')
    if (shape.name !== found.node.label) el.setAttribute(DOOP_ATTR.name, shape.name)
    const placed = placeElement(
      html,
      after ? { selector: after, place: 'after' } : { selector: 'body', place: 'inside' },
      el.outerHTML,
    )
    if (!placed) return null
    html = withCarriedCss(
      placed.html,
      renameInCss(carriedCss(shape.html, found.node.selector, scope), placed.renamed),
      scope,
    )
    scopes.set(shape.id, scope)
    after = placed.selector
  }
  return { html, scopes }
}

/* A newer source edit wins over the conditional deletion. */
export async function saveWrappedShells(
  frame: Frame,
  shells: Frame[],
  scopes: Map<string, string>,
  entry: HistoryEntry | null,
  session: EditorSession,
): Promise<void> {
  let html = frame.html
  let saved = frame
  for (const f of shells) {
    try {
      await api.deleteFrame(f.id, f.updatedAt)
    } catch (err) {
      const remote = frameConflict(err)
      if (!session.disposed) useStore.getState().upsertFrame(remote?.id === f.id ? remote : f)
      html = withoutScope(html, scopes.get(f.id))
      try {
        saved = await api.updateFrame(frame.id, { html }, saved.updatedAt)
        if (session.disposed) continue
        if (entry) {
          noteSaved(entry, saved)
          keepShell(entry, f.id, { html })
        }
        useStore.getState().patchFrameLocal(frame.id, { html })
        tellEditFailed(`“${f.name}” changed while the frame drew around it, so it stayed on the canvas`, {
          frameId: f.id,
          canvasId: f.canvasId,
        })
      } catch {
        /* A subsequent edit may have retained the copy. */
        if (session.disposed) continue
        if (entry) keepShell(entry, f.id, {})
        tellEditFailed(`“${f.name}” changed while the frame drew; check the frame for a second copy`, {
          frameId: f.id,
          canvasId: f.canvasId,
        })
      }
    }
  }
}

export function selectedCanvasGroup(): Frame | null {
  const s = useStore.getState()
  const picked = s.selectedElement
  const frames = currentPageCanvas()?.frames ?? []
  const ids = picked ? [picked.frameId] : s.selectedIds
  if (ids.length !== 1) return null
  const frame = frames.find((f) => f.id === ids[0])
  if (!frame || isStackLocked(frame) || frame.rotation) return null
  const shape = standaloneSelector(frame)
  if (!shape || (picked && picked.selector !== shape)) return null
  const doc = new DOMParser().parseFromString(frame.html, 'text/html')
  const root = doc.body.querySelector(`:scope > [${DOOP_ATTR.drawing}]`)
  return root?.getAttribute(DOOP_ATTR.drawing) === GROUP && root.children.length ? frame : null
}

/** The frontmost shape keeps the group frame. Splitting must preserve attached comments and component mains. */
export function ungroupCanvasGroup(host: Frame): Promise<boolean> {
  /* Register the whole split so an immediate undo waits for it. */
  const { activePageId, selectedIds } = useStore.getState()
  const split = () => splitGroup(host, activePageId, selectedIds)
  const ready = prepareCaptureStyles(host.html)
  const run = ready ? ready.then(split).catch((error: unknown) => captureLoadFailed(error, host.canvasId)) : split()
  trackSave(run)
  return run
}

async function splitGroup(
  host: Frame,
  pageAtStart: string | null,
  selectionAtStart: readonly string[],
): Promise<boolean> {
  const layers = buildLayerTree(host.html)[0]?.children ?? []
  const kept = layers.at(-1)
  if (!kept) return false
  const doc = new DOMParser().parseFromString(host.html, 'text/html')
  const wrapper = doc.body.querySelector(`:scope > [${DOOP_ATTR.drawing}]`)
  if (host.rotation || transformed(wrapper)) {
    tellEditFailed('A turned or flipped group can’t be ungrouped on the canvas yet')
    return false
  }
  const commented = new Set(
    useStore
      .getState()
      .comments.filter((c) => c.frameId === host.id && c.elementId)
      .map((c) => c.elementId!),
  )
  /* Removing the wrapper would orphan its comments. */
  const wrapperId = wrapper?.getAttribute(DOOP_ATTR.id)
  if (wrapperId && commented.has(wrapperId)) {
    tellEditFailed(`“${host.name}” has comments on the group itself, which would lose their place`)
    return false
  }
  const groupHidden = host.hidden || !!wrapper?.hasAttribute(DOOP_ATTR.hidden)
  const parts: { node: LayerNode; markup: string; box: Box; name: string; hidden: boolean; scope: string }[] = []
  for (const node of layers) {
    const markup = elementHtml(host.html, node.selector)
    const live = doc.querySelector(node.selector)
    if (markup === null || !live) return false
    if (node !== kept) {
      const ids = [live, ...live.querySelectorAll(`[${DOOP_ATTR.id}]`)].map((el) => el.getAttribute(DOOP_ATTR.id))
      if (
        ids.some((id) => id && commented.has(id)) ||
        live.matches(COMPONENT_MAIN) ||
        live.querySelector(COMPONENT_MAIN)
      ) {
        tellEditFailed(`“${node.label}” has comments or a component main; only the frontmost layer can keep them`)
        return false
      }
    }
    const scope = newScope()
    const el = elementOf(scopeMarkup(markup, scope))
    const at = el && boxIn(el, host)
    if (!el || !at) {
      tellEditFailed(`“${node.label}” is placed in a way that can’t be ungrouped on the canvas yet`)
      return false
    }
    const ownHidden = el.hasAttribute(DOOP_ATTR.hidden)
    const hidden = ownHidden || groupHidden
    const name = el.getAttribute(DOOP_ATTR.name) ?? node.label
    el.removeAttribute(DOOP_ATTR.name)
    parts.push({
      node,
      markup: ownHidden ? unhide(el) : el.outerHTML,
      box: { x: host.x + at.x, y: host.y + at.y, width: at.width, height: at.height },
      name,
      hidden,
      scope,
    })
  }
  const shellOf = (part: (typeof parts)[number]) => {
    const html = standaloneDocument(part.markup, { measured: false })
    return html ? withCarriedCss(html, carriedCss(host.html, part.node.selector, part.scope), part.scope) : ''
  }
  const front = parts.at(-1)!
  const rest = parts.slice(0, -1)
  const moves = Math.round(front.box.x) !== host.x || Math.round(front.box.y) !== host.y
  if (moves && hasFramePins(host.id)) {
    tellEditFailed(`“${host.name}” ${FRAME_PINS}`)
    return false
  }
  const stack = sortByStack((currentPageCanvas()?.frames ?? []).filter((f) => f.pageId === host.pageId))
  const below = stack[stack.findIndex((f) => f.id === host.id) - 1]
  const hi = stackOf(host)
  const lo = below ? stackOf(below) : hi - 1
  const started = host
  const results = await Promise.allSettled(
    rest.map((part, i) => {
      const html = shellOf(part)
      if (!html) return Promise.reject(new Error('empty'))
      return api.createFrame(host.canvasId, {
        name: part.name,
        pageId: host.pageId,
        x: Math.round(part.box.x),
        y: Math.round(part.box.y),
        width: Math.max(1, Math.round(part.box.width)),
        height: Math.max(1, Math.round(part.box.height)),
        hidden: part.hidden,
        html,
        z: lo + ((hi - lo) * (i + 1)) / (rest.length + 1),
      })
    }),
  )
  const created = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
  const live = useStore.getState().canvas?.frames.find((f) => f.id === host.id)
  const html = shellOf(front)
  if (created.length !== rest.length || !html || live?.html !== started.html || live.updatedAt !== started.updatedAt) {
    tellEditFailed(
      created.length !== rest.length ? 'Couldn’t ungroup the shapes' : 'The group changed meanwhile; it stays as it is',
      { frameId: host.id, canvasId: host.canvasId },
    )
    for (const f of created) trackSave(api.deleteFrame(f.id, f.updatedAt).catch(() => undefined))
    return false
  }
  const patch: ShellPatch = {
    html,
    name: front.name,
    x: Math.round(front.box.x),
    y: Math.round(front.box.y),
    width: Math.max(1, Math.round(front.box.width)),
    height: Math.max(1, Math.round(front.box.height)),
    hidden: front.hidden,
  }
  const store = useStore.getState()
  for (const f of created) store.upsertFrame(f)
  store.patchFrameLocal(host.id, patch)
  /* Preserve a selection made while the split was pending. */
  const unmoved =
    store.activePageId === pageAtStart &&
    store.selectedIds.length === selectionAtStart.length &&
    selectionAtStart.every((id) => store.selectedIds.includes(id))
  if (unmoved) store.selectMany([...created.map((f) => f.id), host.id])
  const entry = recordShellRewrite({ before: host, after: { ...host, ...patch } }, created, [])
  trackSave(
    api.updateFrame(host.id, patch, host.updatedAt).then(
      (saved) => noteSaved(entry, saved),
      (err: unknown) => {
        dropEntry(entry)
        const s = useStore.getState()
        const remote = frameConflict(err)
        if (remote?.id === host.id) s.upsertFrame(remote, { theirs: true })
        else restore(host)
        for (const f of created) {
          s.removeFrame(f.id)
          trackSave(api.deleteFrame(f.id, f.updatedAt).catch(() => s.upsertFrame(f)))
        }
        tellEditFailed('Couldn’t ungroup the shapes', { error: err, frameId: host.id, canvasId: host.canvasId })
      },
    ),
  )
  return true
}

/* After splitting, visibility belongs to the new frame. */
function unhide(el: HTMLElement | SVGElement): string {
  const tpl = document.createElement('template')
  tpl.content.append(el.cloneNode(true))
  const wrapped = `<body>${tpl.innerHTML}</body>`
  const path = buildLayerTree(wrapped)[0]?.selector
  const shown = path ? setElementsHidden(`<!doctype html><html><head></head>${wrapped}</html>`, [path], false) : null
  if (!shown) return tpl.innerHTML
  return new DOMParser().parseFromString(shown, 'text/html').body.innerHTML
}
