import { z } from 'zod'
import { MAX_ELEMENT_SELECTOR_CHARS } from '../elementIds.ts'
import type { ElementComment } from '../types.ts'
import { orIgnored, trimmed, worded } from './fields.ts'
import { json, type RouteTable } from './route.ts'

const comment = {
  text: trimmed,
  /** the people picked from the @ list, for a name several of them share */
  mentions: orIgnored(z.array(z.string())),
}

/** What a comment on a frame is on: the element, by its path in the live document or the
 *  `data-doop-id` it already carries. With neither it is on the frame as a whole. */
const onFrame = {
  selector: orIgnored(z.string()),
  elementId: orIgnored(z.string()),
  /** an excerpt of the element's HTML */
  snippet: orIgnored(z.string()),
  /** the element's top-left when the comment was placed (shared/comments.ts) */
  elementOrigin: orIgnored(z.object({ x: z.number(), y: z.number() })),
}

/** Where the pin was put: design px on a frame, world px on a page. */
const point = { x: z.number('x and y must be numbers'), y: z.number('x and y must be numbers') }

export const commentRoutes = {
  /** the element gets a `data-doop-id` if it has none */
  'POST /api/frames/:id/comments': {
    body: z.object({ ...comment, ...onFrame, x: orIgnored(z.number()), y: orIgnored(z.number()) }),
    answer: json<ElementComment>(),
  },
  /** the stable id of the element a selector names, stamped into the frame if it has none yet: for
   *  a link that outlives edits around it */
  'POST /api/frames/:id/element-id': {
    body: z.object({
      selector: worded('selector required', z.string().trim().min(1).max(MAX_ELEMENT_SELECTOR_CHARS)),
      snippet: onFrame.snippet,
    }),
    answer: json<{ elementId: string; frameUpdatedAt: number }>(),
  },
  /** a comment on a point of a page rather than on an element */
  'POST /api/canvases/:id/comments': {
    body: z.object({ ...comment, pageId: z.string('page not found'), ...point }),
    answer: json<ElementComment>(),
  },
  'POST /api/comments/:id/replies': { body: z.object(comment), answer: json<ElementComment>() },
  /** `editedAt` is the comment's own when the edit was made: a 409 when it has changed since */
  'PATCH /api/comments/:id': {
    body: z.object({ text: worded('empty text', z.string().trim().min(1)), editedAt: z.number().optional() }),
    answer: json<ElementComment>(),
  },
  'POST /api/comments/:id/resolve': { answer: json<ElementComment>() },
  /** where a thread's pin was dropped: on an element, a frame as a whole or the canvas */
  'PATCH /api/comments/:id/anchor': {
    body: z.union(
      [z.object({ frameId: z.string(), ...onFrame, ...point }), z.object({ pageId: z.string(), ...point })],
      'frameId or pageId required, with x and y as numbers',
    ),
    answer: json<ElementComment>(),
  },
  /** hands a comment its agent failed at back to the agent */
  'POST /api/comments/:id/retry': { answer: json<ElementComment>() },
} satisfies RouteTable
