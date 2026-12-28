import { z } from 'zod'
import type { CanvasRole } from '../canvasRole.ts'
import { json, type RouteTable } from './route.ts'

/* The people on one canvas: who was invited to it, and what each may do there. */

export interface CanvasMember {
  userId: string
  name: string
  email: string
  /** the profile photo's URL when the person uploaded one */
  image?: string
  owner: boolean
  /** what an invited member may do; unset for the owner */
  role?: CanvasRole
}

/** Someone a comment may @mention: a name and a face, never an address. */
export interface CanvasPerson {
  id: string
  name: string
  image?: string
}

const role = z.enum(['view', 'comment', 'edit'], 'role must be view, comment or edit')

export const memberRoutes = {
  'GET /api/canvases/:id/members': { answer: json<CanvasMember[]>() },
  /* for an address with an account; someone already on the canvas gets the new role */
  'POST /api/canvases/:id/members': {
    body: z.object({
      email: z.string('email required').trim().toLowerCase().min(1, 'email required'),
      role: role.nullish().transform((given) => given ?? 'edit'),
    }),
    answer: json<CanvasMember>(),
  },
  'PATCH /api/canvases/:id/members/:userId': {
    body: z.object({ role }),
    answer: json<{ ok: true; role: CanvasRole }>(),
  },
  'DELETE /api/canvases/:id/members/:userId': { answer: json<{ ok: true }>() },
  /* whoever a comment may @mention: the owner, the members and the workspace's members */
  'GET /api/canvases/:id/people': { answer: json<CanvasPerson[]>() },
} satisfies RouteTable
