import { answer, shown } from './answer'
import { designRect, setBleed, viewX } from './bleed'
import {
  adoptRuntimePort,
  apply,
  editorWindow,
  hasOwn,
  isTrusted,
  postToEditor,
  readMessageData,
  readMessageSource,
  runtimePort,
  sendToEditor,
} from './channel'
import { sheetOutranksInline } from './inlineStyle'
import { isLocked, styleTarget } from './dom'
import { layerPlacement, moveTarget, placementOrigin } from './drop'
import { activeEl } from './textSelection'
import {
  activate,
  deactivate,
  editableText,
  endEditFromFrame,
  placeCaret,
  selectAllIn,
  setEdit,
  showDocument,
} from './edit'
import { flushTextSave, needed } from './save'
import { elementGeometry, ownRotation, renderedBox, sizable } from './geometry'
import { setHeld } from './hold'
import {
  contextHit,
  describe,
  drawingHit,
  hitInfo,
  hoverProbe,
  textHoverProbe,
  linkHrefAt,
  measure,
  moveHit,
  probe,
  probeTarget,
} from './hit'
import { setCropEditing } from './cropVisibility'
import { imageCropTarget, replaceImage } from './images'
import { inspect, rootFill } from './inspect'
import { editGeometry } from './move'
import { whenRevealed } from './morph'
import { pathInfo, setMovingDrawing, setPathEditing } from './paths'
import { protoHtmlChanged, type ProtoMessageType } from './proto'
import type { EditorMessage, EditorMessageOf } from './protocol'
import { exportSnapshot } from './serialize'
import { setCanvasCursor, setOutlines } from './sheets'
import {
  applyStyle,
  beginPanelEdit,
  beginStyleEdit,
  endStyleEdit,
  flushStyleSave,
  panelEditFor,
  partPreview,
  styleSavePending,
} from './styles'
import { firstTextRun, formatLayers, formatText, runDecoration } from './text'
import { clearTimeout, setTimeout } from './timers'
import type { Rect } from './types'
import type { InspectedLayer } from '../lib/frameBridge'
import { DOOP_ATTR } from '../../shared/doopAttrs'
import { elementPath } from '../../shared/elementPath'

const LOADS_SETTLE_MS = 100
const LOADS_MAX_WAIT_MS = 500
let settledTimer = 0
let overdueTimer = 0

/** the document's look changed: the editor refreshes what it measured */
function notifyFrameUpdated(): void {
  clearTimeout(settledTimer)
  clearTimeout(overdueTimer)
  overdueTimer = 0
  postToEditor({ type: 'doop:frame-updated' })
}

/* The editor then asks about every element it outlines or pins, so a page of
   images that come in one after the other is told of once, and one that never
   stops loading them twice a second. */
function notifyLoaded(): void {
  clearTimeout(settledTimer)
  settledTimer = setTimeout(notifyFrameUpdated, LOADS_SETTLE_MS)
  overdueTimer ||= setTimeout(notifyFrameUpdated, LOADS_MAX_WAIT_MS)
}

export function installFrameUpdates(): void {
  document.fonts.addEventListener('loadingdone', notifyLoaded)
  /* A linked sheet can declare unused faces without loading any font files.
     Capture its non-bubbling load event, including links added by later renders. */
  document.addEventListener(
    'load',
    (ev) => {
      const el = ev.target as Element | null
      if (
        el &&
        (el.tagName === 'IMG' || (el.tagName === 'LINK' && (el as HTMLLinkElement).relList.contains('stylesheet')))
      )
        notifyLoaded()
    },
    true,
  )
}

/* a computed style per property, a text run's own where asked: what
   ⌥⌘C copies */
function computedValues(selector: unknown, properties: unknown[], fromTextRun: boolean): Record<string, string> | null {
  const computedEl = styleTarget(selector)
  if (!computedEl) return null
  const run = fromTextRun ? firstTextRun(computedEl) : computedEl
  const cs = getComputedStyle(run)
  const values: Record<string, string> = {}
  properties.forEach((name) => {
    values[name as string] =
      name === 'text-decoration-line' && run !== computedEl
        ? runDecoration(run, computedEl)
        : cs.getPropertyValue(name as string)
  })
  return values
}

