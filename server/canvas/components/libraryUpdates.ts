import type { LibrarySkippedConsumer, LibraryUpdateReport } from '../../../shared/api/components.ts'
import type { Actor, Canvas } from '../../../shared/types.ts'
import * as actions from '../actions.ts'
import { runCanvasWrite } from '../canvasWrites.ts'
import {
  ComponentError,
  libraryConsumers,
  requireLibraryPlan,
  requireLibraryPublisher,
  waitingLibraryUpdates,
  type LibraryUpdateOptions,
} from './componentActions.ts'
import { isLibrary, LibraryAdoptError, originOf, snapshotClosure } from './componentLibrary.ts'
import { detached, stand, transaction } from '../../db/writes/journal.ts'
import { loadComponentFrames } from '../frames/frameOutlines.ts'
import * as propagation from '../frames/propagation.ts'
import { RetryLaterError } from '../../lib/retryLater.ts'
import { store } from '../store.ts'
import { WorkBudgetError } from '../workBudget.ts'

/**
 * Pull one canvas at a time to bound memory and commit each before starting the next. A later refusal must
 * preserve completed work and distinguish failed consumers from those never reached.
 */
export async function updateLibraryConsumers(
  libraryCanvasId: string,
  actor: Actor,
  options: LibraryUpdateOptions,
): Promise<LibraryUpdateReport> {
  const library = store.getCanvas(libraryCanvasId)
  if (!library) throw new ComponentError('canvas not found')
  requireLibraryPlan(library, 'Updating the canvases that use a library')
  await requireLibraryPublisher(library, options.publisherId)
  if (!isLibrary(library.id))
    throw new ComponentError(
      'this canvas has not published a library, so no canvas follows it — publish_library comes first',
    )
  const report: LibraryUpdateReport = {
    library: { canvas_id: library.id, canvas_name: library.name },
    canvases: [],
    skipped: [],
  }
  const waiting = (await libraryConsumers(library)).filter((consumer) => consumer.update_waiting)
  type Consumer = (typeof waiting)[number]
  /* the ones this account may open, asked once before the walk */
  const opened = await Promise.all(waiting.map(async (consumer) => options.canRead(consumer.canvas_id)))
  const readable = new Set(waiting.filter((_, index) => opened[index]).map((consumer) => consumer.canvas_id))
  const named = (consumer: Consumer) =>
    readable.has(consumer.canvas_id) ? { canvas_id: consumer.canvas_id, canvas_name: consumer.canvas_name } : {}
  const noEditAccess = (consumer: Consumer): LibrarySkippedConsumer => ({
    ...named(consumer),
    reason: 'no_edit_access',
    message: 'this account may not edit that canvas; someone who can has to pull the update there',
  })
  /* has any pull been committed? From then on the call no longer fails for a refusal or a
     spent budget: it reports how far it got */
  let committed = false
  for (const [index, consumer] of waiting.entries()) {
    /* opened again before it is asked about: the walk can outlast the read that listed it, and
       the canvas leave memory meanwhile. Gone meanwhile: nothing to update */
    const openedCanvas = await store.open(consumer.canvas_id)
    if (!openedCanvas) continue
    if (!(await options.canEdit(consumer.canvas_id))) {
      report.skipped.push(noEditAccess(consumer))
      continue
    }
    /* whether this canvas's own pull was committed before something failed */
    let landed = false
    try {
      const canvas = await loadConsumer(openedCanvas, library)
      /* deleted, or moved out of the workspace, while an earlier canvas was being read */
      if (!canvas) continue
      const release = store.hold(canvas.id)
      try {
        /* Commit before advancing to the next consumer. */
        stand()
        const { update, refusal } = await detached(() =>
          transaction(() => runCanvasWrite(canvas.id, { type: 'pull-library', library: library.id, actor })),
        )
        committed = landed = true
        if (update) {
          /* Keep the canvas loaded until its queued work finishes. */
          const drained = (await propagation.whenCanvasIdle(canvas.id)).propagate
          report.canvases.push({
            ...update,
            frames_changed: drained?.frames.length ?? 0,
            approvals_withdrawn: drained?.frames.filter((frame) => frame.approvalLost).length ?? 0,
          })
        }
        if (refusal) report.skipped.push({ ...named(consumer), reason: 'failed', message: refusal })
      } finally {
        release()
      }
    } catch (error) {
      const said = stopMessage(error)
      /* not a refusal that can be put into words: logged, and the call fails, as it always did */
      if (said === undefined) {
        console.error(`[library] updating the canvases using ${library.id} failed`, error)
        throw error
      }
      /* nothing committed yet: the call fails whole, its operation undone, as it always did */
      if (!committed) throw error
      report.skipped.push({
        ...named(consumer),
        reason: 'failed',
        message: landed
          ? `the update was applied here, but stopped before its frames were counted: ${said}`
          : `the update stopped here, and nothing was changed on this canvas: ${said}`,
      })
      await notReached(library, waiting.slice(index + 1), report, named, noEditAccess, options)
      break
    }
  }
  if (report.canvases.length) {
    const count = report.canvases.length
    actions.logComponent(
      library.id,
      actor,
      `updated ${count} canvas${count === 1 ? '' : 'es'} to this library’s latest publication`,
    )
    /* the library's own panel counts who is behind: it reads again */
    actions.broadcastLibrary(library, actor)
  }
  return report
}

