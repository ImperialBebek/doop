import { shown } from './answer'
import { postToEditor, runtimePort, sendToEditor } from './channel'
import { hitInfo } from './hit'
import type { TextMarkup } from './protocol'
import { savedDocument } from './serialize'
import { activeEl, editing, postTextState } from './textSelection'
import { clearTimeout, setTimeout } from './timers'
import { markupOf } from '../lib/markup'
import { elementIdSelector } from '../../shared/elementId'
import { pathFromBody } from '../../shared/elementPath'

/* What is changed in here goes to the editor, which saves it: the whole document, along with the open text by itself, by
   its id, where nothing else has changed. Each edit is counted in the stamp it carries (`shown`), and the editor names
   the last one that a document it sends holds. */

/** The last edit a document has to hold to be shown here (doop:html in commands.ts): one without it would take that edit
 *  back. What is typed in the open text is not among them, since that text stays as it is here. */
export let needed = 0

/** The open text's `data-doop-id`, and what it says as far as the editor knows. Null when it cannot be saved by itself:
 *  its changes then go with the document. */
export let savedText: { id: string; said: Element } | null = null

/* the open text's save, waiting for the typing to pause */
let textTimer: number | null = null

/** The open text is saved under this id from now on, and has said this so far. */
export function saveTextAs(id: string, text: Element): void {
  savedText = { id, said: normalized(text) }
}

/** The text is closed: what is typed goes now, and from here on the text is as the document has it. */
export function endTextSaves(): void {
  flushTextSave()
  needed = shown.edits
  savedText = null
}

/** Whether a document with the edits up to `edit` holds everything changed here. */
export function holdsAllEdits(edit: number | undefined): boolean {
  return edit === shown.edits && !textTimer
}

/** Whether `el` is the open text or inside it, so that its changes are saved with that text. */
export function inOpenText(el: Element): boolean {
  return !!activeEl && activeEl.contains(el)
}

/** Save the open text once nothing more has changed in it for `ms`. */
export function saveTextSoon(ms: number): void {
  if (textTimer) clearTimeout(textTimer)
  textTimer = setTimeout(flushTextSave, ms)
}

/** the open text's save still waiting: dropped, for a save that covers it */
export function dropPendingTextSave(): boolean {
  if (!textTimer) return false
  clearTimeout(textTimer)
  textTimer = null
  return true
}

/** the open text's save still waiting goes now */
export function flushTextSave(): void {
  if (dropPendingTextSave()) postEdited(false, true)
}

/** the document goes to the editor's save path; discrete marks one undo step, `inText` that nothing changed outside
 *  the open text */
export function postEdited(discrete = false, inText = false): void {
  if (runtimePort) {
    /* the editor can refuse a whole document, and what was typed must not go with it */
    if (savedText && !inText) flushTextSave()
    shown.edits++
    const root = savedDocument()
    const text = inText && savedText && root.querySelector(elementIdSelector(savedText.id))
    if (!text) needed = shown.edits
    const html = written(root)
    sendToEditor({ event: 'edited', html, discrete, about: { ...shown }, ...(text ? { text: say(text) } : {}) })
  }
  /* typing can move/grow the element — keep the parent's toolbar anchored */
  if (editing && activeEl) postActive()
}

function say(text: Element): TextMarkup {
  const { id, said } = savedText!
  saveTextAs(id, text)
  return { id, html: markupOf(savedText!.said), was: markupOf(said) }
}

/** The editor hears of the id a text was just given, and where that text stands, to give it the same one in the frame. */
export function postNamed(id: string): void {
  /* a document made before has the text without it */
  needed = ++shown.edits
  const selector = pathFromBody(asRead(savedDocument()).querySelector(elementIdSelector(id)))
  sendToEditor({ event: 'text-named', id, selector, about: { ...shown } })
}

/** Tell the editor which element is open for typing, so it can anchor the text formatting bar to it. */
export function postActive(same?: true): void {
  postToEditor({ type: 'doop:active', hit: activeEl ? hitInfo(activeEl) : null, same })
  postTextState()
}

/** A copy with its characters in one node, as they are in a document, however they were typed. */
export function normalized(el: Element): Element {
  const copy = el.cloneNode(true) as Element
  copy.normalize()
  return copy
}

const written = (root: Element) => '<!doctype html>\n' + markupOf(root)

/** What the editor and the server read in what is written, which can be another tree than the one here: a list ends the
 *  <p> it was made in. */
export const asRead = (root: Element) => new DOMParser().parseFromString(written(root), 'text/html')
