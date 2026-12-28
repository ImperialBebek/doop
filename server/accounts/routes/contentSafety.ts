import express from 'express'
import { and, asc, count, eq, gt, gte, isNull, or, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { refuse, routesOn, signedIn } from '../../http/apiRoute.ts'
import { SAFETY_PAGE_SIZE, type SafetyReport } from '../../../shared/contentSafety.ts'
import type { Canvas } from '../../../shared/types.ts'
import { canAccessCanvas } from '../../workspaces/access.ts'
import * as actions from '../../canvas/actions.ts'
import { mentionableIds } from '../../canvas/canvasPeople.ts'
import { db } from '../../db/index.ts'
import { user } from '../../db/authSchema.ts'
import { taskCanvasId } from '../../db/persist.ts'
import { canvases, comments, safetyReports, safetyTerms, userBlocks } from '../../db/schema.ts'
import { lastCommit } from '../../db/writes/commitQueue.ts'
import { holdForResponse } from '../../http/middleware/canvasLoading.ts'
import { NO_PAGES, store } from '../../canvas/store.ts'
import { humanAuthor } from '../../workspaces/userBlocks.ts'

// Installed Android builds can accept only the version they ship with.
const TERMS_VERSION = '1'
const HOUR_MS = 3_600_000
const MAX_REPORTS_PER_HOUR = 30

async function termsAccepted(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ version: safetyTerms.version })
    .from(safetyTerms)
    .where(eq(safetyTerms.userId, userId))
  return row?.version === TERMS_VERSION
}

async function safetyState(userId: string) {
  const blockedUsers = await db
    .select({ id: user.id, name: user.name })
    .from(userBlocks)
    .innerJoin(user, eq(userBlocks.blockedId, user.id))
    .where(eq(userBlocks.userId, userId))
    .orderBy(asc(user.name))
  return { termsVersion: TERMS_VERSION, termsAccepted: await termsAccepted(userId), blockedUsers }
}

export async function requireAndroidTerms(req: express.Request, res: express.Response, next: express.NextFunction) {
  const contributes = ['POST', 'PUT', 'PATCH'].includes(req.method)
  if (req.get('X-Doop-Client') !== 'android' || !contributes || (await termsAccepted(req.user!.id))) return next()
  res.status(403).json({ error: 'Accept the community rules before contributing.' })
}

async function readableCanvas(res: express.Response, userId: string, canvasId: string): Promise<Canvas | undefined> {
  const canvas = await store.open(canvasId)
  if (!canvas) return undefined
  holdForResponse(res, canvasId, NO_PAGES)
  if (!(await canAccessCanvas(userId, canvas))) return undefined
  return store.getCanvas(canvasId)
}

// Android can still display comments outside the server’s 100-entry cache.
async function reportedComment(canvasId: string, id: string) {
  const live = (await actions.comments(canvasId)).find((item) => item.id === id)
  if (live) return live
  await lastCommit(canvasId)
  const [stored] = await db
    .select({ fromUserId: comments.fromUserId, authorKind: comments.authorKind, parentId: comments.parentId })
    .from(comments)
    .where(and(eq(comments.canvasId, canvasId), eq(comments.id, id)))
  return stored
}

async function wroteComment(canvasId: string, userId: string) {
  if ((await actions.comments(canvasId)).some((item) => humanAuthor(item) === userId)) return true
  const [stored] = await db
    .select({ id: comments.id })
    .from(comments)
    .where(
      and(
        eq(comments.canvasId, canvasId),
        eq(comments.fromUserId, userId),
        or(eq(comments.authorKind, 'user'), and(isNull(comments.authorKind), isNull(comments.parentId))),
      ),
    )
    .limit(1)
  return !!stored
}

async function accountExists(userId: string): Promise<boolean> {
  const [account] = await db.select({ id: user.id }).from(user).where(eq(user.id, userId))
  return !!account
}

