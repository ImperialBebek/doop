import { nanoid } from 'nanoid'
import { stackOf } from '../../shared/frameStack.ts'
import { MAX_GUIDES } from '../../shared/guides.ts'
import { canvasPages, copyPageName, pageFrames } from '../../shared/pages.ts'
import type { Canvas, CanvasGuide, CanvasPageInfo, Frame } from '../../shared/types.ts'
import * as persist from '../db/persist.ts'
import { keep, requireBoundary, stand } from '../db/writes/journal.ts'
import { requireFeeder } from './actor/actorWriters.ts'
import { backendFor, placeCanvas } from './canvasBackend.ts'
import { GuideLimitError } from './canvasSettings.ts'
import { componentLinksFollowing, componentsWithoutImports, copyFrames, copySources } from './frames/frameCopies.ts'
import { rememberFields } from './ownChange.ts'
import { MAX_PAGES, NO_PAGES, PageLimitError, store } from './store.ts'

export type PageCopy = {
  source: CanvasPageInfo
  page: CanvasPageInfo
  pages: CanvasPageInfo[]
  frames: Frame[]
  guides: CanvasGuide[]
}

export type PageCopyPlan = {
  source: CanvasPageInfo
  page: CanvasPageInfo
  frameIds: Map<string, string>
  guides: CanvasGuide[]
}

const names = (pages: CanvasPageInfo[]) => pages.map((page) => page.name)

/**
 * The caller must authorize the destination. Copies omit sharing settings and collaborators. Community copies
 * also omit demo frames and import identities.
 */
export async function duplicateCanvas(
  id: string,
  ownerId: string,
  by: string,
  options: { name?: string; community?: boolean; workspaceId?: string; folderId?: string } = {},
): Promise<Canvas | undefined> {
  const source = await store.loadPages(id, [])
  if (!source) return undefined
  await store.revisions.load(id)
  const copying = await sourcesOf(
    source,
    () => (options.community ? source.frames.filter((frame) => !frame.demo) : source.frames),
    (ids) => backendFor(source).readStored(id, ids),
  )
  const now = Date.now()
  const canvasId = nanoid(10)
  const frameIds = new Map(copying.frames.map((frame) => [frame.id, nanoid(10)]))
  const guidelines = source.guidelines?.map((doc) => ({ ...doc, updatedAt: now, updatedBy: by }))
  const tokens = source.tokens?.map((token) => ({ ...token, updatedAt: now, updatedBy: by }))
  const guides = source.guides?.flatMap((guide) => {
    if (guide.frameId === undefined) return [{ ...guide }]
    const mapped = frameIds.get(guide.frameId)
    return mapped ? [{ ...guide, frameId: mapped }] : []
  })
  const canvas: Canvas = {
    id: canvasId,
    name: options.name ?? `${source.name} copy`,
    ownerId,
    createdAt: now,
    updatedAt: now,
    frames: [],
    pages: canvasPages(source).map(
      ({ startFrameId, sectionHandoffs: _records, sectionHandoffRevisions: _revisions, ...page }) => {
        if (options.community) delete page.figmaSource
        if (page.sections) page.sections = page.sections.map((section) => ({ ...section }))
        const start = startFrameId && frameIds.get(startFrameId)
        return start ? { ...page, startFrameId: start } : page
      },
    ),
    ...(guides?.length ? { guides } : {}),
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    ...(options.workspaceId && options.folderId ? { folderId: options.folderId } : {}),
    ...copiedPreview(source, frameIds),
    ...(guidelines?.length ? { guidelines } : {}),
    /* Preserve component IDs so instance markers in the copied frames still resolve. */
    ...(source.components?.length
      ? {
          components: source.components.map((def) => ({
            ...componentLinksFollowing(def, frameIds),
            mainFrameId: def.mainFrameId ? (frameIds.get(def.mainFrameId) ?? null) : null,
            updatedAt: now,
            updatedBy: by,
          })),
        }
      : {}),
    ...(tokens?.length ? { tokens } : {}),
    ...(source.tokenThemes?.length ? { tokenThemes: [...source.tokenThemes] } : {}),
  }
  const { frames, stored } = await copyFrames(copying, {
    ids: frameIds,
    withoutImports: options.community,
    /* All copies share a creation time, so preserve stacking order explicitly. */
    fields: (frame) => ({
      id: frameIds.get(frame.id)!,
      approval: null,
      z: stackOf(frame),
      canvasId,
      createdAt: now,
      updatedAt: now,
      updatedBy: by,
    }),
  })
  canvas.frames = frames
  if (options.community && canvas.components) canvas.components = await componentsWithoutImports(canvas.components)
  const backend = placeCanvas(canvas)
  keep()
  const copied = await persist.saveCanvasCopy(canvas, stored)
  backend.begin(canvas.id, copied)
  store.add(canvas)
  return canvas
}

