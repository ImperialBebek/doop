import type { ComponentDef } from '../../../../shared/components.ts'
import { hostParsers } from '../../../../shared/componentEngine.ts'
import { editElement, type ElementChange } from '../../../../shared/elementEdit.ts'
import { repairEscapedHtml } from '../../../../shared/escapedHtml.ts'
import { frameForms, heldText, matchFrameEdit } from '../../../../shared/frameCommands.ts'
import { contextFor, type FrameWriteStore } from '../../../../shared/framePipeline.ts'
import { newInlineData, type Surface } from '../../../../shared/inlineData.ts'
import type { FrameDocument } from '../frameSnapshot.ts'
import { documentOf, writtenOut } from '../workerDocument.ts'
import { workerOperation } from '../workerOperation.ts'
import { onCopy, prepareOnCopy, type CanvasCopy } from './canvasCopy.ts'

/** A whole document, a find-and-replace in the frame, or one element of it. `inline`: the surface an agent's document
 *  came through, which refuses inline data the frame did not hold. */
type FrameChangeText = { incoming: string; inline?: Surface } | { find: string; replace: string } | ElementChange

export interface EditInput extends CanvasCopy {
  /** '' for a frame that is not made yet */
  frameId: string
  /** the frame before the edit */
  document: FrameDocument
  by: string
  change: FrameChangeText
  /** an agent's write is refused, not saved, when it leaves a `<doop-use>` open */
  refuseUnclosed: boolean
}

/** Prepare a write of a frame. */
export function editFrame(input: EditInput) {
  const { canvasId, document } = input
  return workerOperation('edit frame HTML', canvasId, () => {
    const html = documentOf(canvasId, document)
    const edit = onCopy(input, (snapshot, saved) => prepare(input, html, snapshot, saved))
    if (edit.needs) return { needs: edit.needs }
    return { edited: edit.done, prior: writtenOut(document, html) }
  })
}

function prepare(input: EditInput, prior: string, snapshot: FrameWriteStore, saved: ComponentDef[]) {
  const { frameId, by, supplies, refuseUnclosed } = input
  const matched = incomingOf(input, prior, snapshot)
  if (!matched.ok) return matched
  const html = repairEscapedHtml(matched.html)
  const written = prepareOnCopy(snapshot, supplies, { frameId, html, prior, by }, { refuseUnclosed })
  return { ok: true, saved, ...written } as const
}

function incomingOf({ change, defs, supplies }: EditInput, html: string, snapshot: FrameWriteStore) {
  if ('element' in change) return editElement(html, change, hostParsers)
  const forms = () => frameForms(html, { components: defs, ...supplies }, contextFor(snapshot))
  if ('find' in change) return matchFrameEdit(forms(), change.find, change.replace, defs)
  const { incoming, inline } = change
  /* the Doop Agent reads a frame as it is stored, others in any of its forms */
  const held = () => (inline === 'mcp' ? heldText(forms()) : html)
  const found = inline ? newInlineData(incoming, held) : []
  return found.length ? ({ ok: false, inline: found } as const) : ({ ok: true, html: incoming } as const)
}