export function createSafetyRouter(isPresent: (canvasId: string, userId: string) => boolean): express.Router {
  async function isParticipant(canvas: Canvas, userId: string): Promise<boolean> {
    const met =
      isPresent(canvas.id, userId) ||
      (await mentionableIds(canvas)).includes(userId) ||
      (await wroteComment(canvas.id, userId))
    return met && accountExists(userId)
  }

  const router = express.Router()

  const on = routesOn(router, '/api/safety')
  on('GET /api/safety', signedIn, ({ user }) => safetyState(user.id))

  on('POST /api/safety/terms', signedIn, async ({ user, body }) => {
    if (body.version !== TERMS_VERSION) return refuse(409, 'Read the latest community rules before accepting.')
    const userId = user.id
    const values = { userId, version: TERMS_VERSION, acceptedAt: Date.now() }
    await db.insert(safetyTerms).values(values).onConflictDoUpdate({ target: safetyTerms.userId, set: values })
    return safetyState(userId)
  })

  on('POST /api/safety/blocks', signedIn, async ({ user, body, res }) => {
    const userId = user.id
    if (body.userId === userId) return refuse(400, 'Choose another member.')
    const { canvasId, userId: blockedId } = body
    const canvas = await readableCanvas(res, userId, canvasId)
    if (!canvas || !(await isParticipant(canvas, blockedId))) return refuse(404, 'Member not found.')
    await db.insert(userBlocks).values({ userId, blockedId }).onConflictDoNothing()
    return { ok: true }
  })

  on('DELETE /api/safety/blocks/:id', signedIn, async ({ user, params }) => {
    await db.delete(userBlocks).where(and(eq(userBlocks.userId, user.id), eq(userBlocks.blockedId, params.id)))
    return { ok: true }
  })

  on('POST /api/safety/reports', signedIn, async ({ user, body, res }) => {
    const reporterId = user.id
    const { canvasId, kind, targetId } = body
    if (kind === 'user' && targetId === reporterId) return refuse(400, 'Choose another member.')
    const canvas = await readableCanvas(res, reporterId, canvasId)
    if (!canvas) return refuse(404, 'Canvas not found.')

    const comment = kind === 'comment' ? await reportedComment(canvasId, targetId) : undefined
    const targetExists = {
      user: () => isParticipant(canvas, targetId),
      comment: () => !!comment,
      frame: () => canvas.frames.some((frame) => frame.id === targetId),
      task: async () => (await actions.task(canvasId, targetId)) != null || (await taskCanvasId(targetId)) === canvasId,
    }
    if (!(await targetExists[kind]())) return refuse(404, 'This item is no longer available.')

    const author = comment && humanAuthor(comment)
    const authorId = author && (await accountExists(author)) ? author : null
    const reportId = nanoid()
    const saved = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`safety-reports:${reporterId}`}))`)
      const createdAt = Date.now()
      const [recent] = await tx
        .select({ n: count() })
        .from(safetyReports)
        .where(and(eq(safetyReports.reporterId, reporterId), gte(safetyReports.createdAt, createdAt - HOUR_MS)))
      if (recent && recent.n >= MAX_REPORTS_PER_HOUR) return false
      await tx.insert(safetyReports).values({
        ...body,
        id: reportId,
        reporterId,
        subjectId: kind === 'user' ? targetId : authorId,
        // Account deletion clears subjectId but leaves targetId intact.
        targetId: kind === 'user' ? null : targetId,
        createdAt,
      })
      return true
    })
    if (!saved) return refuse(429, 'Too many reports. Try again later.')
    res.status(201)
    return { id: reportId }
  })

  return router
}

export function mountModerationRoutes(router: express.Router) {
  const on = routesOn(router, '/api/admin')

  on('GET /api/admin/safety-reports', signedIn, async ({ query }) => {
    let after
    if (query.after !== undefined) {
      const cursor = /^(\d{1,15})\.([A-Za-z0-9_-]{1,128})$/.exec(query.after)
      if (!cursor) return refuse(400, 'Invalid report cursor.')
      const at = Number(cursor[1])
      after = or(
        gt(safetyReports.createdAt, at),
        and(eq(safetyReports.createdAt, at), gt(safetyReports.id, cursor[2]!)),
      )
    }
    const rows = await db
      .select({
        id: safetyReports.id,
        canvasId: safetyReports.canvasId,
        canvasOwnerId: canvases.ownerId,
        kind: safetyReports.kind,
        threadId: comments.parentId,
        targetId: safetyReports.targetId,
        reason: safetyReports.reason,
        details: safetyReports.details,
        subjectId: safetyReports.subjectId,
        createdAt: safetyReports.createdAt,
      })
      .from(safetyReports)
      .leftJoin(canvases, eq(canvases.id, safetyReports.canvasId))
      .leftJoin(
        comments,
        and(
          eq(safetyReports.kind, 'comment'),
          eq(comments.id, safetyReports.targetId),
          eq(comments.canvasId, safetyReports.canvasId),
        ),
      )
      .where(and(isNull(safetyReports.resolvedAt), after))
      .orderBy(asc(safetyReports.createdAt), asc(safetyReports.id))
      .limit(SAFETY_PAGE_SIZE)
    const reports: SafetyReport[] = rows.map(({ canvasOwnerId, threadId, ...report }) => ({
      ...report,
      ...(threadId ? { threadId } : {}),
      targetId: report.kind === 'user' ? report.subjectId : report.targetId,
      ...(canvasOwnerId ? { canvasOwnerId } : {}),
    }))
    return reports
  })

  on('POST /api/admin/safety-reports/:id/resolve', signedIn, async ({ params, user }) => {
    const [row] = await db
      .update(safetyReports)
      .set({ resolvedAt: Date.now(), resolvedBy: user.id })
      .where(and(eq(safetyReports.id, params.id), isNull(safetyReports.resolvedAt)))
      .returning({ id: safetyReports.id })
    if (!row) return refuse(404, 'Report is no longer pending.')
    return { ok: true }
  })
}
