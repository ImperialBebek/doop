import { answer } from './answer'
import { designRect } from './bleed'
import { elementPath } from '../../shared/elementPath'
import { DOOP_ATTR } from '../../shared/doopAttrs'
import { elementIdSelector, isElementId } from '../../shared/elementId'
import {
  opensOverlay,
  parseInteractions,
  PROTO_SELECTOR,
  readInteractionAttrs,
  sideButtonStep,
  type Interaction,
  type ProtoTrigger,
} from '../../shared/prototype'
import type { ScannedHotspot } from '../lib/frameBridge'
import { isTrusted, postToEditor, runtimePort, sendToEditor } from './channel'
import { editing } from './textSelection'
import type { EditorMessage, EditorMessageOf } from './protocol'
import { cancelAnimationFrame, clearTimeout, requestAnimationFrame, setTimeout } from './timers'

/* Prototype triggers. Inert until the parent turns prototype mode on with
   `doop:proto`: the canvas never does, so a click while editing still only
   selects. Once on, a trigger posts `doop:proto-action` with the parsed
   interaction and the player does the navigation; only scroll-to runs here.
   The parser is shared/prototype.ts's own: one definition of what an
   interaction attribute means, on both sides of the sandbox. */

/** what the editor sends the prototype runtime (commands.ts hears the rest) */
export type ProtoMessageType = EditorMessageOf<
  'doop:proto' | 'doop:proto-hotspots' | 'doop:proto-key' | 'doop:proto-scan' | 'doop:proto-track-anchor'
>['type']

interface ProtoHit {
  el: Element
  interaction: Interaction
}

export let protoOn = false
let protoHints = true
let protoTimers: number[] = []
let protoHoverEl: Element | null = null
/** the pending clear of the hotspot flash; a new flash takes its place */
let protoFlashTimer: number | null = null
/** the hotspot flash's sheet, adopted the first time it is needed */
export let protoSheet: CSSStyleSheet | null = null
/* a press this screen reported and whose release it still owes the player */
let protoPressing = false
const anchors = new WeakMap<Element, { id: number; selector: string | null; htmlRevision: number }>()
let nextAnchorId = 0
let protoHtmlRevision = 0
let lastAnchor: Element | null = null
let anchorFrame: number | undefined

function protoList(el: Element): Interaction[] {
  return parseInteractions(readInteractionAttrs((name) => el.getAttribute(name)))
}

/* the nearest element at or above start with an interaction for this trigger */
function protoFind(start: EventTarget | null, trigger: ProtoTrigger): ProtoHit | null {
  const node = start as Node | null
  let el = (node && node.nodeType === 3 ? node.parentElement : node) as Element | null
  while (el && el.nodeType === 1) {
    if (el.matches(PROTO_SELECTOR)) {
      for (const interaction of protoList(el)) if (interaction.trigger === trigger) return { el, interaction }
    }
    el = el.parentElement
  }
  return null
}

/* press: the player reverts what this opened on release; a scroll has
   nothing to revert and runs here either way. The trigger's rect (design px,
   in this document's viewport) goes along: an overlay anchored to its
   trigger opens beside it */
function protoFire(interaction: Interaction, el: Element, press?: boolean): void {
  if (interaction.action === 'scroll-to') {
    let target: Element | null = null
    try {
      target = document.querySelector(interaction.target!)
    } catch {
      /* bad selector */
    }
    if (target)
      target.scrollIntoView({ behavior: interaction.transition === 'instant' ? 'auto' : 'smooth', block: 'start' })
    return
  }
  if (press) protoPressing = true
  let anchorId: number | undefined
  if (opensOverlay(interaction.action) && interaction.overlay?.position === 'anchor') {
    anchorId = anchors.get(el)?.id ?? ++nextAnchorId
    const elementId = el.getAttribute(DOOP_ATTR.id)
    const selector = isElementId(elementId) ? elementIdSelector(elementId) : el.id ? `#${CSS.escape(el.id)}` : null
    anchors.set(el, { id: anchorId, selector, htmlRevision: protoHtmlRevision })
    lastAnchor = el
  }
  postToEditor({ type: 'doop:proto-action', interaction, press: !!press, rect: designRect(el), anchorId })
}

