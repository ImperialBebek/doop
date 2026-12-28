import type { SafetyReport } from '../contentSafety.ts'
import { z } from 'zod'
import type { AgentFeedbackKind, AgentFeedbackReport } from '../agentFeedback.ts'
import type { LinkAccess } from '../canvasRole.ts'
import type { InstanceSettings, InstanceSettingsPatch, LoginProviders } from '../instanceSettings.ts'
import type { CanvasMeta } from '../types.ts'
import { orIgnored, readByWrite } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* The instance admins' own routes. Each is an empty 404 for anyone else, so none of them tells
   that it exists. */

interface Account {
  id: string
  name: string
  email: string
}

export interface AdminCanvas extends CanvasMeta {
  linkAccess: LinkAccess
  memberCount: number
  owner?: Account
}

export interface AdminUser extends Account {
  role: string | null
  banned: boolean | null
  createdAt: number
  canvasCount: number
}

export interface AdminAgentFeedback extends AgentFeedbackReport {
  user?: Account
}

export interface AdminAgentFeedbackPage {
  reports: AdminAgentFeedback[]
  counts: Record<AgentFeedbackKind, number>
  hasMore: boolean
}

export interface AdminStats {
  users: number
  canvases: number
  frames: number
  agentFeedback: number
}

/** A workspace as the admin pickers list it. */
export interface AdminWorkspace {
  id: string
  name: string
  memberCount: number
}

/** Admin → Sign-in: the policy, and what it depends on. */
export interface AdminInstanceSettings {
  settings: InstanceSettings
  /** what the environment has set up, read-only here */
  providers: LoginProviders
  /** those a newcomer could be put in */
  workspaces: AdminWorkspace[]
  /** has an admin signed in through SSO yet? (the auto-redirect guard) */
  ssoAdminSignedIn: boolean
}

const instanceSettings = json<AdminInstanceSettings>()

export const adminRoutes = {
  'GET /api/admin/safety-reports': {
    query: z.object({ after: z.string().optional() }),
    answer: json<SafetyReport[]>(),
  },
  'POST /api/admin/safety-reports/:id/resolve': { answer: json<{ ok: true }>() },
  /** the ones changed last, newest first */
  'GET /api/admin/canvases': { answer: json<{ total: number; canvases: AdminCanvas[] }>() },
  'GET /api/admin/stats': { answer: json<AdminStats>() },
  'GET /api/admin/users': { answer: json<AdminUser[]>() },
  /** newest first, a page at a time. `q` searches; `before` is the last report shown, `<at>:<id>` */
  'GET /api/admin/agent-feedback': {
    query: z.object({
      kind: orIgnored(z.enum(['issue', 'feedback'])),
      q: orIgnored(z.string()),
      before: orIgnored(z.string()),
    }),
    answer: json<AdminAgentFeedbackPage>(),
  },
  'GET /api/admin/instance-settings': { answer: instanceSettings },
  /** refused with an `InstanceSettingsRefusal` rather than a text */
  'PATCH /api/admin/instance-settings': { body: readByWrite<InstanceSettingsPatch>(), answer: instanceSettings },
  'GET /api/admin/workspaces': { answer: json<AdminWorkspace[]>() },
  'POST /api/admin/workspaces/:id/members': {
    body: z.object({ userId: z.string().catch(''), role: z.enum(['member', 'admin']).catch('member') }),
    answer: json<{ ok: true }>(),
  },
} satisfies RouteTable
