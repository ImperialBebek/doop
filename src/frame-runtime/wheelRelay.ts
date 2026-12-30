import { bleed } from './bleed'
import { apply, getter, isTrusted, postToEditor, readNodeType, runtimePort, sendToEditor } from './channel'
import { editing } from './textSelection'
import { protoOn } from './proto'

/*
 * Capture modified wheel events before design scripts so editor zoom stays on the canvas. For plain scrolling
 * let the design consume the gesture first. Use the private port for editor input and captured getters for
 * fields a script could shadow.
 */

const readDeltaX = getter(WheelEvent.prototype, 'deltaX')!
const readDeltaY = getter(WheelEvent.prototype, 'deltaY')!
const readDeltaMode = getter(WheelEvent.prototype, 'deltaMode')!
const readClientX = getter(MouseEvent.prototype, 'clientX')!
const readClientY = getter(MouseEvent.prototype, 'clientY')!
const readCtrlKey = getter(MouseEvent.prototype, 'ctrlKey')!
const readMetaKey = getter(MouseEvent.prototype, 'metaKey')!
const readShiftKey = getter(MouseEvent.prototype, 'shiftKey')!
const readDefaultPrevented = getter(Event.prototype, 'defaultPrevented')!
const composedPath = Event.prototype.composedPath
const preventDefault = Event.prototype.preventDefault
const readComputedStyle = window.getComputedStyle

function wheelListening(ev: WheelEvent): boolean {
  return !!runtimePort && editing && !protoOn && isTrusted(ev)
}

/* the canvas counts in px; a line or page wheel (Firefox's mouse) does not */
function wheelPx(delta: number, mode: number, page: number): number {
  return mode === 1 ? delta * 16 : mode === 2 ? delta * page : delta
}

function sendWheel(ev: WheelEvent, ctrlKey: boolean, metaKey: boolean): void {
  apply(preventDefault, ev, [])
  const mode = apply(readDeltaMode, ev, []) as number
  sendToEditor({
    event: 'wheel',
    x: (apply(readClientX, ev, []) as number) - bleed,
    y: (apply(readClientY, ev, []) as number) - bleed,
    deltaX: wheelPx(apply(readDeltaX, ev, []) as number, mode, innerWidth),
    deltaY: wheelPx(apply(readDeltaY, ev, []) as number, mode, innerHeight),
    ctrlKey,
    metaKey,
    shiftKey: apply(readShiftKey, ev, []) as boolean,
  })
}

/* how far a box can still scroll one way, in px. A box whose content
   starts at its far end (right-to-left, or a reversed flex box such as a
   chat log) counts its scroll offset from 0 there down to minus its range */
function scrollRoom(el: Element, cs: CSSStyleDeclaration, dx: number, dy: number): number {
  const flex = cs.display === 'flex' || cs.display === 'inline-flex'
  const vertical = !!dy
  const range = vertical ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth
  const reversed = vertical
    ? flex && cs.flexDirection === 'column-reverse'
    : (cs.direction === 'rtl') !== (flex && cs.flexDirection === 'row-reverse')
  const offset = vertical ? el.scrollTop : el.scrollLeft
  const before = reversed ? range + offset : offset
  return (vertical ? dy : dx) < 0 ? before : range - before
}

/* Include scrollable ancestors inside shadow roots when deciding who consumes the wheel. */
function wheelScrolls(ev: WheelEvent, dx: number, dy: number, bounded: boolean): boolean {
  const root = document.scrollingElement || document.documentElement
  const body = document.body
  const rootStyle = apply(readComputedStyle, window, [document.documentElement]) as CSSStyleDeclaration
  const bodyRules = rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible' && body
  const path = apply(composedPath, ev, []) as EventTarget[]
  /* indexed, not for…of: the array iterator is the design's to patch */
  for (let i = 0; i < path.length; i++) {
    const el = path[i]
    if (!el || el === window || apply(readNodeType, el, []) !== 1) continue
    if (bodyRules && el === body && el !== root) continue
    const box = el as Element
    const cs = apply(readComputedStyle, window, [box]) as CSSStyleDeclaration
    const isRoot = box === root
    const rules = isRoot && bodyRules ? (apply(readComputedStyle, window, [body]) as CSSStyleDeclaration) : cs
    const overflow = dy ? rules.overflowY : rules.overflowX
    if (isRoot ? overflow === 'hidden' || overflow === 'clip' : !/^(auto|scroll|overlay)$/.test(overflow)) continue
    if (scrollRoom(box, cs, dx, dy) >= 1) return true
    /* the page's own boundary is the html element's, whoever gave it its overflow */
    const boundary = dy ? cs.overscrollBehaviorY : cs.overscrollBehaviorX
    if (bounded && (boundary === 'contain' || boundary === 'none')) return true
  }
  return false
}

/* a playing prototype, not while its text is edited */
function playing(ev: WheelEvent): boolean {
  return protoOn && !editing && isTrusted(ev)
}

export function installWheelRelay(): void {
  window.addEventListener(
    'wheel',
    (ev) => {
      if (!wheelListening(ev)) return
      const ctrlKey = apply(readCtrlKey, ev, []) as boolean
      const metaKey = apply(readMetaKey, ev, []) as boolean
      if (ctrlKey || metaKey) sendWheel(ev, ctrlKey, metaKey)
    },
    { capture: true, passive: false },
  )
  window.addEventListener(
    'wheel',
    (ev) => {
      const played = playing(ev)
      if ((!played && !wheelListening(ev)) || apply(readDefaultPrevented, ev, [])) return
      if (apply(readCtrlKey, ev, []) || apply(readMetaKey, ev, [])) return
      let dx = apply(readDeltaX, ev, []) as number
      let dy = apply(readDeltaY, ev, []) as number
      /* Shift turns a vertical wheel sideways */
      if (apply(readShiftKey, ev, []) && !dx) {
        dx = dy
        dy = 0
      }
      if ((dy && wheelScrolls(ev, 0, dy, played)) || (dx && wheelScrolls(ev, dx, 0, played))) return
      if (!played) return sendWheel(ev, false, false)
      apply(preventDefault, ev, [])
      const mode = apply(readDeltaMode, ev, []) as number
      postToEditor({
        type: 'doop:proto-wheel',
        deltaX: wheelPx(dx, mode, innerWidth),
        deltaY: wheelPx(dy, mode, innerHeight),
      })
    },
    { passive: false },
  )
}
