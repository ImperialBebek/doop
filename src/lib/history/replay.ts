import { checkPaste, pasteTarget } from '../sectionPaste'
import { handoffRefused, removesHandoff, saveSections } from '../sectionEdits'
import { loadFramePages } from '../ws'
import { reverseProperty } from '../propertyEdits'
import { discardCopies } from '../copiedFrames'
import { t } from '../i18n'
import { editorSession } from '../editorSession'
import { useStore } from '../store'
import { tellEditFailed } from '../tellEditFailed'
import { savedByOthersSince } from '../theirSaves'
import { isConflict, type Command, type Direction, type Entry } from './entries'
import {
  applyElement,
  applyExistence,
  applyLayerName,
  applyStack,
  applyUpdate,
  recreateReplacements,
} from './frameCommands'
import { applyGuide, applyPageBackground, applyPages } from './pageCommands'

/* A frame a guarded transfer would write over or delete in `direction`,
   saved by someone else since this history's last write to it, or gone.
   This browser's own later saves (a move, and its undo) do not count. */
function childChanged(child: Entry, direction: Direction): boolean {
  const removing = direction === 'redo' ? 'delete' : 'create'
  if ((child.type !== 'update' && child.type !== removing) || child.version === undefined) return false
  const frame = useStore.getState().canvas?.frames.find((f) => f.id === child.frameId)
  return !frame || savedByOthersSince(child.frameId, child.version)
}

function changedSince(e: Command<'transfer'>, direction: Direction): boolean {
  return e.entries.some((child) => childChanged(child, direction))
}

const changedNotice = (direction: Direction) =>
  tellEditFailed(`A shape changed since, so this step can’t be ${direction === 'undo' ? 'undone' : 'redone'}`)

/* A step whose prerequisite failed is not lost: `remaining` goes back on the
   stack it came from for another try, `applied` (what did land before the
   failure) on the opposite stack so it stays reversible. */
export class PrerequisiteFailed extends Error {
  readonly remaining: Entry
  readonly applied: Entry | null
  readonly canvasId?: string

  constructor(remaining: Entry, applied: Entry | null, cause: unknown, canvasId?: string) {
    super(cause instanceof Error ? cause.message : 'Could not apply the page change', { cause })
    this.remaining = remaining
    this.applied = applied
    this.canvasId = canvasId
  }
}

/** Whether applying `e` makes a frame: until it does, this entry is the only copy of that frame. */
export const recreates = (e: Entry, direction: Direction): e is Command<'create' | 'delete'> =>
  e.type === (direction === 'redo' ? 'create' : 'delete')

/** A frame that could not be made again stays on the stack it came from. */
export function recreateFailed(remaining: Entry, applied: Entry | null, cause: unknown, canvasId: string) {
  return new PrerequisiteFailed(remaining, applied, new Error(t('inspector.restoreFailed'), { cause }), canvasId)
}

/* What a group's members came to: `ok` took effect, in the group's order, and `missing` are the
   frames that could not be made again. */
async function settle(entries: Entry[], direction: Direction) {
  const results = await Promise.allSettled(entries.map((child) => apply(child, direction)))
  const ok = results.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []))
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed) console.error(`${direction} failed for ${entries.length - ok.length} frame(s)`, failed.reason)
  const missing = entries.filter(
    (child, i): child is Command<'create' | 'delete'> =>
      results[i]?.status === 'rejected' && recreates(child, direction),
  )
  return { ok, missing, error: failed?.reason as unknown }
}

/* The group as it took effect, for the opposite stack, unless a frame of it is still to be made. */
function settled({ missing, error }: Awaited<ReturnType<typeof settle>>, applied: Entry | null): Entry | null {
  const [first] = missing
  if (first) throw recreateFailed(groupOf(missing, false)!, applied, error, first.snapshot.canvasId)
  return applied
}

function skipSignedRemoval() {
  useStore.getState().pushNotice(t('stage.sectionClearHandoff'))
  return null
}

function groupOf(entries: Entry[], ordered: boolean): Entry | null {
  const [first, ...rest] = entries
  if (!first) return null
  return rest.length ? { type: 'group', entries, ...(ordered ? { ordered: true } : {}) } : first
}

/* An ordered group's first member is the prerequisite of the rest (the page
   the frames live on). Redo applies it first and goes no further when it
   fails, so no frame is recreated on the wrong page. Undo removes the frames
   first; a page that then cannot be removed keeps the still-present frames
   with it for the next try. */
async function applyOrdered(entries: Entry[], direction: Direction): Promise<Entry | null> {
  const session = editorSession()
  const [prerequisite, ...dependents] = entries
  if (!prerequisite) return null
  if (direction === 'redo') {
    let first: Entry | null
    try {
      first = await apply(prerequisite, 'redo')
    } catch (err) {
      throw new PrerequisiteFailed(groupOf(entries, true)!, null, err)
    }
    if (session.disposed) return null
    const outcome = await settle(dependents, 'redo')
    return settled(outcome, groupOf(first ? [first, ...outcome.ok] : outcome.ok, true))
  }
  if (prerequisite.type === 'pages' && removesHandoff(prerequisite, true)) return skipSignedRemoval()
  const { ok } = await settle(dependents, 'undo')
  if (session.disposed) return null
  try {
    const first = await apply(prerequisite, 'undo')
    return groupOf(first ? [first, ...ok] : ok, true)
  } catch (err) {
    const left = dependents.filter((child) => !ok.includes(child))
    throw new PrerequisiteFailed(groupOf([prerequisite, ...left], true)!, groupOf(ok, false), err)
  }
}

