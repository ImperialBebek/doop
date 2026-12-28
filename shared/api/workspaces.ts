import { z } from 'zod'
import { MAX_SEATS, type BillingInterval, type Plan } from '../billing.ts'
import { APPROVAL_POLICIES, PERSONAL_CANVAS_POLICIES } from '../folders.ts'
import { parseFrameStatuses, FRAME_STATUS_CATEGORIES } from '../frameStatuses.ts'
import {
  LIBRARY_PUBLISH_POLICIES,
  LINK_SHARING_POLICIES,
  type WorkspaceDetail,
  type WorkspaceInvite,
  type WorkspaceMember,
  type WorkspaceSummary,
} from '../types.ts'
import { nameUpTo, orIgnored, readBy } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* Workspaces: the shared, per-seat paid space for a team. Its folders and groups are in
   folders.ts, its component library in components.ts. */

const workspaceName = nameUpTo(80)

/** An admin's settings: any of them at once. */
const settings = z
  .object({
    /** who may publish to its component library */
    libraryPublish: z.enum(LIBRARY_PUBLISH_POLICIES, 'libraryPublish must be everyone or admins').optional(),
    /** may its canvases be shared by link or listed in the gallery. `off` makes every canvas private at once */
    linkSharing: z.enum(LINK_SHARING_POLICIES, 'linkSharing must be allowed or off').optional(),
    /** who may mark frames approved */
    approvals: z.enum(APPROVAL_POLICIES, 'approvals must be editors or approvers').optional(),
    /** may its members keep canvases of their own */
    personalCanvases: z.enum(PERSONAL_CANVAS_POLICIES, 'personalCanvases must be allowed or off').optional(),
    name: orIgnored(workspaceName),
  })
  .refine((change) => Object.values(change).some((value) => value !== undefined), 'name required')

const status = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string(),
  category: z.enum(FRAME_STATUS_CATEGORIES),
})
/** the whole list, or null for the defaults */
const statuses = readBy((sent) => (sent === null ? null : parseFrameStatuses(sent)), z.array(status).nullable())

/* `owner` is not given out: the person who made the workspace keeps it */
const role = z.enum(['member', 'admin'], 'role must be admin or member')
export type GivenRole = z.infer<typeof role>
const EMAIL_RULE = 'a valid email is required'

const SEATS_RULE = `seats must be a whole number from 1 to ${MAX_SEATS}`
const seats = z.number(SEATS_RULE).int(SEATS_RULE).min(1, SEATS_RULE).max(MAX_SEATS, SEATS_RULE)

const summary = json<WorkspaceSummary>()
const done = json<{ ok: true }>()
/** a page of Stripe's to send the browser to */
const hostedPage = json<{ url: string }>()

export const workspaceRoutes = {
  'GET /api/workspaces': { answer: json<{ workspaces: WorkspaceSummary[]; billing: { enabled: boolean } }>() },
  'POST /api/workspaces': { body: z.object({ name: workspaceName }), answer: summary },
  'GET /api/workspaces/:id': { answer: json<WorkspaceDetail>() },
  'PATCH /api/workspaces/:id': {
    body: settings,
    answer: summary,
    failure: 'could not change the workspace’s sharing — try again',
  },
  'PUT /api/workspaces/:id/frame-statuses': { body: z.object({ statuses }), answer: summary },
  /** its canvases go back to their owners */
  'DELETE /api/workspaces/:id': { answer: done, failure: 'could not delete the workspace — try again' },

  /** someone with an account is a member at once; any other address waits, and was `emailed` when
   *  this server sends mail */
  'POST /api/workspaces/:id/members': {
    body: z.object({
      email: z.string(EMAIL_RULE).trim().toLowerCase().includes('@', EMAIL_RULE),
      role: role.default('member').catch('member'),
    }),
    answer: json<{ member: WorkspaceMember } | { invite: WorkspaceInvite; emailed: boolean }>(),
  },
  'PATCH /api/workspaces/:id/members/:userId': {
    body: z.object({ role }),
    answer: done,
    failure: 'could not change the role — try again',
  },
  /** take someone out, or leave */
  'DELETE /api/workspaces/:id/members/:userId': { answer: done, failure: 'could not remove the member' },
  'DELETE /api/workspaces/:id/invites/:inviteId': { answer: done },

  'GET /api/billing/plans': {
    /** `intervals`: those the server holds a Stripe price for */
    answer: json<{ enabled: boolean; plans: readonly Plan[]; intervals: BillingInterval[] }>(),
  },
  'POST /api/workspaces/:id/billing/checkout': {
    /** `seats`: how many to pay for, those chosen before without it. The bill never counts fewer than the members */
    body: z.object({ interval: z.enum(['month', 'year'], 'interval must be month or year'), seats: seats.optional() }),
    answer: hostedPage,
  },
  'PUT /api/workspaces/:id/billing/seats': { body: z.object({ seats }), answer: summary },
  'POST /api/workspaces/:id/billing/portal': { answer: hostedPage },
  /** back from checkout: read the subscription now rather than wait for Stripe to send it */
  'POST /api/workspaces/:id/billing/sync': {
    body: z.object({ sessionId: orIgnored(z.string()) }),
    answer: summary,
  },
} satisfies RouteTable
