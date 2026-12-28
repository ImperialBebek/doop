import { postTextState, selectedTextRange } from './textSelection'
import { designRect } from './bleed'
import { patchStyle } from './inlineStyle'
import { isLocked, styleTarget } from './dom'
import { elementGeometry } from './geometry'
import { flushTextSave, inOpenText, postEdited, saveTextSoon } from './save'
import { holdStill, releaseStill } from './sheets'
import {
  clearTextRuns,
  isTextPatch,
  layerTextPatch,
  previewTextRange,
  restoreTextRuns,
  styleTextRange,
  type TextRunChange,
  type TextRunEdit,
} from './text'
import { clearTimeout, setTimeout } from './timers'
import type { StylePatch } from './types'
import { paintShapes, takeVectorPaint } from './vector'
import { vectorShapes } from '../lib/vectorShapes'

/* Inline styles the Design panel writes: a typed value or a slider lands at
   once and saves once it settles; a gesture (a drag, a scrub) previews in
   place and lands as one edit when it commits, or is put back on a cancel. */

/** another picked element a geometry gesture carries along */
interface Follower {
  selector: unknown
  el: HTMLElement
  original: string | null
}

/** a vector shape a gesture painted, with its style before */
interface PaintedShape {
  el: SVGElement
  original: string | null
}

/** the gesture in progress: what it previews and what a cancel puts back */
export interface StyleEdit extends TextRunEdit {
  selector: unknown
  original: string
  styles: StylePatch
  touched: Record<string, true>
  followers: Follower[]
  shapes: PaintedShape[]
  paint: StylePatch
  /** the gesture styles part of the edited text: it lands undoably at the end */
  range?: boolean
}

const STYLE_SETTLE_MS = 250
let styleTimer: number | null = null
export let styleEdit: StyleEdit | null = null
let panelSelection: string[] | null = null
let previewOnly = false
const panelEdits = new Map<unknown, StyleEdit>()

function activeStyleEdits(): StyleEdit[] {
  return styleEdit ? [...panelEdits.values(), styleEdit] : []
}

/* a slider fires many of these a second: one save once it settles */
function scheduleStyleSave(el: Element): void {
  if (inOpenText(el)) return saveTextSoon(STYLE_SETTLE_MS)
  if (styleTimer) clearTimeout(styleTimer)
  styleTimer = setTimeout(() => {
    styleTimer = null
    postEdited()
  }, STYLE_SETTLE_MS)
}

/** whether a style change here is in no document sent yet: its save waits, or it is being dragged in the open text,
 *  which stays as it is when a newer document is shown */
export function styleSavePending(): boolean {
  const inText = ({ selector }: StyleEdit) => {
    const el = styleTarget(selector)
    return !!el && inOpenText(el)
  }
  return styleTimer !== null || activeStyleEdits().some(inText)
}

/** a style save still waiting goes now: before an undo, or another action */
export function flushStyleSave(): void {
  if (!styleTimer) return
  clearTimeout(styleTimer)
  styleTimer = null
  postEdited()
}

function previewStyle(edit: StyleEdit, el: HTMLElement, styles: StylePatch): void {
  const before = document.createElement('div').style
  before.cssText = el.style.cssText
  const original = document.createElement('div').style
  original.cssText = edit.original
  patchStyle(el, styles, original)
  // CSS enumerates longhands, so padding/border shorthands and !important
  // declarations can be restored without replacing unrelated inline styles.
  const names: Record<string, true> = {}
  for (let i = 0; i < before.length; i++) names[before[i]!] = true
  for (let j = 0; j < el.style.length; j++) names[el.style[j]!] = true
  for (const name in names) {
    if (
      before.getPropertyValue(name) !== el.style.getPropertyValue(name) ||
      before.getPropertyPriority(name) !== el.style.getPropertyPriority(name)
    )
      edit.touched[name] = true
  }
}

/* flush an element's restored position with transitions off, so the next
   read is where it is and not the first frame of a transition there */
function settleGeometry(el: HTMLElement): void {
  const restoredStyle = el.getAttribute('style')
  el.style.setProperty('transition', 'none', 'important')
  designRect(el)
  if (restoredStyle === null) el.removeAttribute('style')
  else el.setAttribute('style', restoredStyle)
}

/* the other elements of a multi-pick a geometry gesture carries along: each
   movable on its own, none inside the pressed element or another follower,
   none holding the pressed element */
