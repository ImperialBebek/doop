import { shown } from './answer'
import { bleed, viewX } from './bleed'
import { isTrusted, postToEditor, sendToEditor, runtimePort } from './channel'
import { candidate } from './textCandidate'
import { hitInfo, type HitInfo } from './hit'
import { serialize } from './serialize'
import { applyCursor } from './sheets'
import { normalizeTextParagraph, paragraphStyleDiff, prepareText } from './paragraphs'
import { activeEl, editing, forgetTextRange, postTextState, setActiveElement, setEditing } from './textSelection'
import { clearTimeout, setTimeout } from './timers'
import { DOOP_ATTR } from '../../shared/doopAttrs'

/* Inline text editing. The parent flips edit mode on. Instead of designMode
   (which makes the whole document a caret trap), we hit-test: hovering a
   text-bearing element outlines it, clicking makes JUST that element
   editable with the caret placed at the click point. Edits
   debounce-serialize back to the parent, which saves them through the
   normal frame-update path. */

/** a typed edit's save, waiting for the typing to pause */
let editTimer: number | null = null

/* The displayed document can fall behind the canvas during a text edit.
   Only flush it on exit if this session actually changed something. */
let editedInSession = false

/* a typed edit's save still waiting: dropped, for a save that covers it */
export function dropPendingTextSave(): boolean {
  if (!editTimer) return false
  clearTimeout(editTimer)
  editTimer = null
  return true
}

/* the edited element's outline is the parent's (its selection hairline,
   drawn over the frame from the hit rect): in here only the caret cursor,
   and no focus ring of the browser's own */
/* a link inside the text being edited takes the text cursor too: a click
   there places the caret, it never follows the link */
const EDIT_CSS =
  '[data-v-hover]{cursor:text}' +
  '[data-v-active]{cursor:text}' +
  '[data-v-hover] a[href],[data-v-hover] a[href] *,[data-v-active] a[href],[data-v-active] a[href] *{cursor:text}' +
  '[data-v-active]:focus{outline:none!important}'

function clearHover(): void {
  const h = document.querySelector('[data-v-hover]')
  if (h) h.removeAttribute('data-v-hover')
}

export function deactivate(): void {
  if (!activeEl) return
  const normalized = normalizeTextParagraph(activeEl, paragraphStyleDiff(activeEl))
  if (normalized !== activeEl) {
    setActiveElement(normalized)
    postActive() // keep the selected layer's selector in sync with its new tag
  }
  activeEl.removeAttribute('contenteditable')
  activeEl.removeAttribute('data-v-active')
  setActiveElement(null)
  forgetTextRange()
  /* the edit's highlight goes with it: a click outside the frame (or
     Escape) ends the edit, and the text must not stay selected */
  const sel = getSelection()
  if (sel) sel.removeAllRanges()
  postActive()
}

/* tell the parent which element is selected for editing, so it can anchor
   the text formatting bar to it */
function activeInfo(): HitInfo | null {
  return activeEl ? hitInfo(activeEl) : null
}

function postActive(): void {
  postToEditor({ type: 'doop:active', hit: activeInfo() })
  postTextState()
}

export function placeCaret(x: number, y: number): void {
  let r: Range | null = null
  if (document.caretRangeFromPoint) {
    r = document.caretRangeFromPoint(viewX(x), viewX(y))
  } else if (document.caretPositionFromPoint) {
    const p = document.caretPositionFromPoint(viewX(x), viewX(y))
    if (p) {
      r = document.createRange()
      r.setStart(p.offsetNode, p.offset)
      r.collapse(true)
    }
  }
  if (r) {
    const s = getSelection()!
    s.removeAllRanges()
    s.addRange(r)
  }
}

export function activate(el: HTMLElement, x: number, y: number, keepSelection: boolean): void {
  if (activeEl !== el) {
    deactivate()
    setActiveElement(el)
    el.removeAttribute('data-v-hover')
    el.setAttribute('data-v-active', '1')
    prepareText(el)
    el.contentEditable = 'true'
    el.focus({ preventScroll: true })
    postActive()
  }
  /* double/triple clicks carry a native word/paragraph selection, and a
     drag ends in a click carrying the range it swept — placing a caret
     here would collapse either the instant it appears */
  if (!keepSelection && !hasRangeIn(el)) placeCaret(x, y)
}

/* a double-click edits the whole text at once: every character selected,
   the way Figma opens a text layer */
export function selectAllIn(el: Element): void {
  const r = document.createRange()
  r.selectNodeContents(el)
  const s = getSelection()!
  s.removeAllRanges()
  s.addRange(r)
}

