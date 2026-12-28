import { renderNotices } from '../components/componentRenderReports.ts'
import { needsWaking, wakingHtml, placeheldHtml, type ReadIds, type WakeReport } from '../../../shared/frameWake.ts'
import { runOperation } from '../workBudget.ts'
import type { ComponentDef } from '../../../shared/components.ts'
/* through the server's entry to the engine, which puts the work budget in front of its parses */
import '../components/componentEngine.ts'

/**
 * A frame at rest and a frame awake, on the server. The two forms and how each is made
 * are shared/frameRest.ts (rendered → at rest) and shared/frameWake.ts (at rest →
 * rendered), which a canvas actor runs too; this is the server's entry to them.
 */

export { definitionSerial, forgetKeptReferences, restingHtml } from '../../../shared/frameRest.ts'
export {
  needsWaking,
  placeheldHtml,
  readsKeptRevisions,
  wakingHtml,
  type ReadIds,
  type WakeReport,
} from '../../../shared/frameWake.ts'

/** A stored frame read with its own parse budget, on either server thread. */
export function wakeFrame(
  canvasId: string,
  frameId: string,
  stored: string,
  defs: readonly ComponentDef[],
  report?: WakeReport,
  ids?: ReadIds,
  actor?: boolean,
): string {
  if (!needsWaking(stored, defs)) return stored
  const notify = renderNotices(canvasId, frameId, actor)
  const where = `canvas ${canvasId} frame ${frameId}`
  try {
    return runOperation(`read frame ${frameId}`, canvasId, () => wakingHtml(stored, defs, where, report, notify, ids))
  } catch (error) {
    notify(where, { kind: 'failed', error })
    try {
      return runOperation(`read frame ${frameId} as placeholders`, canvasId, () => placeheldHtml(stored, where, notify))
    } catch (again) {
      notify(where, { kind: 'unreadable', error: again })
      return stored
    }
  }
}