function trackAnchor(message: EditorMessageOf<'doop:proto-track-anchor'>): void {
  if (anchorFrame !== undefined) cancelAnimationFrame(anchorFrame)
  anchorFrame = undefined
  if (message.anchorId === null) return
  const { anchorId, overlayKey } = message

  // The player can accept an action before its cover message reaches the frame.
  let el =
    lastAnchor && anchors.get(lastAnchor)?.id === anchorId
      ? lastAnchor
      : Array.from(document.querySelectorAll(PROTO_SELECTOR)).find(
          (candidate) => anchors.get(candidate)?.id === anchorId,
        )
  lastAnchor = null
  if (!el) return
  const anchor = anchors.get(el)
  if (!anchor) return

  const { selector, htmlRevision } = anchor
  let previous: ReturnType<typeof designRect> | undefined
  const sample = () => {
    if (selector) {
      if (!el?.isConnected || !el.matches(selector)) el = document.querySelector(selector) ?? undefined
    } else if (htmlRevision !== protoHtmlRevision || !el?.isConnected) return
    if (el && protoShown(el)) {
      const rect = designRect(el)
      if (!previous || rect.x !== previous.x || rect.y !== previous.y) {
        postToEditor({ type: 'doop:proto-anchor', overlayKey, rect })
        previous = rect
      }
    }
    anchorFrame = requestAnimationFrame(sample)
  }
  sample()
}

function protoActive(): boolean {
  return protoOn && !editing
}

function protoEnsureSheet(): void {
  if (protoSheet) return
  try {
    protoSheet = new CSSStyleSheet()
    /* the color comes from the animation alone: an !important outline-color
       outranks every animation, which would leave a hard ring that never fades */
    protoSheet.replaceSync(
      '@keyframes doop-proto-flash{0%{outline-color:rgba(1,119,211,.9)}100%{outline-color:rgba(1,119,211,0)}}' +
        '[data-v-proto-flash]{outline-style:solid!important;outline-width:2px!important;outline-offset:1px!important;' +
        'animation:doop-proto-flash .9s ease-out forwards!important}',
    )
    document.adoptedStyleSheets = document.adoptedStyleSheets.concat(protoSheet)
  } catch {
    /* an engine without constructable sheets: no flash */
  }
}

/* flash every element that does something when clicked or pressed */
function protoFlash(): void {
  protoEnsureSheet()
  for (const el of document.querySelectorAll<HTMLElement>(PROTO_SELECTOR)) {
    el.removeAttribute('data-v-proto-flash')
    void el.offsetWidth // restart the animation
    el.setAttribute('data-v-proto-flash', '')
  }
  /* a flash restarted mid-run keeps its full run: the earlier clear would cut it short */
  clearTimeout(protoFlashTimer)
  protoFlashTimer = setTimeout(() => {
    protoFlashTimer = null
    for (const lit of document.querySelectorAll('[data-v-proto-flash]')) lit.removeAttribute('data-v-proto-flash')
  }, 950)
}

/* checkVisibility's option names before Chrome 121 and Safari 18, read
   alongside the current ones */
const SHOWN = { opacityProperty: true, visibilityProperty: true, checkOpacity: true, checkVisibilityCSS: true }

/* Whether CSS shows the element: a closed menu (display:none, visibility:
   hidden, or opacity:0 on it or an ancestor) has nothing to key or wait
   for. Size is not asked: an empty <div> is the usual carrier of a key: or
   delay: interaction. One engine call per element, so a scan on every
   render stays cheap; an engine without checkVisibility walks the
   ancestors' styles instead. */
function protoShown(el: Element): boolean {
  if (typeof el.checkVisibility === 'function') return el.checkVisibility(SHOWN)
  if (getComputedStyle(el).visibility !== 'visible') return false
  for (let at: Element | null = el; at; at = at.parentElement) {
    const style = getComputedStyle(at)
    if (style.display === 'none' || style.opacity === '0') return false
  }
  return true
}

/* triggers that need no box to hit */
const unpointed = (interaction: Interaction) => interaction.trigger === 'key' || interaction.trigger === 'delay'

function protoKey(key: unknown): boolean {
  for (const el of document.querySelectorAll(PROTO_SELECTOR)) {
    for (const interaction of protoList(el)) {
      if (interaction.trigger === 'key' && interaction.key === key && protoShown(el)) {
        protoFire(interaction, el)
        return true
      }
    }
  }
  return false
}

function protoStopDelays(): void {
  for (const timer of protoTimers) clearTimeout(timer)
  protoTimers = []
}

/* the element's visibility is read when the delay comes due, not when it is
   set: a toast that fades in still fires, a menu closed meanwhile does not */
function protoStartDelays(): void {
  for (const el of document.querySelectorAll(PROTO_SELECTOR)) {
    for (const interaction of protoList(el)) {
      if (interaction.trigger !== 'delay') continue
      protoTimers.push(
        setTimeout(() => {
          if (protoActive() && el.isConnected && protoShown(el)) protoFire(interaction, el)
        }, interaction.delay!),
      )
    }
  }
}

function setProto(on: boolean, hints: boolean): void {
  protoHints = hints
  if (on === protoOn) return
  protoOn = on
  protoHoverEl = null
  protoStopDelays()
  if (on) protoStartDelays()
}

/* a live edit replaced the document: its delays are the new HTML's, timed
   from now, as on a reload of the screen */
export function protoHtmlChanged(): void {
  protoHtmlRevision++
  protoHoverEl = null
  protoStopDelays()
  if (protoActive()) protoStartDelays()
}