async function applyTransfer(e: Command<'transfer'>, direction: Direction) {
  const session = editorSession()
  if (e.guarded && changedSince(e, direction)) {
    changedNotice(direction)
    throw new Error('Changed since')
  }
  const entries = direction === 'redo' ? e.entries : [...e.entries].reverse()
  const applied: Entry[] = []
  if (e.replacement) {
    if (e.replacement.cleanup.length) {
      e.replacement.cleanup = await discardCopies(e.replacement.cleanup)
      if (session.disposed) return null
      if (e.replacement.cleanup.length)
        throw new PrerequisiteFailed(e, null, new Error(t('inspector.deleteFailed')), e.canvasId)
      const opposite = direction === 'redo' ? session.history.undo : session.history.redo
      const other = opposite.at(-1)
      if (other?.type === 'transfer' && other.replacement === e.replacement && !other.entries.length) opposite.pop()
    }
    if (!entries.length) return null
    const creating = direction === 'redo' ? 'create' : 'delete'
    const batch = entries.filter((child): child is Command<'create' | 'delete'> => child.type === creating)
    const paste = direction === 'redo' ? e.replacement.paste : undefined
    if (batch.length || paste) {
      const branch = entries.find((child) => child.type === 'sections')
      if (branch && !useStore.getState().canvas?.pages?.some((page) => page.id === branch.pageId)) {
        useStore.getState().pushNotice(t('stage.sectionConflict'))
        return null
      }
      try {
        if (paste) pasteTarget(paste)
        await recreateReplacements(batch, e.replacement, async (created) => {
          const checked = checkPaste(branch, paste, created)
          if (checked) await saveSections(checked)
        })
      } catch (error) {
        const cleanup = e.replacement.cleanup.length ? { ...e, entries: [] } : null
        if ((branch || paste) && !cleanup && isConflict(error)) {
          useStore.getState().pushNotice(t('stage.sectionConflict'))
          return null
        }
        throw new PrerequisiteFailed(e, cleanup, error, e.canvasId)
      }
      applied.push(...batch)
      if (branch) applied.push(branch)
    }
  }
  for (const child of entries.slice(applied.length)) {
    if (session.disposed) return null
    try {
      /* checked again before each write: a save can land between them */
      if (e.guarded && childChanged(child, direction)) throw new Error('Changed since')
      const result = await apply(child, direction, e.guarded)
      if (!result && child.type === 'sections') return null
      applied.push(child)
    } catch (err) {
      if (session.disposed) return null
      if (e.guarded && (isConflict(err) || (err instanceof Error && err.message === 'Changed since')))
        changedNotice(direction)
      // Leave a partially applied transfer reversible and retryable. Never
      // remove the source when saving/recreating its destination failed.
      const remaining = { ...e, entries: e.entries.filter((entry) => !applied.includes(entry)) }
      throw new PrerequisiteFailed(remaining, groupOf(applied, false), err, e.canvasId)
    }
  }
  return e
}

/* Apply an entry and report which of its members took effect. A group's
   frames are independent, so every member is attempted even if one fails;
   the survivors are what the opposite stack gets, so a partially failed
   group can still be reversed. Failed members are dropped, exactly as a
   failed single entry is: the frame is gone or the canvas moved on. A frame
   that could not be made again is kept for another try. */
export async function apply(e: Entry, direction: Direction, guarded = false): Promise<Entry | null> {
  switch (e.type) {
    case 'property':
      try {
        // An echo may carry only metadata. Resolve the current document
        // before claiming the frame's save queue or checking instance locks.
        const session = editorSession()
        await loadFramePages([e.frameId])
        if (session.disposed) return null
        return await reverseProperty(e)
      } catch (error) {
        throw new PrerequisiteFailed(e, null, error, e.canvasId)
      }
    case 'transfer':
      return applyTransfer(e, direction)
    case 'group': {
      if (e.ordered) return applyOrdered(e.entries, direction)
      const outcome = await settle(e.entries, direction)
      return settled(outcome, groupOf(outcome.ok, false))
    }
    case 'pages':
    case 'sections': {
      const session = editorSession()
      const undo = direction === 'undo'
      if (removesHandoff(e, undo)) return skipSignedRemoval()
      try {
        if (e.type === 'pages') return await applyPages(e, direction)
        await saveSections(e, undo)
        return e
      } catch (error) {
        if (session.disposed) return null
        if (handoffRefused(error)) return skipSignedRemoval()
        if (e.type === 'pages') throw error
        if (isConflict(error)) {
          useStore.getState().pushNotice(t('stage.sectionConflict'))
          return null
        }
        throw new PrerequisiteFailed(e, null, error, e.canvasId)
      }
    }
    case 'guide':
      await applyGuide(e, direction)
      return e
    case 'page-background':
      await applyPageBackground(e, direction)
      return e
    case 'stack':
      await applyStack(e, direction)
      return e
    case 'element':
      return applyElement(e, direction)
    case 'layer-name':
      return applyLayerName(e, direction)
    case 'update':
      return applyUpdate(e, direction, guarded)
    case 'create':
    case 'delete':
      return applyExistence(e, direction, guarded)
  }
}
