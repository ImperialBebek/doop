import { mountModerationRoutes } from './contentSafety.ts'
import express from 'express'
import { refuse, routesOn, signedIn } from '../../http/apiRoute.ts'
import { eq, inArray, count } from 'drizzle-orm'
import { store } from '../../canvas/store.ts'
import { isAdmin } from '../../workspaces/access.ts'
import { db } from '../../db/index.ts'
import * as authSchema from '../../db/authSchema.ts'
import { listAgentFeedback } from '../../agents/agentFeedback.ts'
import { agentFeedback } from '../../db/schema.ts'
import { workspaceActive } from '../../workspaces/workspaceBilling.ts'
import * as workspaces from '../../workspaces/workspaces.ts'
import { addMember } from '../../workspaces/workspaceMembers.ts'
import { loadOidcConfig, loginProvidersConfig } from '../auth.ts'
import { getInstanceSettings, ssoAdminSignedIn, updateInstanceSettings } from '../instanceSettings.ts'
import { isInstanceSettingsPatch } from '../../../shared/instanceSettings.ts'
import { countCanvasesAndFrames, countCanvasesByOwner, readAllCanvases } from '../../canvas/canvasRows.ts'

/**
 * Instance-admin surface, mounted at /api/admin (so already behind the
 * session gate in index.ts). It lists what exists; its few writes are the
 * instance's own settings and support fixes that run the app's own write
 * paths (adding an account to a workspace). The way in to a specific canvas
 * is impersonation — better-auth's own
 * /api/auth/admin/impersonate-user — not a privileged read here. That keeps
 * canAccessCanvas the single answer to "may this user see this canvas",
 * which matters because MCP shares it.
 */
export const adminRouter = express.Router()
const on = routesOn(adminRouter, '/api/admin')

/* 404 rather than 403: a non-admin should not learn the surface exists. */
adminRouter.use((req, res, next) => {
  if (!isAdmin(req.user)) return res.status(404).end()
  next()
})

mountModerationRoutes(adminRouter)

/** The canvases changed last on the instance, newest first, with their owners, from their rows:
 *  the name, last change, frame count and preview of a canvas the server holds from its copy,
 *  which the row follows a moment later. */
