import type express from 'express'
import { isGuideId } from '../../../shared/guides.ts'
import { canvasPages, framePageId, hasPage, samePages } from '../../../shared/pages.ts'
import { designColors } from '../../../shared/printColors.ts'
import * as actions from '../actions.ts'
import { refuse, routesOn, signedIn } from '../../http/apiRoute.ts'
import { captureFeature } from '../../ops/featureEvents.ts'
import { answeredCopies } from '../frames/frameCopies.ts'
import { checkpoint } from '../../db/writes/journal.ts'
import { loadWholeCanvas } from '../../http/middleware/canvasLoading.ts'
import { canvas } from '../../http/middleware/gates.ts'
import { store } from '../store.ts'
import { writtenFrames } from '../frames/writeOut.ts'

const editor = canvas('edit')

export function mountPageRoutes(app: express.Express): void {
  const on = routesOn(app)

  on('PUT /api/canvases/:id/pages', editor, async ({ canvas, body, actor }) => {
    /* the frames an actor canvas has now, which its rows can be behind on */
    await store.loadPages(canvas.id, [])
    const pages = canvasPages(canvas)
    if (!samePages(body.expectedPages, pages))
      return refuse(409, { error: 'Pages changed since you opened them. Please try again.', pages })
    if (canvas.frames.some((frame) => !body.pages.some((page) => page.id === framePageId(canvas, frame))))
      return refuse(400, 'Move the frames to another page before deleting this page.')
    return actions.setCanvasPages(canvas.id, body.pages, actor)
  })

  on('PUT /api/canvases/:id/pages/:pageId/background', editor, ({ canvas, params, body, actor, user }) => {
    const pages = actions.setPageBackground(canvas.id, params.pageId, body.color, actor)
    if (!pages) return refuse(404, 'page not found')
    captureFeature(user.id, 'page_background_changed', 'ui', { canvas_id: canvas.id, cleared: !body.color })
    return pages
  })

  on('PUT /api/canvases/:id/pages/:pageId/flow-start', editor, ({ canvas, params, body, actor, user }) => {
    if (!hasPage(canvas, params.pageId)) return refuse(404, 'page not found')
    const { frameId } = body
    const frame = canvas.frames.find((candidate) => candidate.id === frameId)
    if (frameId !== null && !frame) return refuse(400, `no frame ${frameId} on this canvas`)
    if (frame && framePageId(canvas, frame) !== params.pageId)
      return refuse(400, 'the start frame must be on the same page')
    const pages = actions.setFlowStart(canvas.id, params.pageId, frameId, actor)
    if (!pages) return refuse(404, 'page not found')
    captureFeature(user.id, 'prototype_start_set', 'ui', { canvas_id: canvas.id, cleared: frameId === null })
    return pages
  })

  on('POST /api/canvases/:id/pages/:pageId/duplicate', editor, async ({ canvas, params, body, actor }) => {
    if (!hasPage(canvas, params.pageId)) return refuse(404, 'page not found')
    const copy = await actions.duplicatePage(canvas.id, params.pageId, actor)
    if (!copy) return refuse(404, 'page not found')
    const { page, pages, frames } = copy
    if (body.pagesOnDemand) return { page, pages, frames: answeredCopies(frames) }
    /* a tab on an older bundle redoes the copy from this answer: it needs every frame's HTML. The copy is
       stored by now, so the room hears of it whatever comes of reading that */
    await checkpoint()
    await store.loadPages(canvas.id, [page.id])
    const written = await writtenFrames(canvas.id, () => frames)
    return { page, pages, frames: frames.map(written.whole) }
  })

  on('PUT /api/canvases/:id/guides/:guideId', editor, ({ canvas, params, body, actor }) => {
    const { axis, at, pageId } = body
    if (!isGuideId(params.guideId)) return refuse(400, 'A guide id is 1–40 letters, digits, dashes or underscores.')
    if (!hasPage(canvas, pageId)) return refuse(400, 'page not found')
    const guide = actions.setGuide(canvas.id, { id: params.guideId, pageId, axis, at }, actor)
    return guide ?? refuse(404, 'canvas not found')
  })

  on('DELETE /api/canvases/:id/guides/:guideId', editor, ({ canvas, params, actor }) => {
    actions.deleteGuide(canvas.id, params.guideId, actor)
    return { ok: true }
  })

  on('GET /api/print/profiles', signedIn, async () => {
    const { printProfiles } = await import('../../render/cmykProfile.ts')
    return { profiles: printProfiles().map(({ id, name, condition }) => ({ id, name, condition })) }
  })

  on('PUT /api/canvases/:id/print-colors', editor, ({ canvas, body, actor }) => ({
    printColors: actions.setPrintColors(canvas.id, body.colors, actor) ?? [],
  }))

  on('GET /api/canvases/:id/print-colors', canvas('view', loadWholeCanvas), async ({ canvas, query }) => {
    const ids = query.frames?.split(',') ?? []
    const frames = canvas.frames.filter((frame) => ids.includes(frame.id))
    const { composedHtml } = await import('../frames/frameCompose.ts')
    const text = frames.map((frame) => composedHtml(canvas.id, frame.html ?? '')).join('\n')
    return { colors: designColors(text), printColors: canvas.printColors ?? [] }
  })
}
