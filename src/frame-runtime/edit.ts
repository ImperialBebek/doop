import { shown } from './answer'
import { bleed, viewX } from './bleed'
import { selectedIn } from './caret'
import { isTrusted, postToEditor, sendToEditor, runtimePort } from './channel'
import { isLocked } from './dom'
import { candidate } from './textCandidate'
import { render } from './morph'
import { savedDocument } from './serialize'
import {
  asRead,
  endTextSaves,
  holdsAllEdits,
  normalized,
  postActive,
  postNamed,
  savedText,
  saveTextAs,
  saveTextSoon,
} from './save'
import { applyCursor } from './sheets'
import { normalizeTextParagraph, paragraphStyleDiff, prepareText } from './paragraphs'
import {
  activeEl,
  composing,
  editing,
  forgetTextRange,
  postTextState,
  setActiveElement,
  setComposing,
  setEditing,
} from './textSelection'
import { takeMarks } from '../lib/markup'
import { DOOP_ATTR } from '../../shared/doopAttrs'
import { elementIdSelector, isElementId, newElementId } from '../../shared/elementId'

/* Inline text editing. The parent flips edit mode on. Instead of designMode
   (which makes the whole document a caret trap), we hit-test: hovering a
   text-bearing element outlines it, clicking makes JUST that element
   editable with the caret placed at the click point. Edits go back to the
   parent once the typing pauses (save.ts). Meanwhile the document goes on
   taking what others change in it: only the open text is held (showDocument). */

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
  const retagged = normalizeTextParagraph(activeEl, paragraphStyleDiff(activeEl))
  if (retagged !== activeEl) {
    setActiveElement(retagged)
    postActive() // keep the selected layer's selector in sync with its new tag
  }
  endTextSaves()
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

/* The id the open text is saved by, given to it here if it has none; the editor hears where that was, to give it the same
   one in the frame. Text in a component's instance is that component's, and an id two elements share names neither. */
function identify(el: HTMLElement): void {
  if (!runtimePort || el.closest(instance) || el.querySelector(instance)) return
  const holding = (id: string) => document.querySelectorAll(elementIdSelector(id)).length
  let id = el.getAttribute(DOOP_ATTR.id)
  if (id === null) {
    do id = newElementId()
    while (holding(id))
    el.setAttribute(DOOP_ATTR.id, id)
    postNamed(id)
  } else if (!isElementId(id) || holding(id) > 1) return
  saveTextAs(id, el)
}

/* The click that opened the text: where, the text as it was then, and how many edits had been sent. */
interface OpeningClick {
  x: number
  y: number
  markup: string
  box: DOMRect
  edits: number
}
let opening: OpeningClick | null = null

/* The text that is where `click` was, while it looks as the one clicked did. */
function clickedAgain({ x, y, markup, box }: OpeningClick): HTMLElement | null {
  const el = editableText(document.elementFromPoint(viewX(x), viewX(y)))
  if (!el || el.outerHTML !== markup) return null
  const now = el.getBoundingClientRect()
  return now.x === box.x && now.y === box.y && now.width === box.width && now.height === box.height ? el : null
}

/** Show a newer document, which holds this runtime's edits up to `edit`; `told` hears once it shows. The open text stays
 *  as it is here, typing and caret included, unless all of it was saved and somebody else has changed it since, and no
 *  word is being put together in it. The marks of its layer are always those of the newer document: it is closed once
 *  that has it locked or hidden. */