const pageWrites = new Map<string, Promise<unknown>>()

/** Serialize page copies, section edits and handoffs while the canvas stays in memory. */
export function queuePageWrite<T>(canvasId: string, write: () => Promise<T>): Promise<T> {
  const release = store.hold(canvasId, NO_PAGES)
  const previous = pageWrites.get(canvasId) ?? Promise.resolve()
  const task = previous.then(write, write)
  pageWrites.set(canvasId, task)
  const settled = () => {
    release()
    if (pageWrites.get(canvasId) === task) pageWrites.delete(canvasId)
  }
  void task.then(settled, settled)
  return task
}

export function planPageCopy(canvasId: string, pageId: string, copied?: readonly Frame[]): PageCopyPlan | undefined {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return undefined
  const pages = canvasPages(canvas)
  const source = pages.find((page) => page.id === pageId)
  if (!source) return undefined
  if (pages.length >= MAX_PAGES) throw new PageLimitError()
  const frameIds = new Map((copied ?? pageFrames(canvas, pageId)).map((frame) => [frame.id, nanoid(10)]))
  const start = source.startFrameId && frameIds.get(source.startFrameId)
  const page: CanvasPageInfo = {
    id: nanoid(10),
    name: copyPageName(source.name, names(pages)),
    ...(start ? { startFrameId: start } : {}),
    ...(source.background ? { background: source.background } : {}),
    ...(source.sections ? { sections: source.sections.map((section) => ({ ...section })) } : {}),
  }
  const guides: CanvasGuide[] = (canvas.guides ?? []).flatMap((guide) => {
    if (guide.frameId !== undefined) {
      const mapped = frameIds.get(guide.frameId)
      return mapped ? [{ ...guide, id: nanoid(10), pageId: page.id, frameId: mapped }] : []
    }
    return guide.pageId === pageId ? [{ ...guide, id: nanoid(10), pageId: page.id }] : []
  })
  if ((canvas.guides?.length ?? 0) + guides.length > MAX_GUIDES) throw new GuideLimitError()
  return { source, page, frameIds, guides }
}

