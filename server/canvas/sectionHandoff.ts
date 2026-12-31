import { isDeepStrictEqual } from 'node:util'
import type { z } from 'zod'
import { wireComponent } from '../../shared/components.ts'
import { canvasPages, pageFrames } from '../../shared/pages.ts'
import { sectionContents } from '../../shared/sectionGeometry.ts'
import { sectionHandoff, sectionHandoffRevision, type SectionHandoff } from '../../shared/sectionHandoff.ts'
import type { Actor, Canvas, CanvasPageInfo, CanvasSection, Frame } from '../../shared/types.ts'
import { canApproveCanvas } from '../workspaces/access.ts'
import * as actions from './actions.ts'
import { appliedRevision } from './actor/actorWriters.ts'
import { backendFor } from './canvasBackend.ts'
import { chunksBySize, chunksOf } from '../lib/chunks.ts'
import { resourcesOf } from './frames/frameCompose.ts'
import { carriesHtml, htmlKey } from './frames/frameHtml.ts'
import { documentSize, frameSnapshots, readBatchChars } from './frames/frameSnapshot.ts'
import { framePool, TURN_TIMEOUT_MS } from './frames/frameThread.ts'
import { RetryLaterError } from '../lib/retryLater.ts'
import type reviewDesigns from './sectionHandoffWorker.ts'
import { sectionDisplayName, type handoffEdit } from '../../shared/sectionSchemas.ts'
import { queuePageWrite } from './canvasCopies.ts'
import { nextHandoffRevision } from './pageSections.ts'
import { store } from './store.ts'

const pool = framePool<Parameters<typeof reviewDesigns>[0], ReturnType<typeof reviewDesigns>>(
  new URL('./sectionHandoffWorker.ts', import.meta.url),
)

function target(canvas: Canvas, pageId: string, sectionId: string) {
  const page = canvasPages(canvas).find((p) => p.id === pageId)
  const section = page?.sections?.find((s) => s.id === sectionId)
  if (page && section) return { page, section, frames: pageFrames(canvas, pageId) }
}

async function prepareDesigns(canvas: Canvas, members: Frame[]) {
  const { tokens, themes, components } = resourcesOf(canvas)
  const resources = {
    tokens: structuredClone(tokens),
    themes: themes.slice(),
    components: components.map(wireComponent),
  }
  const capture = frameSnapshots()
  const entries = members.map((frame) => ({ key: htmlKey(frame), input: capture(frame) }))
  const signal = AbortSignal.timeout(TURN_TIMEOUT_MS)
  const designs = new Map<symbol, string>()
  for (const batch of chunksBySize(entries, (entry) => documentSize(entry.input), readBatchChars)) {
    const documents = batch.map((entry) => entry.input)
    const hashes = await pool.run({ canvasId: canvas.id, documents, resources }, { signal })
    for (const [i, entry] of batch.entries()) designs.set(entry.key, hashes[i]!)
  }
  return { resources, designs }
}

type Review = {
  page: CanvasPageInfo
  section: CanvasSection
  review: ReturnType<typeof sectionHandoff>
  streaming: boolean
}

export async function withSectionReview<T>(
  canvas: Canvas,
  pageId: string,
  sectionId: string,
  work: (current?: Review) => T,
) {
  const release = store.hold(canvas.id, { pages: [pageId], frames: [] })
  try {
    await store.loadPages(canvas.id, [pageId])
    const start = target(canvas, pageId, sectionId)
    if (!start) return work()
    const members = sectionContents(start.section, start.page.sections ?? [], start.frames).frames
    const revision = appliedRevision(canvas.id)
    const { resources, designs } = await prepareDesigns(canvas, members)
    const retry = () => new RetryLaterError('The section changed while loading. Review it again.')

    // Streams can outlive this server. The actor accepts at most 1,000 frame IDs per read.
    const durableStreams = new Set<string>()
    const backend = backendFor(canvas)
    for (const batch of chunksOf(members, 1000)) {
      const read = backend.readStreams(
        canvas.id,
        batch.map((frame) => frame.id),
      )
      if (!read) break
      const stored = await read
      if (stored.revision !== revision || stored.revision !== appliedRevision(canvas.id)) throw retry()
      for (const id of stored.streaming) durableStreams.add(id)
    }

    const current = target(canvas, pageId, sectionId)
    if (!current) return work()
    const { page, section, frames } = current
    const live = resourcesOf(canvas)
    if (!isDeepStrictEqual(resources, { ...live, components: live.components.map(wireComponent) })) throw retry()
    const review = sectionHandoff(page, section, frames, (frame) => {
      const hash = carriesHtml(frame) && designs.get(htmlKey(frame))
      if (!hash) throw retry()
      return hash
    })
    const streaming = review.frames.some((frame) => durableStreams.has(frame.id) || actions.isFrameStreaming(frame.id))
    return work({ page, section, review, streaming })
  } finally {
    release()
  }
}

type Result =
  | { ok: true; handoff: SectionHandoff | null; revision: number }
  | { ok: false; status: number; error: string }

export function setSectionHandoff(
  canvas: Canvas,
  pageId: string,
  sectionId: string,
  { status, expectedVersion, note }: z.output<typeof handoffEdit>,
  user: { id: string; name: string },
  actor: Actor,
): Promise<Result> {
  return queuePageWrite<Result>(canvas.id, async () => {
    if (!(await canApproveCanvas(user.id, canvas))) {
      return { ok: false, status: 403, error: 'Only approvers can change a section handoff here.' }
    }
    if (actor.kind === 'agent' && !sectionDisplayName.safeParse(actor.name).success) {
      return { ok: false, status: 400, error: 'Use a valid agent display name of up to 100 characters.' }
    }
    return withSectionReview<Result>(canvas, pageId, sectionId, (current) => {
      if (!current) return { ok: false, status: 404, error: 'Section not found.' }
      const { review, page, section, streaming } = current
      if (expectedVersion !== review.version) {
        return { ok: false, status: 409, error: 'The section changed. Review it again before updating the handoff.' }
      }
      if (status && !review.frames.length)
        return { ok: false, status: 400, error: 'An empty section cannot be signed off.' }
      if (status && streaming) return { ok: false, status: 409, error: 'Wait for all screens to finish saving.' }
      const previous = sectionHandoffRevision(page, sectionId)
      if (!status && !review.record) return { ok: true, handoff: null, revision: previous }
      const revision = nextHandoffRevision(previous)
      const handoff = status
        ? {
            sectionId,
            status,
            snapshot: review.snapshot,
            approvedAt: revision,
            approvedBy: user.name,
            approvedByUserId: user.id,
            ...(actor.kind === 'agent' ? { approvedVia: actor.name } : {}),
            ...(note ? { note } : {}),
          }
        : null
      actions.saveSectionHandoff(canvas.id, page, section, handoff, revision, actor)
      return { ok: true, handoff, revision }
    })
  })
}