/* every picked layer that can move moves by the same delta, a picked
   parent carrying its picked descendants */
function nudge(selectors: unknown[], dx: number | undefined, dy: number | undefined): boolean {
  const movable = selectors
    .map((selector) => {
      try {
        return { selector, el: document.querySelector(selector as string) }
      } catch {
        return { selector, el: null }
      }
    })
    .filter((p): p is { selector: unknown; el: Element } => !!p.el && elementGeometry(p.el).enabled)
  const moved = movable
    .filter((p) => !movable.some((other) => other.el !== p.el && other.el.contains(p.el)))
    .map((p) => editGeometry(p.selector, { kind: 'nudge', dx, dy }))
  return moved.indexOf(true) !== -1
}

/* a ⌘-clicked #link: to the element it names, or the top for a bare # */
function scrollToAnchor(id: string): void {
  let anchorId = id
  try {
    anchorId = decodeURIComponent(id)
  } catch {
    /* keep it as written */
  }
  /* as a browser does: an element named so wins, even one named top */
  const anchorEl = anchorId ? document.getElementById(anchorId) || document.getElementsByName(anchorId)[0] : null
  if (anchorEl) anchorEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
  else if (!anchorId || anchorId === 'top') window.scrollTo({ top: 0, behavior: 'smooth' })
}

/* the Layers panel's rename lands on the live element too */
function rename(selector: unknown, name: unknown, elementId: unknown): boolean {
  const namedEl = styleTarget(selector)
  if (namedEl) {
    if (typeof name === 'string') namedEl.setAttribute(DOOP_ATTR.name, name)
    else if (name === null) namedEl.removeAttribute(DOOP_ATTR.name)
    /* the saved document stamps the element's id with its name; the live
       one follows, and a rolled-back stamp (null) comes off again */
    if (typeof elementId === 'string' && !namedEl.hasAttribute(DOOP_ATTR.id))
      namedEl.setAttribute(DOOP_ATTR.id, elementId)
    else if (elementId === null) namedEl.removeAttribute(DOOP_ATTR.id)
  }
  return !!namedEl
}

// Mirror the Layers eye in the live document, including during text edits.
function setVisibility(selector: unknown, hidden: unknown): boolean {
  const hideEl = styleTarget(selector)
  if (hideEl && hideEl.hasAttribute(DOOP_ATTR.hidden) !== !!hidden) {
    const hideStyle = hideEl.style
    if (hidden) {
      if (hideStyle.display) {
        const priority = hideStyle.getPropertyPriority('display')
        hideEl.setAttribute(DOOP_ATTR.display, hideStyle.display + (priority ? ' !' + priority : ''))
      }
      hideEl.setAttribute(DOOP_ATTR.hidden, 'true')
      hideStyle.setProperty('display', 'none', 'important')
      if (activeEl && hideEl.contains(activeEl)) deactivate()
    } else {
      const prior = hideEl.getAttribute(DOOP_ATTR.display)
      hideEl.removeAttribute(DOOP_ATTR.hidden)
      hideEl.removeAttribute(DOOP_ATTR.display)
      if (prior) {
        const parts = prior.split(' !')
        hideStyle.setProperty('display', parts[0]!, parts[1] || '')
      } else hideStyle.removeProperty('display')
      if (!hideEl.getAttribute('style')) hideEl.removeAttribute('style')
    }
  }
  return !!hideEl
}

/* a lock set from the Layers panel lands on the live element at once: a
   save made before the new document is shown here serializes this one, and
   would drop the attribute. A lock over the element being typed in closes
   that text. */
