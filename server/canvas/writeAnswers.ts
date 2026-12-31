import type { DryRunRefusal } from '../../actors/actor.ts'
import type { LibraryConsumerUpdate } from '../../shared/api/components.ts'
import type { ComponentDef } from '../../shared/components.ts'
import type * as components from '../../shared/componentCommands.ts'
import type { ElementRefusal, FrameCommandOutcome, FrameEdit } from '../../shared/frameCommands.ts'
import { refusalOf, type FrameMetaOutcome } from '../../shared/frameMetaCommands.ts'
import type { Surface } from '../../shared/inlineData.ts'
import { TokenThemesError, type TokenCommandOutcome } from '../../shared/tokenCommands.ts'
import type { Frame } from '../../shared/types.ts'
import type { CanvasWrite } from './canvasWrites.ts'
import {
  catalogEntry,
  touchedFrames,
  type DetachQueued,
  type pullIntoConsumer,
  type Unbalanced,
} from './components/componentActions.ts'
import { INLINE_REFUSAL } from './frames/frameAssets.ts'
import { describeInlineData } from './frames/inlineData.ts'
import { frameMetaError } from './pageTools.ts'
import { componentReuseNotes } from './components/reuseNotes.ts'
import { store } from './store.ts'
import { optional } from './workBudget.ts'
import type { Before } from './writeCommands.ts'
import { WriteRefusedError } from '../lib/writeRefusal.ts'

/**
 * What a canvas write answers its caller (server/canvas/canvasWrites.ts), whichever host ran it: made
 * from what the command came to and the canvas as memory holds it right after, so no later
 * write is mixed in. The local host hands over what the function that ran the command gave it,
 * the actor host (server/canvas/actor/actorHostCommands.ts) the same, read from what the canvas's actor
 * answered. A command that is not in `answers` is answered just that.
 */

/** Why a command wrote nothing. */
type Refused = { ok: false; refusal: DryRunRefusal }

/** What a command that writes a frame's document did. Undefined: there was nothing to write to. */
export type DocumentResult = { ok: true; frame: { id: string } } | Refused | undefined

/** The same, from the frame an action answers. */
export function wrote(frame: Frame | undefined): DocumentResult {
  return frame && { ok: true, frame }
}

/** What a command about a frame's details did, as much of it as its answer reads. Undefined: there was nothing to
 *  run (no canvas, or no such status). */
export type DetailsResult = { ok: true; wrote: boolean; stamps?: Stamp[] } | Refused | undefined
type Stamp = { id: string } | { lost: true } | { error: unknown }

/** What a frame command came to, its refusal in the one shape answers are made from. */
export function toResult<Done extends { ok: true }>(
  outcome: Done | Exclude<FrameCommandOutcome | FrameMetaOutcome, { ok: true }> | undefined,
): Done | Refused | undefined {
  return !outcome || outcome.ok ? outcome : { ok: false, refusal: refusalOf(outcome) }
}

/** A write an agent sent that would add inline data: refused, nothing written. The one shape
 *  of that refusal for every command, and only ever the answer to a command that may carry
 *  `inline` (server/canvas/canvasWrites.ts `CanvasWriteResult`). */
export type InlineRefusal = { ok: false; inline: string }

/** The frame as saved, why it was not, or nothing where there is no such frame or canvas. */
export type SavedFrame = Frame | InlineRefusal | undefined

/** What an edit did: the frame as written, or why nothing was. `missing`: the frame (or its canvas) is not there.
 *  `unbalanced`: it would leave `<doop-use>` or `<template>` tags unpaired (componentActions.unbalancedEdit). */
type EditedFrame =
  | { ok: true; frame: Frame }
  | { ok: false; missing: true }
  | { ok: false; problem: Exclude<FrameEdit, { html: string }> }
  | { ok: false; unbalanced: Unbalanced }
  | InlineRefusal

/** What an element edit did: the frame, which reads as asked now, or why nothing was written. */
type EditedElement = { ok: true; frame: Frame } | { ok: false; missing: true } | { ok: false; element: ElementRefusal }

/** What a write of a component shows of it, for a command that asks (`view: true`): its catalog
 *  entry and the frames it touched (its instances' and its main's, and any others the write
 *  named). Absent when it could not be read (the canvas gone, the work budget spent): the write
 *  stands all the same. */
export type ComponentView = {
  entry: ReturnType<typeof catalogEntry>
  frames: Frame[]
}

/** One entry of `create-components`: made, or refused with why. A made entry carries its view
 *  and what it should have reused (server/canvas/components/reuseNotes.ts) when the command asked. */
type CreatedEntry =
  | { ok: true; component: ComponentDef; inferred: string[]; view?: ComponentView; notes?: string[] }
  | { ok: false; name: string; error: string }

