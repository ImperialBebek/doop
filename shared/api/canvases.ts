import { z } from 'zod'
import type { activeAgentTasks } from '../agentActivity.ts'
import { LINK_ACCESS_LEVELS, type CanvasRole } from '../canvasRole.ts'
import type { FrameStatus } from '../frameStatuses.ts'
import { frameViewLimit, type FrameViewPage } from '../frameViews.ts'
import {
  COMMUNITY_CATEGORIES,
  MAX_LISTING_DESCRIPTION,
  type ActivityItem,
  type CanvasMeta,
  type ClientCanvas,
  type WireCanvas,
} from '../types.ts'
import { actor, anyText, orIgnored, worded } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* Canvases as a whole: listing, opening, sharing and filing them. What is on one is in the files
   beside this. */

/** A canvas on the dashboard. */
type ListedCanvas = CanvasMeta & {
  /** what its agents are doing now, for the phone apps */
  activeTasks: ReturnType<typeof activeAgentTasks>
}

/** A line of activity from one of a person's canvases. */
type HomeActivity = ActivityItem & { canvasId: string; canvasName: string }

/** A way onto the actor that keeps a canvas's frames, for one browser and a short time. */
interface ActorTicket {
  websocketUrl: string
  /** what it lets this person do: any role reads, only `edit` writes */
  role: CanvasRole
}

/** `frameId` once for each frame, those to answer first at the front. */
const frameViewQuery = worded(
  `Supply up to ${frameViewLimit} distinct frameId values and a valid mode and version.`,
  z.strictObject({
    frameId: z.preprocess(
      (sent: string | readonly string[]) => [sent].flat(),
      z
        .array(z.string().min(1).max(128))
        .min(1)
        .max(frameViewLimit)
        .refine((ids) => new Set(ids).size === ids.length),
    ),
    mode: z.enum(['composed', 'source']).default('composed'),
    renderer: z.enum(['worker', 'server']).optional(),
    version: z
      .string()
      .regex(/^[1-9]\d{0,8}$/)
      .default('1')
      .transform(Number),
  }),
)

const idOrNull = (text: string) => z.string(text).nullable()
const done = json<{ ok: true }>()

export const canvasRoutes = {
  'GET /api/canvases': { answer: json<ListedCanvas[]>() },
  /** in the folder named, else the workspace named, else where the caller's new canvases go */
  'POST /api/canvases': {
    body: z.object({
      name: anyText.optional(),
      workspaceId: orIgnored(z.string()),
      folderId: orIgnored(z.string()),
    }),
    answer: json<ClientCanvas>(),
  },
  'GET /api/canvases/:id': { answer: json<ClientCanvas>() },
  'PATCH /api/canvases/:id': {
    body: z.object({
      name: orIgnored(z.string().trim()),
      /** what the share link grants: the owner's alone to say */
      linkAccess: z.enum(LINK_ACCESS_LEVELS, 'linkAccess must be "none", "view", "comment" or "edit"').optional(),
      actor,
    }),
    answer: done,
  },
  /** its owner's, or an admin's of its workspace */
  'DELETE /api/canvases/:id': { answer: done },
  /** a copy beside it where the caller may add one, else where their new canvases go. Only a few small
   *  frames are answered with their HTML: the others are read when the copy is opened */
  'POST /api/canvases/:id/duplicate': { answer: json<WireCanvas>(), failure: 'could not duplicate canvas' },
  /** take over a canvas nobody owns */
  'POST /api/canvases/:id/claim': { answer: done },

  /** into a workspace the caller is in, or back to its owner's personal space */
  'PUT /api/canvases/:id/workspace': {
    body: z.object({ workspaceId: idOrNull('workspaceId must be a workspace id or null') }),
    answer: done,
  },
  /** into a folder of its workspace, or on the workspace's top level */
  'PUT /api/canvases/:id/folder': {
    body: z.object({ folderId: idOrNull('folderId must be a folder id or null') }),
    answer: done,
  },
  /** "Set as thumbnail": the frame dashboards preview it by; null goes back to choosing one
   *  (shared/canvasPreview.ts) */
  'PUT /api/canvases/:id/thumbnail': {
    body: z.object({ frameId: idOrNull('frameId must be a frame id or null'), actor }),
    answer: json<{ thumbnailFrameId: string | null }>(),
  },
  /** list it in the community gallery, or say something else of it there */
  'PUT /api/canvases/:id/publish': {
    body: z.object({
      category: z.enum(COMMUNITY_CATEGORIES, 'category must be one of the gallery shelves'),
      description: z
        .string('description must be text')
        .trim()
        .max(MAX_LISTING_DESCRIPTION, `description must be ${MAX_LISTING_DESCRIPTION} characters or fewer`)
        .default(''),
    }),
    answer: json<Pick<ClientCanvas, 'publishedAt' | 'description' | 'category'>>(),
  },
  'DELETE /api/canvases/:id/publish': { answer: done },

  /** the frames named and no others, in that order, as many as fit one answer: ask again for the rest */
  'GET /api/canvases/:id/frame-views': { query: frameViewQuery, answer: json<FrameViewPage>() },
  'GET /api/canvases/:id/frame-statuses': { answer: json<{ statuses: FrameStatus[] }>() },
  /** for a canvas on an actor: `frameId` is the frame about to be edited, `read` a socket that only reads */
  'GET /api/canvases/:id/actor': {
    query: z.object({
      clientId: orIgnored(z.string()),
      tab: orIgnored(z.string()),
      frameId: orIgnored(z.string()),
      read: orIgnored(z.literal('1')),
    }),
    answer: json<ActorTicket>(),
  },
  /** its newest lines; the ones that follow reach the room as they happen */
  'GET /api/canvases/:id/activity': { answer: json<ActivityItem[]>() },
  /** the newest lines of all the caller's canvases */
  'GET /api/home/activity': { answer: json<HomeActivity[]>() },
  /** which of these canvases an agent is at work on, for desktop tabs in the background */
  'POST /api/desktop/working-canvases': {
    body: z.object({ canvasIds: worded('Expected up to 100 canvas IDs', z.array(z.string()).max(100)) }),
    answer: json<string[]>(),
  },
} satisfies RouteTable