function setLock(selector: unknown, locked: unknown): boolean {
  const lockEl = styleTarget(selector)
  if (lockEl) {
    if (locked) {
      lockEl.setAttribute(DOOP_ATTR.locked, 'true')
      if (activeEl && lockEl.contains(activeEl)) deactivate()
    } else lockEl.removeAttribute(DOOP_ATTR.locked)
  }
  return !!lockEl
}

/* where a stored selector is now: comment pins, the outlines of a pick */
function locate(d: EditorMessageOf<'doop:locate'>): void {
  let found: Rect | null = null
  /* undefined, not null, until the selector resolves: the reply's box keeps its old value */
  let target: Element | null | undefined
  try {
    target = d.selector ? document.querySelector(d.selector) : null
    if (target) found = designRect(target)
  } catch {
    /* bad selector -> null */
  }
  const canSize = !!target && sizable(target)
  answer('doop:locate-result', d.reqId, {
    selector: d.selector,
    path: target ? elementPath(target) : null,
    tag: target ? target.tagName.toLowerCase() : null,
    rect: found,
    sizable: canSize,
    rotation: canSize ? ownRotation(target!) || 0 : 0,
    box: target && found ? renderedBox(target, found) : null,
    locked: !!target && isLocked(target),
  })
}

/* A frame-updated message only means the DOM changed. Wait for two
   animation callbacks with recent timestamps, ignoring older ticks queued
   while the overview was rendering. This estimates readiness, not paint
   completion. A newer request supersedes any outstanding sample. */
let zoomSample = 0
function zoomReady({ since, timeout, reqId }: EditorMessageOf<'doop:zoom-ready'>) {
  cancelAnimationFrame(zoomSample)
  let fresh = 0
  function sample(time: number) {
    const now = performance.now()
    if (performance.timeOrigin + now - since >= timeout) return
    fresh = time + performance.timeOrigin >= since && now - time < 45 ? fresh + 1 : 0
    if (fresh < 2) zoomSample = requestAnimationFrame(sample)
    else answer('doop:zoom-ready-result', reqId, {})
  }
  zoomSample = requestAnimationFrame(sample)
}

function inspectUnlocked(selectors: string[]): InspectedLayer[] {
  return selectors.flatMap((selector) => {
    const info = !isLocked(styleTarget(selector)) && inspect(selector)
    return info ? [{ selector, info }] : []
  })
}

/* The prototype's own messages are proto.ts's to hear, session replay's
   replay.ts's; everything else the editor sends is handled here. */
type CommandType = Exclude<EditorMessage['type'], ProtoMessageType | 'doop:replay'>

/* One handler per message the editor sends (protocol.ts): a message added
   there without a handler here is a type error. The fields are the editor's
   (frameBridge posts them typed); the checks some handlers make on them are
   the ones they always made. */
