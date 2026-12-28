import type express from 'express'
import * as actions from '../../canvas/actions.ts'
import type { Frame } from '../../../shared/types.ts'
import { carriesHtml } from '../../canvas/frames/frameHtml.ts'
import { composedFrame } from '../../canvas/frames/frameCompose.ts'
import { COMPOSES_HEADER } from '../../../shared/frameCompose.ts'

/* Frames in REST answers. A client that composes frames itself says so with a header
   (shared/frameCompose.ts) and is answered with their source. Every other one (the
   native apps, a tab on an older bundle, a script) renders exactly the HTML it is
   given, so each frame in its answers carries the composed document: one place, for
   every route that answers with a frame, a list of frames or a canvas. */
export const composeFrames: express.RequestHandler = (req, res, next) => {
  if (req.get(COMPOSES_HEADER)) return next()
  const json = res.json.bind(res)
  res.json = (body?: unknown) => json(withComposedFrames(body))
  next()
}

const FRAME_HOLDERS = ['frame', 'frames', 'canvas'] as const

function isFrameWithHtml(value: object): value is Frame {
  const frame = value as Partial<Frame>
  return typeof frame.id === 'string' && typeof frame.canvasId === 'string' && carriesHtml(value as Frame)
}

/** An answer with every frame in it composed: a frame, a list of frames, or an object
 *  holding them under `frame`, `frames` or `canvas`. The answer itself when it has none. */
function withComposedFrames(body: unknown, depth = 0): unknown {
  if (Array.isArray(body)) {
    const items: unknown[] = body.map((item) => withComposedFrames(item, depth + 1))
    return items.some((item, i) => item !== body[i]) ? items : body
  }
  if (!body || typeof body !== 'object' || depth > 3) return body
  if (isFrameWithHtml(body)) return composedFrame(body, { partial: actions.isFrameStreaming(body.id) })
  let next: Record<string, unknown> | undefined
  for (const key of FRAME_HOLDERS) {
    const held = (body as Record<string, unknown>)[key]
    if (held === undefined) continue
    const composed = withComposedFrames(held, depth + 1)
    if (composed !== held) next = { ...(next ?? (body as Record<string, unknown>)), [key]: composed }
  }
  return next ?? body
}