function gestureFollowers(el: HTMLElement, selectors: unknown): Follower[] {
  const movable: Follower[] = []
  ;(Array.isArray(selectors) ? selectors : []).forEach((selector: unknown) => {
    const other = styleTarget(selector)
    if (!other || other === el || other.contains(el) || el.contains(other) || isLocked(other)) return
    if (!elementGeometry(other).enabled) return
    if (movable.some((m) => m.el === other)) return
    movable.push({ selector, el: other, original: other.getAttribute('style') })
  })
  // A picked parent carries its picked descendants, whatever order the pick
  // names them in (as doop:nudge does).
  return movable.filter((m) => !movable.some((other) => other.el !== m.el && other.el.contains(m.el)))
}

function newStyleEdit(selector: unknown, el: HTMLElement | null): StyleEdit {
  return {
    selector,
    original: el?.style.cssText ?? '',
    styles: {},
    touched: {},
    runs: [],
    created: [],
    renamed: [],
    followers: [],
    shapes: [],
    paint: {},
  }
}

/** Remote HTML becomes the cancellation baseline while local previews stay visible. */
export function rebaseStyleEdits(): void {
  if (panelSelection) {
    for (const edit of activeStyleEdits()) {
      const el = styleTarget(edit.selector)
      const patch = { ...edit.styles, ...edit.paint }
      Object.assign(edit, newStyleEdit(edit.selector, el))
      if (el && Object.keys(patch).length) applyStyleNow(edit.selector, patch)
    }
    return
  }
  if (!styleEdit) return
  const target = styleTarget(styleEdit.selector)
  if (!target) return
  styleEdit.original = target.style.cssText
  styleEdit.touched = {}
  previewStyle(styleEdit, target, styleEdit.styles)
  if (Object.keys(styleEdit.paint).length) {
    const shapes = vectorShapes(target)
    styleEdit.shapes = shapes.map((shape) => ({ el: shape, original: shape.getAttribute('style') }))
    paintShapes(shapes, styleEdit.paint)
  }
}

export function beginPanelEdit(selectors: string[], preview = false): void {
  const editable = selectors.filter((selector) => {
    const el = styleTarget(selector)
    return el && !isLocked(el)
  })
  if (!editable.length || !beginStyleEdit(editable[editable.length - 1], [])) return
  panelSelection = selectors
  previewOnly = preview
  for (const selector of editable.slice(0, -1)) {
    const el = styleTarget(selector)
    if (el) panelEdits.set(selector, newStyleEdit(selector, el))
  }
}

export function panelEditFor(selectors: string[]): StyleEdit | null {
  return panelSelection?.length === selectors.length && selectors.every((s, i) => s === panelSelection?.[i])
    ? styleEdit
    : null
}

export function partPreview(selectors: string[]) {
  if (!previewOnly || !panelEditFor(selectors)) return
  const edits = activeStyleEdits()
  if (selectors.every((selector, index) => edits[index]?.selector === selector)) return edits
}

export function beginStyleEdit(selector: unknown, followers: unknown): boolean {
  const el = styleTarget(selector)
  if (!el || isLocked(el)) return false
  if (styleEdit) endStyleEdit(styleEdit.selector, false)
  // Save a previous typed/slider edit before opening this separate action:
  // a save landing mid-gesture would carry the preview, which a cancel
  // then has nothing to replace.
  flushStyleSave()
  flushTextSave()
  styleEdit = newStyleEdit(selector, el)
  styleEdit.followers = gestureFollowers(el, followers)
  holdStill()
  return true
}

export function endStyleEdit(selector: unknown, cancel: boolean): boolean {
  if (!styleEdit || styleEdit.selector !== selector) return false
  // A linked preview must never fall through to a whole-document save,
  // even when another gesture interrupts it.
  cancel ||= previewOnly
  previewOnly = false
  const edits = activeStyleEdits()
  // A picked SVG and its picked child can both paint the same shape.
  if (cancel) edits.reverse()
  panelSelection = null
  panelEdits.clear()
  styleEdit = null
  try {
    const changed: Element[] = []
    for (const edit of edits) {
      const el = styleTarget(edit.selector)
      if (el && finishStyleEdit(edit, el, cancel)) changed.push(el, ...edit.followers.map((follower) => follower.el))
    }
    if (changed.length) postEdited(true, changed.every(inOpenText))
    return true
  } finally {
    releaseStill()
  }
}

