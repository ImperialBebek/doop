import { eq } from 'drizzle-orm'
import { referenceChange, type ReferenceChange, type PropertyPatch } from '../../../shared/componentPropertyCommand.ts'
import type { FrameMap } from '../../../shared/frameMap.ts'
import type { SourceHtml } from '../../../shared/frameHtml.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { fileFrame, isFrameStreaming } from '../actions.ts'
import { planHtmlChange, priorState } from '../actions/versions.ts'
import { sameDefinitions } from '../actor/actorRender.ts'
import { loadFrameHtml } from '../../db/frameHtmlRows.ts'
import { appendFrameVersion, frameWriteBusy } from '../../db/persist.ts'
import { frames } from '../../db/schema.ts'
import { commitServerPropertyEdit } from '../../db/writes/componentTransaction.ts'
import { outlineColumns, writeOutlined } from '../../db/writes/frameOutline.ts'
import { syncAssetRefs } from '../../db/writes/frameRow.ts'
import { versionCanvas } from '../../db/writes/versionQueue.ts'
import { editedByMap, editedView } from './frameChange/editProperty.ts'
import { jobOutput, laneOf, type Lane } from './frameChange/run.ts'
import { htmlLoaded } from './frameHtml.ts'
import { currentFrameMap, keepFrameMap, mapAtHand } from './frameMaps.ts'
import { WORKER_THRESHOLD } from './frameThread.ts'
import { detached, keep, stand, transaction } from '../../db/writes/journal.ts'
import { holdPropertyCommit, pendingPropertyCommit } from './propertyCommit.ts'
import { store } from '../store.ts'
import { keepOutline, outlineIn } from './storedText.ts'

interface PatchedView {
  view: string
  map?: FrameMap
}

/** The frame with the edit in it: from its map where that tells, or else from its whole HTML, on a worker once that is
 *  large. Undefined when the live frame is not what the edit was made on. */
async function patchedView(
  html: string,
  patch: PropertyPatch,
  map: FrameMap | undefined,
  lane: Lane,
): Promise<PatchedView | undefined> {
  if ('view' in patch) return html === patch.view.before ? { view: patch.view.after } : undefined
  const moved = map && editedByMap(patch, map)
  if (moved?.source === patch.source) return { view: moved.view, map: moved }
  const { canvasId, frameId, references, required } = patch
  const change = { canvasId, frameId, references, required }
  const view =
    html.length < WORKER_THRESHOLD
      ? editedView(html, change)
      : (await jobOutput(canvasId, 'showProperty', { html, patch: change }, lane)).view
  return view === undefined ? undefined : { view }
}

export async function writeServerProperty(frame: Frame, input: unknown, actor: Actor, principal: string) {
  const { canvasId, id: frameId, updatedAt: version } = frame
  if (!htmlLoaded(frame)) return { kind: 'pending' } as const
  const html = frame.html
  const components = [...store.getComponents(canvasId)]
  /* just after a write its map can be of HTML that is no longer in memory: the worker reads the frame then */
  const standing = mapAtHand(frame) ? currentFrameMap(frame, components) : undefined
  const lane = laneOf(actor)
  const source = (await loadFrameHtml([frameId])).get(frameId) as SourceHtml | undefined
  if (source === undefined) return { kind: 'pending' } as const
  const busy = () =>
    frameWriteBusy(frameId) ||
    !!versionCanvas(frameId) ||
    isFrameStreaming(frameId) ||
    !!pendingPropertyCommit(canvasId)
  const isCurrent = () =>
    !busy() &&
    store.getFrame(frameId) === frame &&
    frame.updatedAt === version &&
    htmlLoaded(frame) &&
    frame.html === html &&
    sameDefinitions(store.getComponents(canvasId), components)
  let release: (() => void) | undefined
  const beforeCommit = () => {
    release = holdPropertyCommit(canvasId)
  }
  const unsupported = new Error('The live instance does not match its stored reference.')
  let reference: ReferenceChange | undefined
  let publish: (() => void) | undefined
  let patched: PatchedView | undefined
  const beforeLocks = async (patch: PropertyPatch) => {
    patched = await patchedView(html, patch, standing, lane)
  }
  try {
    const result = await commitServerPropertyEdit(
      {
        canvasId,
        frameId,
        source,
        version,
        principal,
        components,
        lane,
        length: html.length,
        busy,
        isCurrent,
        beforeLocks,
        beforeCommit,
      },
      input,
      async (tx, patch) => {
        if (!patched || patched.view === html) throw unsupported
        const { view, map } = patched
        const fieldsNow = () => store.fieldsAfter(frame, { html: view }, actor.name)!
        const { updatedAt, updatedBy, approval = null } = fieldsNow()
        const history = planHtmlChange({ ...priorState(frame), html: source }, actor, 'tweak')
        const outline = outlineIn(patch.source, components)
        const write = tx
          .update(frames)
          .set({
            html: patch.source,
            updatedAt,
            updatedBy,
            approval,
            ...outlineColumns(outline, updatedAt),
          })
          .where(eq(frames.id, frameId))
          .returning({ id: frames.id })
        await writeOutlined(tx, write, outline)
        if (history.version) await appendFrameVersion(history.version, tx)
        await syncAssetRefs(frame, view, tx)
        reference = referenceChange(patch)
        publish = () => {
          stand()
          history.publish()
          /* a change of others that was refused while this was stored stays taken back */
          const fields = { ...fieldsNow(), updatedAt }
          fileFrame({ fields, html: view }, { actor, kind: 'write', property: true, stored: true })
          keepFrameMap(frame, map)
          keepOutline(frame, outline)
        }
        return updatedAt
      },
    )
    // Neither a duplicate receipt nor a rolled-back transaction publishes.
    // A later HTTP failure cannot roll back a commit the database already owns.
    release?.()
    release = undefined
    /* the frame has the edit, by now or since an earlier try: so whoever asked is told, whatever others lose */
    if (result.kind === 'committed') keep()
    if (result.kind === 'committed' && publish) {
      await detached(() => transaction(async () => publish!()))
      return { ...result, reference }
    }
    return result
  } catch (error) {
    if (error === unsupported) return { kind: 'unsupported', reason: unsupported.message } as const
    throw error
  } finally {
    release?.()
  }
}