/** Actor canvases copy frames in the actor. This path persists the copy before updating memory. */
export async function copyPage(canvasId: string, pageId: string, by: string): Promise<PageCopy | undefined> {
  const canvas = await store.loadPages(canvasId, [pageId])
  if (!canvas) return undefined
  const copying = await sourcesOf(canvas, () => pageFrames(canvas, pageId), undefined, pageId)
  const plan = planPageCopy(canvasId, pageId, copying.frames)
  if (!plan) return undefined
  const { source, page, frameIds, guides } = plan
  const now = Date.now()
  requireFeeder(canvasId, 'copyPage')
  /* Remap links within the page and preserve links to other pages. */
  const { frames, stored } = await copyFrames(copying, {
    ids: frameIds,
    fields: (frame) => ({
      id: frameIds.get(frame.id)!,
      pageId: page.id,
      approval: null,
      z: stackOf(frame),
      createdAt: now,
      updatedAt: now,
      updatedBy: by,
    }),
  })
  if (store.canvasIfLoaded(canvasId) !== canvas) return undefined
  /* Match by ID because a canvas without saved pages recreates its default page on each read. */
  const next = [...canvasPages(canvas)]
  const at = next.findIndex((candidate) => candidate.id === source.id)
  next.splice(at === -1 ? next.length : at + 1, 0, page)
  stand()
  await persist.savePageCopy(
    {
      ...canvas,
      pages: next,
      guides: [...(canvas.guides ?? []), ...guides],
      updatedAt: Math.max(canvas.updatedAt, now),
    },
    frames,
    stored,
  )
  if (store.canvasIfLoaded(canvasId) !== canvas) return undefined
  rememberFields(canvas, ['pages', 'guides', 'updatedAt'])
  const live = slotCopiedPage(canvas, source, page, guides)
  store.addFrames(canvas, frames)
  canvas.updatedAt = Math.max(canvas.updatedAt, now)
  /* Save again because a concurrent commit can queue the old page list behind the copy's write. */
  store.saveCanvasLater(canvas)
  return { source, page, pages: live, frames, guides }
}

function sourcesOf(
  canvas: Canvas,
  select: () => readonly Frame[],
  readStored?: Parameters<typeof copySources>[4],
  fromPageId?: string,
) {
  const backend = backendFor(canvas)
  return copySources(
    canvas.id,
    select,
    (def) => backend.isStored(def),
    () => store.getComponents(canvas.id),
    readStored,
    fromPageId,
  )
}

/** Respect concurrent edits to page names, order and guides. Trim only the copied guides to fit the limit. */
function slotCopiedPage(
  canvas: Canvas,
  source: CanvasPageInfo,
  page: CanvasPageInfo,
  guides: CanvasGuide[],
): CanvasPageInfo[] {
  const live = canvasPages(canvas)
  if (names(live).includes(page.name)) page.name = copyPageName(source.name, names(live))
  const at = live.findIndex((candidate) => candidate.id === source.id)
  const pages = [...live]
  pages.splice(at === -1 ? live.length : at + 1, 0, page)
  canvas.pages = pages
  const room = Math.max(0, MAX_GUIDES - (canvas.guides?.length ?? 0))
  if (guides.length > room) guides.splice(room)
  if (guides.length) canvas.guides = [...(canvas.guides ?? []), ...guides]
  return pages
}

/** The actor supplies copied frames separately. Ignore a replay if the page already exists. */
export function addCopiedPage(
  canvasId: string,
  plan: Pick<PageCopyPlan, 'source' | 'page' | 'guides'>,
): Pick<PageCopy, 'page' | 'pages' | 'guides'> | undefined {
  const canvas = store.getCanvas(canvasId)
  if (!canvas || canvasPages(canvas).some((page) => page.id === plan.page.id)) return undefined
  requireBoundary('addCopiedPage')
  store.remember(canvas, ['pages', 'guides', 'updatedAt'])
  const page = { ...plan.page }
  const guides = [...plan.guides]
  const pages = slotCopiedPage(canvas, plan.source, page, guides)
  canvas.updatedAt = Math.max(canvas.updatedAt, Date.now())
  store.saveCanvasLater(canvas)
  return { page, pages, guides }
}

function copiedPreview(source: Canvas, frameIds: ReadonlyMap<string, string>): Partial<Canvas> {
  const thumbnail = source.thumbnailFrameId && frameIds.get(source.thumbnailFrameId)
  const preview = source.previewFrameId ? frameIds.get(source.previewFrameId) : source.previewFrameId
  return {
    ...(thumbnail ? { thumbnailFrameId: thumbnail } : {}),
    ...(preview !== undefined ? { previewFrameId: preview } : {}),
  }
}