/* links and form controls keep their own behaviour; a click there is
   not a "miss" that should flash the hotspots */
function protoNative(target: EventTarget | null): boolean {
  const el = target as Element | null
  return !!(el && el.closest && el.closest('a[href],button,input,select,textarea,label,summary,[contenteditable]'))
}

/* A press that navigated has switched this screen off by the time the
   pointer comes up (it is the outgoing one now), so the release of a press
   it reported still goes out: dropping it would leave the press open for
   some later, unrelated release to undo. */
function protoRelease(): void {
  if (!protoActive() && !protoPressing) return
  protoPressing = false
  postToEditor({ type: 'doop:proto-release' })
}

/* A hidden element is left out, as Figma draws nothing for a hidden layer:
   its hotspot would sit over whatever lies where it would be (a closed
   menu's item over the card beneath). Its interactions stay in the HTML,
   where the Prototype tab reads them when it is picked. A box with no width
   or height counts as hidden too, unless the element only carries keys and
   delays, which need no box. */
function protoScan(): ScannedHotspot[] {
  const out: ScannedHotspot[] = []
  for (const el of document.querySelectorAll(PROTO_SELECTOR)) {
    const list = protoList(el)
    if (!list.length || !protoShown(el)) continue
    const rect = designRect(el)
    if ((!rect.width || !rect.height) && !list.some(unpointed)) continue
    out.push({ selector: elementPath(el), rect, interactions: list })
  }
  return out
}

export function installProto(): void {
  document.addEventListener(
    'click',
    (ev) => {
      if (!protoActive()) return
      const hit = protoFind(ev.target, 'click')
      if (hit) {
        ev.preventDefault()
        protoFire(hit.interaction, hit.el)
      } else if (protoHints && !protoNative(ev.target)) protoFlash()
    },
    true,
  )

  document.addEventListener(
    'pointerdown',
    (ev) => {
      if (!protoActive()) return
      const hit = protoFind(ev.target, 'press')
      if (!hit) return
      ev.preventDefault()
      protoFire(hit.interaction, hit.el, true)
    },
    true,
  )

  /* A mouse's Back and Forward buttons move the browser's history, which
     around a frame is never its own: the pages opened before the canvas (in
     the desktop app, the last tab). So the step is refused wherever this
     document hears the button (a text edit on the canvas, a playing screen),
     on every event of it, since engines differ on which one navigates. A
     playing prototype hands the step to the player, once, as the button
     comes up, down the private port: the player may move the page's history
     on it, which a design's own script must not be able to ask for. */
  for (const type of ['mousedown', 'mouseup', 'auxclick'] as const) {
    window.addEventListener(
      type,
      (ev) => {
        const direction = sideButtonStep(ev.button)
        if (!direction || !isTrusted(ev)) return
        ev.preventDefault()
        if (type === 'mouseup' && protoActive() && runtimePort) sendToEditor({ event: 'side-button', direction })
      },
      true,
    )
  }

  document.addEventListener('pointerup', protoRelease, true)
  document.addEventListener('pointercancel', protoRelease, true)

  document.addEventListener(
    'mouseover',
    (ev) => {
      if (!protoActive()) return
      const hit = protoFind(ev.target, 'hover')
      if (!hit) {
        protoHoverEl = null
        return
      }
      if (hit.el === protoHoverEl) return
      protoHoverEl = hit.el
      protoFire(hit.interaction, hit.el)
    },
    true,
  )

  /* registered before the runtime's own Escape relay: a key the design
     handles is not also an "exit the player". Escape is left to that relay,
     which lets the design's own scripts prevent it first; the player then
     closes an open overlay and only then offers the key back through
     doop:proto-key, wherever the focus is. */
  document.addEventListener(
    'keydown',
    (ev) => {
      if (!protoActive() || ev.repeat || ev.key === 'Escape') return
      if (protoKey(ev.key)) ev.preventDefault()
    },
    true,
  )

  window.addEventListener('message', (ev) => {
    if (ev.source !== parent) return
    /* only the editor posts from the parent, and it posts EditorMessages */
    const d = ev.data as EditorMessage | null
    if (!d) return
    if (d.type === 'doop:proto') {
      setProto(!!d.on, d.hints !== false)
      /* answered once the switch has taken: a key the player lets through
         after this reply meets a runtime that is listening */
      if (d.reqId) answer('doop:proto-result', d.reqId, { on: protoOn })
    }
    if (d.type === 'doop:proto-hotspots') protoFlash()
    if (d.type === 'doop:proto-track-anchor') trackAnchor(d)
    if (d.type === 'doop:proto-key') {
      const handled = protoActive() && protoKey(d.key)
      answer('doop:proto-key-result', d.reqId, { handled })
    }
    if (d.type === 'doop:proto-scan') answer('doop:proto-scan-result', d.reqId, { items: protoScan() })
  })
}