const answers = {
  'create-frame': (_canvasId, { inline }, result: DocumentResult): SavedFrame =>
    result?.ok ? store.getFrame(result.frame.id) : inlineRefusal(result, inline),
  'write-frame': (_canvasId, { frameId, inline }, result: DocumentResult): SavedFrame =>
    result?.ok ? store.getFrame(frameId) : inlineRefusal(result, inline),
  'edit-frame-html'(_canvasId, command, result: DocumentResult): EditedFrame {
    const refusal = result?.ok === false ? result.refusal : undefined
    if (refusal?.kind === 'ambiguous') return { ok: false, problem: { problem: refusal.kind, count: refusal.count } }
    if (refusal?.kind === 'not_found' && refusal.excerpt)
      return { ok: false, problem: { problem: refusal.kind, excerpt: refusal.excerpt } }
    if (refusal?.kind === 'not_found' || refusal?.kind === 'supplied')
      return { ok: false, problem: { problem: refusal.kind } }
    return writtenInto(command, result)
  },
  'edit-element': (_canvasId, { frameId }, result: DocumentResult): EditedElement =>
    result?.ok === false && result.refusal.kind === 'element'
      ? { ok: false, element: result.refusal.left }
      : (written(frameId, result) ?? { ok: false, missing: true }),
  'append-frame-html': (_canvasId, command, result: DocumentResult) => writtenInto(command, result),

  'frame-meta'(canvasId, { frameId }, result: DetailsResult) {
    const canvas = store.getCanvas(canvasId)
    if (!canvas || !result) return { ok: false as const, error: 'canvas not found' }
    const frame = result.ok && store.getFrame(frameId)
    if (frame) return { ok: true as const, value: frame }
    const refusal = result.ok ? undefined : result.refusal
    switch (refusal?.kind) {
      case 'nothing':
      case 'unknown_page':
      case 'bad_rotation':
        return { ok: false as const, error: frameMetaError(refusal, canvas) }
      default:
        return { ok: false as const, error: `frame ${frameId} not found` }
    }
  },
  'move-frames': (_canvasId, { frames }, result: DetailsResult) =>
    result?.ok ? frames.map(({ id }) => store.getFrame(id)!) : undefined,
  'restack-frames': (_canvasId, { frames }, result: DetailsResult) =>
    result?.ok ? frames.map(({ id }) => store.getFrame(id)!) : undefined,
  'set-approval': (_canvasId, { frameId }, result: DetailsResult) => (result?.ok ? store.getFrame(frameId) : undefined),
  'agent-approval'(_canvasId, { frameId, status }, result: DetailsResult, { frame, statuses = [], target }) {
    const refused = (error: string) => ({ ok: false as const, error })
    if (frame && !target) {
      const known = statuses.map(({ name, category }) => `“${name}” (${category})`).join(', ')
      return refused(`no status called “${status}” on this canvas; its statuses are ${known}`)
    }
    if (result && !result.ok && result.refusal.kind === 'streaming')
      return refused('the design is still streaming — wait for it to finish before approving it')
    const approved = result?.ok && store.getFrame(frameId)
    return approved && target
      ? { ok: true as const, frame: approved, status: target }
      : refused(`no frame with id ${frameId}`)
  },
  'delete-frame': (_canvasId, _command, result: DetailsResult, { frame }) => (result?.ok ? frame : undefined),
  'stamp-element-ids'(_canvasId, { frameId }, result: DetailsResult) {
    if (!result?.ok) return undefined
    /* the frame only where stamps were written into it: that is what is left to store */
    return { frame: result.wrote ? store.getFrame(frameId) : undefined, stamps: result.stamps ?? [] }
  },

  'create-tokens': tokenResults,
  'set-tokens': tokenResults,
  'set-token-themes'(canvasId, _command, outcome: TokenCommandOutcome | undefined) {
    if (outcome && !outcome.ok) throw new TokenThemesError(outcome.themes)
    return outcome && 'themes' in outcome
      ? { themes: [...outcome.themes], tokens: store.getTokens(canvasId) }
      : undefined
  },

  'create-component'(canvasId, { from, view }, created: components.CreateResult) {
    /* the frame the element was in, as this write left it: what an editor needs to undo it */
    const frame = from.kind === 'element' ? store.getFrame(from.frameId) : undefined
    return { ...withView(canvasId, view, created, frame ? [frame.id] : []), changed: frame ? [frame] : [] }
  },
  'create-components'(canvasId, { entries, view }, made: components.CreatedEntry[]): CreatedEntry[] {
    const canvas = view ? store.getCanvas(canvasId) : undefined
    return made.map((entry, at) => {
      if (!canvas || !entry.ok) return entry
      const notes = optional(() => componentReuseNotes(canvas, entry.component, entries[at]?.autoProps)) ?? []
      return { ...withView(canvasId, view, entry), notes }
    })
  },
  'update-component': (canvasId, { view }, updated: components.UpdateResult) => withView(canvasId, view, updated),
  'restore-component': (canvasId, { view }, restored: components.RestoreResult) => withView(canvasId, view, restored),
  'restore-component-version': (canvasId, { view }, updated: components.UpdateResult) =>
    withView(canvasId, view, updated),
  'import-component': (canvasId, { view }, imported: { component: ComponentDef }) => withView(canvasId, view, imported),
  'sync-component': (canvasId, { view }, synced: { component: ComponentDef; updated: boolean }) =>
    withView(canvasId, view, synced),
  'sync-library-updates'(canvasId, { view }, synced: { waiting: number; updated: ComponentDef[] }) {
    const canvas = view ? store.getCanvas(canvasId) : undefined
    const frames =
      canvas && optional(() => [...new Set(synced.updated.flatMap((component) => touchedFrames(canvas, component)))])
    return { ...synced, ...(frames ? { frames } : {}) }
  },
  'pull-library'(canvasId, _command, pulled: ReturnType<typeof pullIntoConsumer> | undefined) {
    const canvas = store.getCanvas(canvasId)
    const update: LibraryConsumerUpdate | undefined =
      canvas && pulled?.updated.length
        ? {
            canvas_id: canvas.id,
            canvas_name: canvas.name,
            updated: pulled.updated,
            frames_changed: pulled.framesChanged,
            approvals_withdrawn: pulled.approvalsWithdrawn,
          }
        : undefined
    return { update, refusal: pulled?.refusal }
  },
  'detach-instances'(canvasId, { frames }, queued: DetachQueued) {
    const ids = new Set(queued.frameIds)
    const touched = frames ? (store.getCanvas(canvasId)?.frames ?? []).filter((frame) => ids.has(frame.id)) : undefined
    return { ...queued, touched }
  },
} satisfies {
  [Type in CanvasWrite['type']]?: (
    canvasId: string,
    command: Extract<CanvasWrite, { type: Type }>,
    result: never,
    before: Before,
  ) => unknown
}