const handlers: { [T in CommandType]: (d: EditorMessageOf<T>, ev: MessageEvent) => void } = {
  'doop:runtime-port': (_d, ev) => {
    if (!runtimePort && ev.ports && ev.ports[0]) adoptRuntimePort(ev.ports[0])
  },
  'doop:inspect': (d) => answer('doop:inspect-result', d.reqId, { info: inspect(d.selector) }),
  'doop:inspect-layers': (d) => answer('doop:inspect-layers-result', d.reqId, { layers: inspectUnlocked(d.selectors) }),
  /* one Design panel edit across every layer picked in this frame: begun,
     previewed and committed as one undo step, then read back per layer */
  'doop:design-selection': (d) => {
    const selectors = d.targets.map((target) => target.selector)
    if (d.phase === 'begin' || d.phase === 'apply') beginPanelEdit(selectors)
    const edit = panelEditFor(selectors)
    if (edit && (d.phase === 'apply' || d.phase === 'preview')) {
      for (const { selector, styles, geometry } of d.targets) {
        if (styles) applyStyle(selector, styles)
        if (geometry) editGeometry(selector, geometry)
      }
    }
    if (edit && (d.phase === 'apply' || d.phase === 'commit' || d.phase === 'cancel'))
      endStyleEdit(edit.selector, d.phase === 'cancel')
    if (d.phase === 'begin' || d.phase === 'preview') return answer('doop:design-selection-result', d.reqId, {})
    answer('doop:design-selection-result', d.reqId, { layers: inspectUnlocked(selectors) })
  },
  'doop:root-fill': (d) => answer('doop:root-fill-result', d.reqId, { fill: rootFill() }),
  'doop:outlines': (d) => setOutlines(d.on === true),
  'doop:hold': (d) => setHeld(d.on === true),
  'doop:bleed': (d) => {
    if (typeof d.px === 'number') setBleed(d.px)
  },
  'doop:computed': (d) => {
    if (!Array.isArray(d.properties)) return
    answer('doop:computed-result', d.reqId, {
      values: computedValues(d.selector, d.properties, d.fromTextRun === true),
    })
  },
  'doop:settle': (d) => {
    settle()
    // Undo must receive all pending saves before this acknowledgement.
    if (runtimePort) sendToEditor({ event: 'settled', reqId: d.reqId })
  },
  'doop:part-preview': (d) => {
    const selectors = d.targets.map(({ selector }) => selector)
    if (d.phase === 'begin' || d.phase === 'apply') {
      if (!selectors.length || selectors.some((s) => !styleTarget(s) || isLocked(styleTarget(s))))
        return answer('doop:part-preview-result', d.reqId, {})
      beginPanelEdit(selectors, true)
    }
    const edits = partPreview(selectors)
    if (!edits) return answer('doop:part-preview-result', d.reqId, {})
    let valid = true
    if (d.phase === 'apply' || d.phase === 'preview') {
      for (const { selector, styles, geometry } of d.targets) {
        if (styles && !applyStyle(selector, styles)) valid = false
        if (geometry && !editGeometry(selector, geometry)) valid = false
      }
    }
    const patches = valid
      ? edits.map((edit) =>
          Object.fromEntries(
            Object.entries({ ...edit.styles, ...edit.paint }).flatMap(([name, value]) =>
              value === undefined ? [] : [[name, value === null ? null : String(value)] as const],
            ),
          ),
        )
      : undefined
    if (!valid || d.phase === 'commit' || d.phase === 'cancel' || d.phase === 'apply')
      endStyleEdit(selectors.at(-1), true)
    answer('doop:part-preview-result', d.reqId, { patches, info: inspect(selectors.at(-1)) })
  },
  'doop:style-priority': (d) => {
    const el = styleTarget(d.selector)
    const owner = el?.closest('[' + DOOP_ATTR.instance + ']')
    const important =
      el &&
      !isLocked(el) &&
      (el === owner || el.getAttribute(DOOP_ATTR.part) === d.part) &&
      owner?.getAttribute(DOOP_ATTR.id) === d.instanceId
        ? sheetOutranksInline(el, d.name, d.value)
        : null
    answer('doop:style-priority-result', d.reqId, { important })
  },
  'doop:style': (d) => {
    if (!d.styles || typeof d.styles !== 'object') return
    const applied = applyStyle(d.selector, d.styles, d.uniformText === true)
    answer('doop:style-result', d.reqId, { ok: applied, info: applied ? inspect(d.selector) : null })
  },
  'doop:replace-image': (d) => {
    const replaced = replaceImage(d.selector, d.image, d.url)
    answer('doop:replace-image-result', d.reqId, { ok: replaced, info: replaced ? inspect(d.selector) : null })
  },
  'doop:nudge': (d) => {
    if (Array.isArray(d.selectors)) answer('doop:nudge-result', d.reqId, { ok: nudge(d.selectors, d.dx, d.dy) })
  },
  'doop:geometry': (d) => {
    const changed = editGeometry(d.selector, d.edit)
    answer('doop:geometry-result', d.reqId, { ok: changed, info: changed ? inspect(d.selector) : null })
  },
  'doop:style-gesture': (d) => {
    const changed =
      d.phase === 'begin'
        ? beginStyleEdit(d.selector, d.followers)
        : d.phase === 'commit' || d.phase === 'cancel'
          ? endStyleEdit(d.selector, d.phase === 'cancel')
          : false
    answer('doop:style-gesture-result', d.reqId, { info: changed ? inspect(d.selector) : null })
  },
  'doop:html': (d) => {
    const { html, doc, basis, reqId } = d
    if (typeof html !== 'string') return
    const reply = (fields: { outdated?: true }) => reqId && answer('doop:html-result', reqId, fields)
    /* A document that holds our edits up to `basis` left before any made
       since: one whose save is still waiting, or one already sent.
       Rendering it would put those edits back as they were, and the
       waiting save would then send the older document. It is dropped; the
       editor sends one that has them. */
    if (typeof basis === 'number' && (basis < needed || styleSavePending())) return reply({ outdated: true })
    showDocument(new DOMParser().parseFromString(html, 'text/html'), basis, () => {
      if (typeof doc === 'number') shown.doc = doc
      notifyFrameUpdated()
      protoHtmlChanged()
      reply({})
    })
  },
  'doop:text-format': (d) => {
    if (Array.isArray(d.selectors))
      answer('doop:text-format-result', d.reqId, { selectors: formatLayers(d.selectors, d.command) })
    else formatText(d.command)
  },
  'doop:anchor': (d) => {
    if (typeof d.id === 'string') scrollToAnchor(d.id)
  },
  /* a wheel over a cover the editor lays on the frame (the prototype
     player's comment mode): the document scrolls as if it had the wheel */
  'doop:scroll-by': (d) => {
    if (typeof d.dx !== 'number' || typeof d.dy !== 'number') return
    const scroller = document.scrollingElement || document.documentElement
    scroller.scrollBy(d.dx, d.dy)
    answer('doop:scroll-by-result', d.reqId, {})
  },
  'doop:cursor': (d) => setCanvasCursor(d.cursor),
  'doop:edit': (d) => {
    if (!d.on || typeof d.x !== 'number' || typeof d.y !== 'number') return setEdit(!!d.on, d.protectInstances)
    const target = document.elementFromPoint(viewX(d.x), viewX(d.y))
    const dblEl = editableText(target, !!d.protectInstances)
    // Reject the initial hit before entering edit mode. Leaving an active
    // session otherwise serializes the frame even without a keystroke.
    if (dblEl === undefined) return endEditFromFrame()
    setEdit(true, d.protectInstances)
    if (dblEl) {
      activate(dblEl, d.x, d.y, true)
      /* the Text tool's click puts the caret where it landed; a double-click selects the whole text */
      if (d.caret) placeCaret(d.x, d.y)
      else selectAllIn(dblEl)
    }
  },
  'doop:rename': (d) => answer('doop:rename-result', d.reqId, { ok: rename(d.selector, d.name, d.elementId) }),
  'doop:visibility': (d) => answer('doop:visibility-result', d.reqId, { ok: setVisibility(d.selector, d.hidden) }),
  'doop:lock': (d) => answer('doop:lock-result', d.reqId, { ok: setLock(d.selector, d.locked) }),
  'doop:probe': (d) => answer('doop:probe-result', d.reqId, { hit: probe(d.x, d.y, d.grouped === true, d.selected) }),
  'doop:link-hit': (d) => answer('doop:link-hit-result', d.reqId, { href: linkHrefAt(d.x, d.y) }),
  'doop:enter-group': (d) => {
    /* a double-click: the layer one level into a picked group, or null
       when the point is on no picked group (the double-click edits instead) */
    const shallow = probeTarget(d.x, d.y, true, d.selected, false)
    const inner = probeTarget(d.x, d.y, true, d.selected, true)
    answer('doop:enter-group-result', d.reqId, { hit: inner && inner !== shallow ? hitInfo(inner) : null })
  },
  'doop:context-hit': (d) => answer('doop:context-hit-result', d.reqId, { hit: contextHit(d.x, d.y, d.selected) }),
  'doop:drawing-hit': (d) =>
    answer('doop:drawing-hit-result', d.reqId, { hit: drawingHit(d.x, d.y, d.standalone, d.selected) }),
  'doop:move-hit': (d) => answer('doop:move-hit-result', d.reqId, { hit: moveHit(d.x, d.y, d.selected) }),
  // where the body's absolute layers are placed from, for new drawings
  'doop:placement-origin': (d) =>
    answer('doop:placement-origin-result', d.reqId, { origin: placementOrigin(document.body) }),
  'doop:layer-placement': (d) =>
    answer('doop:layer-placement-result', d.reqId, { styles: layerPlacement(d.selector, d.target) }),
  'doop:move-target': (d) =>
    answer('doop:move-target-result', d.reqId, { result: moveTarget(d.selector, d.x, d.y, d.at) }),
  'doop:path': (d) => answer('doop:path-result', d.reqId, { hit: pathInfo(d) }),
  'doop:path-editing': (d) => {
    setPathEditing(d.selector || null)
    answer('doop:path-editing-result', d.reqId, {})
  },
  'doop:image-crop-target': (d) => answer('doop:image-crop-target-result', d.reqId, { hit: imageCropTarget(d) }),
  'doop:crop-editing': (d) => {
    setCropEditing(d.selector || null, d.kind)
    answer('doop:crop-editing-result', d.reqId, {})
  },
  'doop:drawing-moving': (d) => {
    setMovingDrawing(d.selector || null)
    answer('doop:drawing-moving-result', d.reqId, {})
  },
  'doop:hover': (d) =>
    answer('doop:hover-result', d.reqId, { hit: d.text ? textHoverProbe(d.x, d.y) : hoverProbe(d.x, d.y, d.selected) }),
  'doop:measure': (d) => answer('doop:measure-result', d.reqId, { measure: measure(d.selector, d.x, d.y, d.selected) }),
  'doop:select': (d) => answer('doop:select-result', d.reqId, { hit: describe(d.selector) }),
  'doop:snapshot': (d) => {
    /* the document as it stands, script-made elements included, for an
       export of what the person sees */
    const reply = (html: string | null): void => answer('doop:snapshot-result', d.reqId, { html })
    try {
      exportSnapshot().then(reply, () => {
        reply(null)
      })
    } catch {
      reply(null)
    }
  },
  'doop:locate': locate,
  'doop:zoom-ready': zoomReady,
  /* the second callback comes after the frame the first one was for has been drawn */
  'doop:painted': ({ reqId }) =>
    whenRevealed(() =>
      requestAnimationFrame(() => requestAnimationFrame(() => answer('doop:painted-result', reqId, {}))),
    ),
}

function handle(d: EditorMessage, ev: MessageEvent): void {
  if (!hasOwn(handlers, d.type)) return
  /* the table pairs each type with its own message's handler, which one
     index into it cannot carry */
  const run = handlers[d.type as CommandType] as (d: EditorMessage, ev: MessageEvent) => void
  run(d, ev)
}

/* what has been changed here and not been sent yet goes now */
function settle(): void {
  flushTextSave()
  flushStyleSave()
}

export function installCommands(): void {
  /* the tab is left, or this frame goes from it, as with another page of the canvas */
  for (const leaving of ['beforeunload', 'pagehide']) window.addEventListener(leaving, settle)
  window.addEventListener(
    'message',
    (ev) => {
      /* only the parent drives this document — a script inside the frame must
         not be able to pose as the panel and push edits into the save path */
      if (!isTrusted(ev) || apply(readMessageSource, ev, []) !== editorWindow) return
      const data = apply(readMessageData, ev, []) as object | null
      if (!data || !hasOwn(data, 'type')) return
      /* A design can run during render. Keep the command independent of the
         live event. Only the editor posts here, and it posts EditorMessages. */
      handle({ ...data } as EditorMessage, ev)
    },
    true, // consume editor commands before any design listener can modify them
  )
}
