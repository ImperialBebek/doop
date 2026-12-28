import { z } from 'zod'
import type { HtmlEdit } from '../compactSave.ts'
import { MAX_ELEMENT_SELECTOR_CHARS } from '../elementIds.ts'
import { MAX_STACK_WRITES } from '../frameStack.ts'
import type { Frame, FrameVersion, FrameVersionInfo } from '../types.ts'
import { actor, anyText, finiteNumber, flag, frameVersion, orDefault, orIgnored, worded } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/** What a frame is made or edited with. */
const fields = {
  name: z.string(),
  pageId: z.string(),
  x: finiteNumber,
  y: finiteNumber,
  width: finiteNumber,
  height: finiteNumber,
  html: z.string(),
  /** the stacking order the Layers panel sets */
  z: finiteNumber,
}

/** Hidden and locked are on for a literal `true` alone, whatever else is sent. */
const onlyTrue = z.preprocess((sent: boolean | undefined) => sent === true, z.boolean().default(false))

/** A new frame: `hidden`, `locked` and `z` let undo bring a deleted frame back as it was. */
const newFrame = z.object({
  name: orDefault(fields.name),
  pageId: fields.pageId.optional(),
  x: orDefault(fields.x),
  y: orDefault(fields.y),
  width: orDefault(fields.width),
  height: orDefault(fields.height),
  html: orDefault(fields.html),
  z: orDefault(fields.z),
  rotation: orDefault(finiteNumber),
  hidden: onlyTrue,
  locked: onlyTrue,
  actor,
})

/** A switch an edit may leave alone: `read` says what turns it on. */
const switched = (read: (sent: unknown) => boolean) =>
  z.preprocess((sent: boolean | undefined) => (sent === undefined ? sent : read(sent)), z.boolean().optional())

/** An edit of a frame: only the fields it sends change, and null is no value for any of them
 *  but `rotation`, where it straightens. */
const framePatch = z.object({
  ...z.object(fields).partial().shape,
  rotation: finiteNumber.nullable().optional(),
  hidden: switched((sent) => sent === true),
  locked: switched(Boolean),
  /** `html` has references in it for what the frame already shows (shared/compactSave.ts) */
  compact: z.object({ length: z.number().int().nonnegative(), checksum: z.number().int().nonnegative() }).optional(),
  /** the id the edit was first sent to the canvas's actor under, when its answer was lost */
  requestId: orIgnored(z.string()),
  expectedUpdatedAt: frameVersion.optional(),
  actor,
})

/** One text of a frame, saved by itself as someone types it. */
const elementSave = z
  .object({
    /** what the element says now, its own tag included */
    html: z.string().min(1).optional(),
    /** what it said before, as far as the editor knows; nothing is written over anything else */
    was: z.string().optional(),
    /** where to give the element its id, if nothing carries it yet: its place in the HTML this editor read
     *  at `version`, which it alone has changed since */
    at: z.object({ selector: z.string().min(1).max(MAX_ELEMENT_SELECTOR_CHARS), version: frameVersion }).optional(),
    actor,
  })
  .refine(({ html, at }) => html !== undefined || !!at, 'html: required')

export const frameRoutes = {
  'POST /api/canvases/:id/frames': { body: newFrame, answer: json<Frame>() },
  /** several frames' stacking order at once, all of them or none */
  'PUT /api/canvases/:id/stack': {
    body: z.object({
      frames: worded(
        'frames must be a list of { id, z }',
        z
          .array(z.object({ id: z.string(), z: z.number() }))
          .min(1)
          .max(MAX_STACK_WRITES),
      ),
    }),
    answer: json<Frame[]>(),
  },
  /** answers an edit sent `compact` with what the server changed in its HTML, not the HTML */
  'PATCH /api/frames/:id': {
    body: framePatch,
    answer: json<Frame | (Omit<Frame, 'html'> & { htmlEdit: HtmlEdit })>(),
  },
  /** the element that carries this `data-doop-id`, and nothing around it (shared/elementEdit.ts). A 409 when it is
   *  gone or says something else than `was`, or when the frame has changed since `at` */
  'PATCH /api/frames/:id/elements/:elementId': { body: elementSave, answer: json<Omit<Frame, 'html'>>() },
  /** a frame's status: `statusId` names one of its canvas's (shared/frameStatuses.ts), `status`
   *  is what clients from before there were several send */
  'PUT /api/frames/:id/approval': {
    body: z.object({
      statusId: orIgnored(z.string()),
      status: orIgnored(z.enum(['ready_for_dev', 'draft'])),
      expectedUpdatedAt: z.number('expectedUpdatedAt is required to set the reviewed version’s status'),
    }),
    answer: json<Frame>(),
  },
  'POST /api/frames/:id/append': {
    body: z.object({ html_chunk: anyText, start: flag, done: flag }),
    answer: json<{ ok: true; htmlBytes: number }>(),
  },
  'DELETE /api/frames/:id': {
    body: z.object({ expectedUpdatedAt: frameVersion.optional(), actor }),
    answer: json<{ ok: true }>(),
  },
  /** the states a frame had before later edits replaced them, newest first and without HTML */
  'GET /api/frames/:id/versions': { answer: json<FrameVersionInfo[]>() },
  'GET /api/frames/:id/versions/:versionId': { answer: json<FrameVersion>() },
  /** `replaced` is the complete state the restore swapped out: the undo copy */
  'POST /api/frames/:id/versions/:versionId/restore': {
    body: z.object({ actor }),
    answer: json<{ frame: Frame; replaced: Pick<Frame, 'html' | 'width' | 'height'>; replacedByAgent: boolean }>(),
  },
} satisfies RouteTable