// A pull follows published dependencies across library boundaries. A token from
// any of them can restyle a frame that places none of their components.
function pullTargets(canvas: Canvas, libraryId: string) {
  const ids = new Set<string>()
  for (const def of waitingLibraryUpdates(canvas)) {
    if (def.source?.canvasId !== libraryId) continue
    const origin = originOf(canvas, def)
    if (!origin) return
    for (const entry of snapshotClosure(origin)) {
      if (store.tokensIfLoaded(entry.canvasId)?.length !== 0) return
      ids.add(entry.id)
    }
  }
  return ids
}

async function loadConsumer(canvas: Canvas, library: Canvas) {
  const targets = store.canvasIfLoaded(canvas.id) === canvas && pullTargets(canvas, library.id)
  if (targets) {
    await loadComponentFrames(canvas, [...targets], 'write')
    // The publication could have gained another dependency during the read.
    const current = store.canvasIfLoaded(canvas.id) === canvas && pullTargets(canvas, library.id)
    if (current && [...current].every((id) => targets.has(id))) return canvas
  }
  return store.load(canvas.id)
}

/** Why the walk stopped, in words fit for the person: a refusal's own message, a fixed one for
 *  a spent work budget; undefined for anything else (an internal failure, never shown). */
function stopMessage(error: unknown): string | undefined {
  if (error instanceof ComponentError || error instanceof LibraryAdoptError || error instanceof RetryLaterError)
    return error.message
  if (error instanceof WorkBudgetError) return 'this update ran out of its work budget; run it again to continue'
  return undefined
}

/** The canvases the walk did not reach, as they stand now: one that no longer uses the library
 *  (or is gone) is left out. */
async function notReached<Consumer extends { canvas_id: string }>(
  library: Canvas,
  rest: Consumer[],
  report: LibraryUpdateReport,
  named: (consumer: Consumer) => Partial<LibrarySkippedConsumer>,
  noEditAccess: (consumer: Consumer) => LibrarySkippedConsumer,
  options: LibraryUpdateOptions,
) {
  const using = new Set((await libraryConsumers(library)).map((consumer) => consumer.canvas_id))
  for (const consumer of rest) {
    if (!using.has(consumer.canvas_id)) continue
    report.skipped.push(
      (await options.canEdit(consumer.canvas_id))
        ? {
            ...named(consumer),
            reason: 'not_reached',
            message: 'not reached: the update stopped at an earlier canvas; nothing was changed here',
          }
        : noEditAccess(consumer),
    )
  }
}
