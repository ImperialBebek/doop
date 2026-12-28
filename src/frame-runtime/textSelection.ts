import { TEXT_FORMAT_COMMANDS, type TextFormatCommand } from '../lib/richText'
import { postToEditor } from './channel'
import { isLocked, LOCKED } from './dom'
import { elementPath } from '../../shared/elementPath'

/* The edit session owns the active element and the selection the toolbar
   must remember while it has focus. */
export let editing = false
export let activeEl: HTMLElement | null = null

export function setEditing(on: boolean): void {
  editing = on
}

/** A word is being put together in the open text with an input method, which needs the text to stay as it is. */
export let composing = false

export function setComposing(on: boolean): void {
  composing = on
}

/* every text opened so far */
const opened = new WeakSet<Node>()

export function setActiveElement(el: HTMLElement | null): void {
  activeEl = el
  composing = false
  if (el) opened.add(el)
}

/** Whether the browser's undo can hold what was typed in here. */
export function wasOpened(node: Node): boolean {
  return opened.has(node)
}

export let textRange: Range | null = null
let lastTextSelection = ''

export function validTextRange(range: Range | null): range is Range {
  return !!(
    activeEl &&
    !isLocked(activeEl) &&
    range &&
    activeEl.contains(range.startContainer) &&
    activeEl.contains(range.endContainer) &&
    !Array.prototype.some.call(activeEl.querySelectorAll(LOCKED), (el: Element) => range.intersectsNode(el))
  )
}

export function rememberTextRange(range: Range): void {
  textRange = range.cloneRange()
}

/** the edit ended: no run is selected any more */
export function forgetTextRange(): void {
  textRange = null
}

export function postTextState(): void {
  if (!editing || !activeEl) return
  const selection = getSelection()
  const range = selection && selection.rangeCount ? selection.getRangeAt(0) : null
  if (!validTextRange(range)) return
  rememberTextRange(range)
  const state: Partial<Record<TextFormatCommand, boolean>> = {}
  TEXT_FORMAT_COMMANDS.forEach((command) => {
    state[command] = document.queryCommandState(command)
  })
  postToEditor({ type: 'doop:text-state', state })
  // The Design panel shows the selected run's styles: tell it when the run changes.
  const key = range.collapsed
    ? ''
    : elementPath(range.startContainer.parentElement || activeEl) +
      ':' +
      range.startOffset +
      '-' +
      elementPath(range.endContainer.parentElement || activeEl) +
      ':' +
      range.endOffset
  if (key !== lastTextSelection) {
    lastTextSelection = key
    postToEditor({ type: 'doop:text-selection' })
  }
}

/* The run the Design panel edits: the selected text while editing, else none. */
export function selectedTextRange(el: Element): Range | null {
  if (!editing || activeEl !== el || !textRange || textRange.collapsed || !validTextRange(textRange)) return null
  // Everything selected (a double-click's select-all) is the layer itself.
  return textRange.toString().trim() === el.textContent!.trim() ? null : textRange
}
