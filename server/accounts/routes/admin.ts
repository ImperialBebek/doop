import express from 'express'
import { eq, inArray, count } from 'drizzle-orm'
import { store } from '../../canvas/store.ts'
import { isAdmin } from '../../workspaces/access.ts'
import { db } from '../../db/index.ts'
import * as authSchema from '../../db/auth-schema.ts'
import { listAgentFeedback } from '../../agents/agentFeedback.ts'
import { agentFeedback } from '../../db/schema.ts'
import * as workspaces from '../../workspaces/workspaces.ts'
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

/* 404 rather than 403: a non-admin should not learn the surface exists. */
adminRouter.use((req, res, next) => {
  if (!isAdmin(req.user)) return res.status(404).end()
  next()
})

/** The canvases changed last on the instance, newest first, with their owners, from their rows:
 *  the name, last change, frame count and preview of a canvas the server holds from its copy,
 *  which the row follows a moment later. */
adminRouter.get('/canvases', async (req, res) => {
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
            previewFrameId: store.previewFrameOf(held),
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
  res.json({
    total,
    canvases: canvases.map((c) => ({ ...c, owner: c.ownerId ? byId.get(c.ownerId) : undefined })),
  })
})

/** The three numbers worth knowing at a glance. */
adminRouter.get('/stats', async (req, res) => {
  const [[users], [reports], { canvases, frames }] = await Promise.all([
    db.select({ n: count() }).from(authSchema.user),
    db.select({ n: count() }).from(agentFeedback),
    countCanvasesAndFrames(),
  ])
  res.json({ users: users?.n ?? 0, canvases, frames, agentFeedback: reports?.n ?? 0 })
})

/** Accounts, for the "view as" picker and (later) ban/role management. */
adminRouter.get('/users', async (req, res) => {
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
  res.json(
    rows
      .map((u) => ({ ...u, createdAt: u.createdAt.getTime(), canvasCount: owned.get(u.id) ?? 0 }))
      .sort((a, b) => b.createdAt - a.createdAt),
  )
})

/** What agents sent through report_issue and share_feedback, a page at a time,
 *  newest first, with the account they ran for. Filters: kind, q (search),
 *  and before=<at>:<id> (the last report already shown) for older pages. */
adminRouter.get('/agent-feedback', async (req, res) => {
  const kind = req.query.kind === 'issue' || req.query.kind === 'feedback' ? req.query.kind : undefined
  const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 200) : undefined
  const cursor = typeof req.query.before === 'string' ? /^(\d+):(.+)$/.exec(req.query.before) : null
  const before = cursor ? { at: Number(cursor[1]), id: cursor[2] ?? '' } : undefined
  const page = await listAgentFeedback({ kind, q, before })
  const userIds = [...new Set(page.reports.map((r) => r.userId).filter((id): id is string => !!id))]
  const users = userIds.length
    ? await db
        .select({ id: authSchema.user.id, name: authSchema.user.name, email: authSchema.user.email })
        .from(authSchema.user)
        .where(inArray(authSchema.user.id, userIds))
    : []
  const byId = new Map(users.map((u) => [u.id, u]))
  res.json({ ...page, reports: page.reports.map((r) => ({ ...r, user: r.userId ? byId.get(r.userId) : undefined })) })
})

/** The sign-in policy with what it depends on: the providers env has wired
 *  up (read-only here), the workspaces a newcomer could be put in, and
 *  whether an admin has come in through SSO (the auto-redirect guard). */
async function instanceSettingsView() {
  return {
    settings: getInstanceSettings(),
    providers: loginProvidersConfig(),
    workspaces: workspaces.listAll(),
    ssoAdminSignedIn: await ssoAdminSignedIn(),
  }
}

adminRouter.get('/instance-settings', async (req, res) => {
  res.json(await instanceSettingsView())
})

/** A partial of InstanceSettings; 400 for a malformed body, 409 with the
 *  reason when the policy itself refuses it (shared/instanceSettings.ts). */
adminRouter.patch('/instance-settings', async (req, res) => {
  if (!isInstanceSettingsPatch(req.body)) return res.status(400).json({ refusal: 'invalid' })
  const result = await updateInstanceSettings(req.body, req.user!.id, loadOidcConfig() !== null)
  if ('refusal' in result) return res.status(409).json({ refusal: result.refusal })
  res.json(await instanceSettingsView())
})

/** Every workspace on the instance, for the "add to workspace" picker. */
adminRouter.get('/workspaces', (_req, res) => {
  res.json(workspaces.listAll())
})

/** Put an account in a workspace, for support: an instance admin is not a
 *  member of the workspace, so its own members route would refuse them. It
 *  runs the same addMember as that route, so the access, the member's canvas
 *  list and the Stripe seat count all follow at once, and keeps its plan gate
 *  (402 for a workspace that cannot grow). A banned account is refused (409):
 *  a seat would be billed for someone who cannot sign in. Body: { userId, role? }. */
adminRouter.post('/workspaces/:id/members', async (req, res) => {
  const ws = workspaces.getWorkspace(req.params.id)
  if (!ws) return res.status(404).json({ error: 'workspace not found' })
  if (!workspaces.isActive(ws)) return workspaces.planRequired(res, ws)
  const userId = typeof req.body?.userId === 'string' ? req.body.userId : ''
  const role = req.body?.role === 'admin' ? 'admin' : 'member'
  const [user] = userId
    ? await db
        .select({ id: authSchema.user.id, banned: authSchema.user.banned })
        .from(authSchema.user)
        .where(eq(authSchema.user.id, userId))
    : []
  if (!user) return res.status(404).json({ error: 'account not found' })
  if (user.banned) return res.status(409).json({ error: 'account is banned' })
  if (!(await workspaces.addMember(ws.id, user.id, role, req.user!.id)))
    return res.status(409).json({ error: 'already a member' })
  res.json({ ok: true })
})