function hasRangeIn(el: Element): boolean {
  const s = getSelection()
  return !!s && !s.isCollapsed && el.contains(s.anchorNode) && el.contains(s.focusNode)
}

/** the document goes to the editor's save path; discrete marks one undo step */
export function postEdited(discrete?: boolean): void {
  if (editing) editedInSession = true
  if (runtimePort) {
    shown.edits++
    sendToEditor({ event: 'edited', html: serialize(), discrete: discrete === true, about: { ...shown } })
  }
  /* typing can move/grow the element — keep the parent's toolbar anchored */
  if (editing && activeEl) postActive()
}

let protectInstances = false
const instance = '[' + DOOP_ATTR.instance + ']'

// Text editing can move to another block without leaving the iframe.
// A blocked target (undefined) must refuse entry, even when its own
// text is outside the linked child. Empty space (null) can still start
// a session in which the next click chooses an ordinary block.
export function editableText(target: EventTarget | null, protect = protectInstances) {
  const block = candidate(target)
  if (
    protect &&
    ((target instanceof Element && target.closest(instance)) ||
      block?.closest(instance) ||
      block?.querySelector(instance))
  )
    return undefined
  return block
}

export function setEdit(on: boolean, protect = false): void {
  protectInstances = on && protect
  if (on === editing) return
  setEditing(on)
  applyCursor()
  if (on) {
    editedInSession = false
    const st = document.createElement('style')
    st.setAttribute('data-v-edit', '')
    st.textContent = EDIT_CSS
    document.head.appendChild(st)
  } else {
    dropPendingTextSave()
    deactivate()
    clearHover()
    const st2 = document.querySelector('style[data-v-edit]')
    if (st2 && st2.parentNode) st2.parentNode.removeChild(st2)
    if (editedInSession) postEdited()
  }
}

/** edit mode ended from inside the frame: the editor hears it as Escape */
export function endEditFromFrame(): void {
  setEdit(false)
  postToEditor({ type: 'doop:edit-esc' })
}

export function installEdit(): void {
  /* A selection can finish outside the text box or back where it started.
     Remember both the starting target and whether the mouse ever left click range. */
  let press: { x: number; y: number; editable: boolean; dragged: boolean } | undefined
  function trackDrag(ev: MouseEvent) {
    if (press && Math.abs(ev.clientX - press.x) + Math.abs(ev.clientY - press.y) > 3) press.dragged = true
  }

  document.addEventListener(
    'mousedown',
    (ev) => {
      if (editing) press = { x: ev.clientX, y: ev.clientY, editable: !!editableText(ev.target), dragged: false }
    },
    true,
  )

  /* capture-phase: no link navigation or button handlers while editing */
  document.addEventListener(
    'click',
    (ev) => {
      if (!editing) return
      trackDrag(ev)
      const start = press
      press = undefined
      if ((ev.detail === 0 || !start?.dragged) && runtimePort && isTrusted(ev)) sendToEditor({ event: 'edit-click' })
      ev.preventDefault()
      ev.stopPropagation()
      const el = editableText(ev.target)
      if (el) activate(el, ev.clientX - bleed, ev.clientY - bleed, ev.detail > 1)
      else if (start?.editable) return // the end of a text drag: keep the selection
      else {
        /* a click on nothing editable ends the edit, as a click outside a text
           box does in Figma. Only deactivating looked the same (no caret, no
           toolbar) but left the frame taking the pointer and the keyboard, so
           the canvas's keys, hover and cursors stayed off until Escape */
        endEditFromFrame()
      }
    },
    true,
  )

  document.addEventListener(
    'mousemove',
    (ev) => {
      if (!editing) return
      trackDrag(ev)
      const el = editableText(ev.target)
      const prev = document.querySelector('[data-v-hover]')
      if (prev && prev !== el) prev.removeAttribute('data-v-hover')
      if (el && el !== activeEl) el.setAttribute('data-v-hover', '1')
    },
    true,
  )

  document.addEventListener('input', () => {
    if (!editing || !activeEl) return
    editedInSession = true
    activeEl.setAttribute(DOOP_ATTR.text, '')
    postTextState()
    if (editTimer) clearTimeout(editTimer)
    editTimer = setTimeout(postEdited, 400)
  })

  document.addEventListener(
    'contextmenu',
    (ev) => {
      if (!editing) return
      ev.preventDefault()
      ev.stopPropagation()
      endEditFromFrame()
      postToEditor({ type: 'doop:context-menu', x: ev.clientX - bleed, y: ev.clientY - bleed })
    },
    true,
  )
}