type Answers = typeof answers
/** What a host hands over of a command, and what its caller is answered. */
export type WriteResult<Type> = Type extends keyof Answers ? Parameters<Answers[Type]>[2] : unknown
export type WriteAnswer<Type, Result> = Type extends keyof Answers ? ReturnType<Answers[Type]> : Result

/** The answer for a command whose type is known only as it runs. */
export function answerWrite(canvasId: string, command: CanvasWrite, result: unknown, before: Before): unknown {
  if (!(command.type in answers)) return result
  return answers[command.type as keyof Answers](canvasId, command as never, result as never, before)
}

function writtenInto(
  { frameId, inline }: { frameId: string; inline?: Surface },
  result: DocumentResult,
): { ok: true; frame: Frame } | { ok: false; missing: true } | InlineRefusal {
  return written(frameId, result) ?? inlineRefusal(result, inline) ?? { ok: false, missing: true }
}

function written(frameId: string, result: DocumentResult): { ok: true; frame: Frame } | undefined {
  const frame = result?.ok ? store.getFrame(frameId) : undefined
  return frame && { ok: true, frame }
}

/** A write refused for the inline data it would add, worded for the surface it came through. */
function inlineRefusal(result: DocumentResult, surface: Surface | undefined): InlineRefusal | undefined {
  if (!result || result.ok || result.refusal.kind !== 'inline') return undefined
  const { found, completes } = result.refusal
  const inline = surface && describeInlineData(found, surface)
  if (!inline) throw new WriteRefusedError(INLINE_REFUSAL)
  if (!completes) return { ok: false, inline }
  /* refused only for what it completes: the earlier pieces are in the frame already */
  return {
    ok: false,
    inline: `${inline.replace('Refused, nothing was written:', 'Refused, this chunk was not written:')}\nThe size above counts what your earlier chunks sent too: the start of that block is already in the frame. Begin the frame again (start=true) and stream it without the block.`,
  }
}

function tokenResults(canvasId: string, _command: unknown, outcome: TokenCommandOutcome | undefined) {
  return outcome && 'results' in outcome ? { results: outcome.results, tokens: store.getTokens(canvasId) } : undefined
}

/** What a write of a component came to, with its view when the command asked: built only then, and never the write's
 *  failure. */
function withView<Result extends { component: ComponentDef }>(
  canvasId: string,
  asked: boolean | undefined,
  result: Result,
  extra: readonly string[] = [],
): Result & { view?: ComponentView } {
  const canvas = asked ? store.getCanvas(canvasId) : undefined
  const { component } = result
  const view =
    canvas &&
    optional(() => ({ entry: catalogEntry(canvas, component), frames: touchedFrames(canvas, component, extra) }))
  return { ...result, ...(view ? { view } : {}) }
}