export function showDocument(doc: Document, edit: number | undefined, told: () => void): void {
  const text = activeEl
  if (!text) {
    render(doc)
    if (editing) wearEditStyle()
    return told()
  }
  let there = openTextIn(doc)
  if (!there) return showWithoutText(text, doc, told)
  const { id, said } = savedText!
  for (const here of [text, said]) takeMarks(here, there)
  const changed = holdsAllEdits(edit) && !composing && !there.isEqualNode(said)
  if (changed) {
    saveTextAs(id, there)
    mark(there)
  } else {
    const kept = text.cloneNode(true) as HTMLElement
    there.replaceWith(kept)
    there = kept
  }
  const select = selectedIn(text)
  /* the keyboard can be in the editor's panels */
  const focused = document.hasFocus() && document.activeElement === text
  render(doc, { here: text, there })
  wearEditStyle()
  told()
  /* the same element, unless what it stands in has become another */
  const now = document.querySelector<HTMLElement>(elementIdSelector(id))!
  if (now !== text || changed) {
    setActiveElement(now)
    prepareText(now)
    if (focused) now.focus({ preventScroll: true })
    select(now)
  }
  if (isLocked(now) || now.closest(`[${DOOP_ATTR.hidden}],${instance}`)) closeForGood()
  else postActive(true)
}

/* The open text in a newer document. Null when it is not there, when nobody can say which it is, and when it would not
   read as the one element it is here, since the document has its parts then. */
function openTextIn(doc: Document): HTMLElement | null {
  if (!savedText) return null
  const selector = elementIdSelector(savedText.id)
  const [found, another] = doc.querySelectorAll<HTMLElement>(selector)
  if (!found || another) return null
  const root = savedDocument()
  const text = normalized(root.querySelector(selector)!)
  return asRead(root).querySelector(selector)?.isEqualNode(text) ? found : null
}

/* If nothing was typed, the click that opened the text counts for what is there now, but only once: a document may be
   behind time and again. */
function showWithoutText(text: HTMLElement, doc: Document, told: () => void): void {
  const click = opening && holdsAllEdits(opening.edits) ? opening : null
  const select = selectedIn(text)
  deactivate()
  render(doc)
  wearEditStyle()
  told()
  const again = click && clickedAgain(click)
  if (!again) return closeForGood()
  activate(again, click.x, click.y, true)
  select(again)
  opening = null
}

/* Not closed by the person, who never picked what stands there now. */
function closeForGood(): void {
  deactivate()
  postToEditor({ type: 'doop:active', hit: null, gone: true })
}

export function activate(el: HTMLElement, x: number, y: number, keepSelection: boolean): void {
  if (activeEl !== el) {
    deactivate()
    setActiveElement(el)
    el.removeAttribute('data-v-hover')
    const [markup, box] = [el.outerHTML, el.getBoundingClientRect()]
    identify(el)
    opening = { x, y, markup, box, edits: shown.edits }
    mark(el)
    prepareText(el)
    el.focus({ preventScroll: true })
    postActive()
  }
  /* double/triple clicks carry a native word/paragraph selection, and a
     drag ends in a click carrying the range it swept — placing a caret
     here would collapse either the instant it appears */
  if (!keepSelection && !hasRangeIn(el)) placeCaret(x, y)
}

function mark(text: HTMLElement): void {
  text.setAttribute('data-v-active', '1')
  text.contentEditable = 'true'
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
  if (on) wearEditStyle()
  else {
    deactivate()
    clearHover()
    const st2 = document.querySelector('style[data-v-edit]')
    if (st2 && st2.parentNode) st2.parentNode.removeChild(st2)
  }
}

/* a new document comes without it */
function wearEditStyle(): void {
  if (document.querySelector('style[data-v-edit]')) return
  const st = document.createElement('style')
  st.setAttribute('data-v-edit', '')
  st.textContent = EDIT_CSS
  document.head.appendChild(st)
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

  /* The browser's undo goes on to the text that was open before, where it changes nothing any more but takes the caret:
     what is typed next would be lost. */
  document.addEventListener('beforeinput', (ev) => {
    const isUndo = ev.inputType === 'historyUndo' || ev.inputType === 'historyRedo'
    if (isUndo && activeEl && !activeEl.contains(ev.target as Node)) ev.preventDefault()
  })

  const noteTyping = () => {
    if (!editing || !activeEl) return
    activeEl.setAttribute(DOOP_ATTR.text, '')
    postTextState()
    saveTextSoon(400)
  }
  document.addEventListener('input', noteTyping)
  document.addEventListener('compositionstart', () => setComposing(true))
  document.addEventListener('compositionend', () => {
    setComposing(false)
    noteTyping()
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