on('GET /api/admin/canvases', signedIn, async () => {
  const { total, canvases: rows } = await readAllCanvases(200)
  const canvases = rows
    .map((row) => {
      const held = store.canvasIfLoaded(row.id)
      return held
        ? {
            ...row,
            name: held.name,
            updatedAt: held.updatedAt,
            frameCount: held.frames.length,
            previewFrameId: store.previews.frameOf(held),
          }
        : row
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const ownerIds = [...new Set(canvases.map((c) => c.ownerId).filter((id): id is string => !!id))]
  const owners = ownerIds.length
    ? await db
        .select({ id: authSchema.user.id, name: authSchema.user.name, email: authSchema.user.email })
        .from(authSchema.user)
        .where(inArray(authSchema.user.id, ownerIds))
    : []
  const byId = new Map(owners.map((o) => [o.id, o]))
  return { total, canvases: canvases.map((c) => ({ ...c, owner: c.ownerId ? byId.get(c.ownerId) : undefined })) }
})

/** The three numbers worth knowing at a glance. */
on('GET /api/admin/stats', signedIn, async () => {
  const [[users], [reports], { canvases, frames }] = await Promise.all([
    db.select({ n: count() }).from(authSchema.user),
    db.select({ n: count() }).from(agentFeedback),
    countCanvasesAndFrames(),
  ])
  return { users: users?.n ?? 0, canvases, frames, agentFeedback: reports?.n ?? 0 }
})

/** Accounts, for the "view as" picker and (later) ban/role management. */
on('GET /api/admin/users', signedIn, async () => {
  const rows = await db
    .select({
      id: authSchema.user.id,
      name: authSchema.user.name,
      email: authSchema.user.email,
      role: authSchema.user.role,
      banned: authSchema.user.banned,
      createdAt: authSchema.user.createdAt,
    })
    .from(authSchema.user)
  const owned = await countCanvasesByOwner()
  return rows
    .map((u) => ({ ...u, createdAt: u.createdAt.getTime(), canvasCount: owned.get(u.id) ?? 0 }))
    .sort((a, b) => b.createdAt - a.createdAt)
})

/** What agents sent through report_issue and share_feedback, with the account they ran for. */
on('GET /api/admin/agent-feedback', signedIn, async ({ query: { kind, q, before } }) => {
  const [, at, id] = /^(\d+):(.+)$/.exec(before ?? '') ?? []
  const page = await listAgentFeedback({ kind, q: q?.slice(0, 200), before: id ? { at: Number(at), id } : undefined })
  const userIds = [...new Set(page.reports.map((r) => r.userId).filter((id): id is string => !!id))]
  const users = userIds.length
    ? await db
        .select({ id: authSchema.user.id, name: authSchema.user.name, email: authSchema.user.email })
        .from(authSchema.user)
        .where(inArray(authSchema.user.id, userIds))
    : []
  const byId = new Map(users.map((u) => [u.id, u]))
  return { ...page, reports: page.reports.map((r) => ({ ...r, user: r.userId ? byId.get(r.userId) : undefined })) }
})

/** The sign-in policy with what it depends on: the providers env has wired
 *  up (read-only here), the workspaces a newcomer could be put in, and
 *  whether an admin has come in through SSO (the auto-redirect guard). */
async function instanceSettingsView() {
  const { defaultWorkspaceId, ...settings } = await getInstanceSettings()
  const all = await workspaces.listAll()
  /* a default workspace deleted since is none */
  const kept = all.some((ws) => ws.id === defaultWorkspaceId) ? defaultWorkspaceId : null
  return {
    settings: { ...settings, defaultWorkspaceId: kept },
    providers: loginProvidersConfig(),
    workspaces: all,
    ssoAdminSignedIn: await ssoAdminSignedIn(),
  }
}

on('GET /api/admin/instance-settings', signedIn, instanceSettingsView)

/** A partial of InstanceSettings; 400 for a malformed body, 409 with the
 *  reason when the policy itself refuses it (shared/instanceSettings.ts). */
on('PATCH /api/admin/instance-settings', signedIn, async ({ user, body }) => {
  if (!isInstanceSettingsPatch(body)) return refuse(400, { refusal: 'invalid' })
  const refusal = await updateInstanceSettings(body, user.id, loadOidcConfig() !== null)
  return refusal ? refuse(409, { refusal }) : instanceSettingsView()
})

/** Every workspace on the instance, for the "add to workspace" picker. */
on('GET /api/admin/workspaces', signedIn, () => workspaces.listAll())

/** Put an account in a workspace, for support: an instance admin is not a
 *  member of the workspace, so its own members route would refuse them. It
 *  runs the same addMember as that route, so the access, the member's canvas
 *  list and the Stripe seat count all follow at once, and keeps its plan gate
 *  (402 for a workspace that cannot grow). A banned account is refused (409):
 *  a seat would be billed for someone who cannot sign in. */
on('POST /api/admin/workspaces/:id/members', signedIn, async ({ user: admin, params, body: { userId, role } }) => {
  const ws = await workspaces.getWorkspace(params.id)
  if (!ws) return refuse(404, 'workspace not found')
  if (!(await workspaceActive(ws.id))) return workspaces.planRequired(ws)
  const [user] = userId
    ? await db
        .select({ id: authSchema.user.id, banned: authSchema.user.banned })
        .from(authSchema.user)
        .where(eq(authSchema.user.id, userId))
    : []
  if (!user) return refuse(404, 'account not found')
  if (user.banned) return refuse(409, 'account is banned')
  return (await addMember(ws.id, user.id, role, admin.id)) ? { ok: true } : refuse(409, 'already a member')
})