function finishStyleEdit(edit: StyleEdit, el: HTMLElement, cancel: boolean): boolean {
  if (cancel) {
    restoreTextRuns(edit)
    edit.followers.forEach((follower) => {
      if (follower.original === null) follower.el.removeAttribute('style')
      else follower.el.setAttribute('style', follower.original)
      settleGeometry(follower.el)
    })
    edit.shapes.forEach((shape) => {
      if (shape.original === null) shape.el.removeAttribute('style')
      else shape.el.setAttribute('style', shape.original)
    })
    const original = document.createElement('div').style
    original.cssText = edit.original
    for (const name in edit.touched) {
      const value = original.getPropertyValue(name)
      if (value) el.style.setProperty(name, value, original.getPropertyPriority(name))
      else el.style.removeProperty(name)
    }
    if (!el.getAttribute('style')) el.removeAttribute('style')
    // A cancelled geometry drag must report its restored coordinates,
    // rather than the first frame of a transition back to them.
    if (edit.touched.translate || edit.touched.rotate || edit.touched.scale) settleGeometry(el)
    return false
  }
  if (edit.range) {
    // The preview was outside the undo history: put it back and apply the
    // gesture's final styles through the undoable path, as one entry.
    restoreTextRuns(edit)
    if (selectedTextRange(el)) styleTextRange(el, edit.styles)
    postTextState()
    return true
  }
  return !!(
    Object.keys(edit.touched).length ||
    edit.shapes.length ||
    edit.runs.length ||
    edit.created.length ||
    edit.renamed.length
  )
}

/* every style the runtime writes lands at once: a typed value, a slider, a
   rotation or flip (doop:geometry), a nudge, a gesture's preview */
export function applyStyle(selector: unknown, styles: StylePatch, uniformText?: boolean): boolean {
  holdStill()
  try {
    return applyStyleNow(selector, styles, uniformText)
  } finally {
    releaseStill()
  }
}

function applyStyleNow(selector: unknown, styles: StylePatch, uniformText?: boolean): boolean {
  const el = styleTarget(selector)
  if (!el || isLocked(el)) return false
  const textPatch = isTextPatch(styles)
  /* the gesture this edit belongs to, when it is the pressed element's */
  const gesture = styleEdit?.selector === selector ? styleEdit : panelEdits.get(selector)
  if (panelSelection && !gesture && typeof selector === 'string' && panelSelection.includes(selector)) return false
  const following = styleEdit && !gesture && styleEdit.followers.some((f) => f.selector === selector)
  if (following) {
    // A follower's move previews with the gesture and is restored, or saved,
    // with it: never a save of its own mid-drag.
    patchStyle(el, styles)
    if (!el.getAttribute('style')) el.removeAttribute('style')
    return true
  }
  const vector = takeVectorPaint(el, styles)
  if (vector) {
    if (gesture) {
      Object.assign(gesture.paint, vector.paint)
      // The shapes' own styles, put back on a cancel as a follower's are.
      vector.shapes.forEach((shape) => {
        if (!gesture.shapes.some((known) => known.el === shape)) {
          gesture.shapes.push({ el: shape, original: shape.getAttribute('style') })
        }
      })
    }
    paintShapes(vector.shapes, vector.paint)
    styles = vector.rest
    if (!Object.keys(styles).length) {
      if (!gesture) scheduleStyleSave(el)
      return true
    }
  }
  function noteRuns(change: TextRunChange): void {
    if (!gesture) return
    change.before.forEach((run) => {
      if (!gesture.runs.some((known) => known.el === run.el) && gesture.created.indexOf(run.el) === -1)
        gesture.runs.push(run)
    })
    change.created.forEach((run) => gesture.created.push(run))
    if (change.nodes) gesture.nodes = change.nodes
    if (change.renamed) change.renamed.forEach((run) => gesture.renamed.push(run))
  }
  if (textPatch && !panelSelection && selectedTextRange(el)) {
    // Part of the text is selected: the edit belongs to that run alone. A
    // scrub previews in place and lands once, undoably, when it commits.
    if (gesture) {
      Object.assign(gesture.styles, styles)
      gesture.range = true
      noteRuns(previewTextRange(el, styles))
    } else {
      styleTextRange(el, styles)
      scheduleStyleSave(el)
    }
    postTextState()
    return true
  }
  if (textPatch && !previewOnly) noteRuns(clearTextRuns(el, styles))
  else if (uniformText) noteRuns(clearTextRuns(el, layerTextPatch(styles)))
  if (gesture) {
    Object.assign(gesture.styles, styles)
    previewStyle(gesture, el, styles)
    if (!el.getAttribute('style')) el.removeAttribute('style')
    return true
  }
  patchStyle(el, styles)
  if (!el.getAttribute('style')) el.removeAttribute('style')
  scheduleStyleSave(el)
  return true
}
