import { awaited, swallow, stopRetryDelays, writeCounts, waitForWrites } from './writes/lifecycle.ts'
import { componentCount, componentWritePending, pendingComponentWrites } from './writes/componentQueue.ts'
import { forgetRevisionsFiled, noteStored } from './writes/componentRows.ts'
import { canvasColumns, insertColumns, insertCopiedFrames, pendingActorRevoke } from './writes/canvasRow.ts'
import type { RowBatch } from './writes/rowBatch.ts'
import {
  queueVersionWrite,
  pendingVersionWrites,
  versionCanvas,
  versionCount,
  hasVersionWrites,
} from './writes/versionQueue.ts'
import { createFrameQueue } from './writes/frameQueue.ts'
import { syncAssetRefs } from './writes/frameRow.ts'
export { writeFailureCounts } from './writes/lifecycle.ts'
export { componentWritePending, pendingComponentWrites } from './writes/componentQueue.ts'
export { forgetRevisionsFiled, readComponentRevisions } from './writes/componentRows.ts'
export { viewAssetsThrough } from './writes/frameRow.ts'
export { restFramesThrough } from './writes/restingHtml.ts'
import { parseCardScope } from '../../shared/cardScope.ts'
import fs from 'node:fs'
import path from 'node:path'
import { nanoid } from 'nanoid'
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from 'drizzle-orm'
import { answered } from './guardedPool.ts'
import { db, type Db } from './index.ts'
import { fileActorOutline } from '../canvas/actor/actorBackend.ts'
import { noteActorCanvases } from '../canvas/actor/actorFrames.ts'
import { backendNamed, backendOf } from '../canvas/canvasBackend.ts'
import { setPublication } from './publication.ts'
import { committing, forgetOwed, inCanvasOrder } from './writes/commitQueue.ts'
import * as t from './schema.ts'
import { agentKeyOf } from '../../shared/agentIdentity.ts'
import { AGENT_ROLES, isJobWorker, roleByAgentName } from '../../shared/agents.ts'
import { isCommunityCategory } from '../../shared/types.ts'
import { storedLinkAccess, type CanvasRole, type LinkAccess } from '../../shared/canvasRole.ts'
import type { CommentPlace } from '../../shared/comments.ts'
import type { ComponentDef, LibraryComponent } from '../../shared/components.ts'
import type { DesignToken, TokenType } from '../../shared/designTokens.ts'
import { storable } from '../../shared/storableText.ts'
import { parseRunnerPick } from '../../shared/agentRunner.ts'
import { byStack } from '../../shared/frameStack.ts'
import { normalizeFrameFields } from '../../shared/frameFields.ts'
import type { StoredCopies } from '../canvas/frames/frameCopies.ts'
import { unloadHtml } from '../canvas/frames/frameHtml.ts'
import type { FrameMap } from '../../shared/frameMap.ts'
import type {
  Actor,
  ActivityItem,
  ActorKind,
  AgentTask,
  Canvas,
  DesignDecision,
  ElementComment,
  Frame,
  FrameVersion,
  FrameVersionInfo,
  GuidelineDoc,
  MemoryProposal,
  RepoCardKind,
  RepoCardPayload,
  TaskFeedback,
} from '../../shared/types.ts'

/**
 * What the server reads from Postgres and writes to it. Memory is the hot path; the rows follow it
 * in one of two ways:
 *
 * - A row (a canvas's own, a task, a comment, a token, a guideline, a line of activity) goes with
 *   the operation that changed it: a function that takes a `RowBatch` adds to what the commit
 *   stores before anyone is answered (`storeRow`, server/db/writes/journal.ts).
 * - Frames, their versions and components are written in the background, after the commit.
 *
 * Nothing on the live path (presence, cursors, reveal ticks) awaits the database.
 */

/** The canvas's pages, owner or workspace may have changed: its backend may work from them. */
export function noteActorSettings(c: Canvas) {
  backendOf(c.id).noteSettings(c)
}

/** The canvas's content columns; its row is made with every column the first time. */
export function saveCanvas(rows: RowBatch, c: Canvas) {
  rows.put(t.canvases, insertColumns(c), Object.keys(canvasColumns(c)) as (keyof ReturnType<typeof canvasColumns>)[])
}

/** A change of who may open a canvas: the columns named, as they are to be. */
export interface CanvasAccessChange {
  ownerId?: string
  linkAccess?: LinkAccess
  workspaceId?: string | null
  folderId?: string | null
  /** take it out of the Community gallery too */
  unlist?: true
}

/** Write a change of the canvas's access (its owner, share link, workspace or folder) now, and
 *  only the columns it names: awaited by the store before memory changes (server/workspaces/accessReads.ts
 *  `accessWrite`). A canvas with no row fails, so the change is refused rather than lost.
 *
 *  The workspace the canvas ends up in is read under a share lock, so a change of its link-sharing
 *  policy (server/workspaces/workspaces.ts) waits for this write or this one for it: a link is never opened in
 *  a workspace that has stopped sharing (that fails), and a canvas moved into one loses its open
 *  link (`linkClosed`) and its gallery listing (`unlisted`) in the same write. */
export async function writeCanvasAccess(
  canvasId: string,
  change: CanvasAccessChange,
): Promise<{ linkClosed: boolean; unlisted: boolean; token: string | null }> {
  return db.transaction(async (tx) => {
    /* rows are locked workspace, then canvas: the order a workspace's sharing policy takes
       its row and its canvases' in (server/workspaces/workspaces.ts `setLinkSharing`), so the two never
       wait on each other. Which workspace is read first, without a lock */
    const [filed] = await tx
      .select({ workspaceId: t.canvases.workspaceId })
      .from(t.canvases)
      .where(eq(t.canvases.id, canvasId))
    if (!filed) throw new Error(`canvas ${canvasId} has no row`)
    const workspaceId = change.workspaceId !== undefined ? change.workspaceId : filed.workspaceId
    const [workspace] = workspaceId
      ? await tx
          .select({ linkSharing: t.workspaces.linkSharing })
          .from(t.workspaces)
          .where(eq(t.workspaces.id, workspaceId))
          .for('share')
      : []
    const [row] = await tx
      .select({ workspaceId: t.canvases.workspaceId, linkAccess: t.canvases.linkAccess })
      .from(t.canvases)
      .where(eq(t.canvases.id, canvasId))
      .for('update')
    if (!row) throw new Error(`canvas ${canvasId} has no row`)
    /* moved between the two reads: the policy read above is another workspace's */
    if (change.workspaceId === undefined && row.workspaceId !== filed.workspaceId)
      throw new Error(`canvas ${canvasId} changed workspace while its access was written`)
    const { linkAccess, unlist, ...rest } = change
    const stored = linkAccess !== undefined ? (storedLinkAccess(linkAccess) ?? null) : row.linkAccess
    const closed = workspace?.linkSharing === 'off'
    if (closed && linkAccess !== undefined && stored) throw new Error(`workspace ${workspaceId} does not share links`)
    const linkClosed = closed && !!stored
    const set = {
      ...rest,
      pendingActorRevoke: pendingActorRevoke(),
      ...(linkAccess !== undefined || linkClosed ? { linkAccess: linkClosed ? null : stored } : {}),
      ...(unlist || closed ? { publishedAt: null, description: null, category: null } : {}),
    }
    const [updated] = await tx
      .update(t.canvases)
      .set(set)
      .where(eq(t.canvases.id, canvasId))
      .returning({ token: t.canvases.pendingActorRevoke })
    return { linkClosed, unlisted: !!unlist || closed, token: updated!.token }
  })
}

/** Give an unowned canvas its owner, now, only while its row has none: false when another claim
 *  (or a change made in the database) got there first. */
export async function claimCanvasRow(canvasId: string, ownerId: string): Promise<boolean> {
  const rows = await db
    .update(t.canvases)
    .set({ ownerId })
    .where(and(eq(t.canvases.id, canvasId), isNull(t.canvases.ownerId)))
    .returning({ id: t.canvases.id })
  return rows.length > 0
}

/** Make a new canvas's row now, with every column: awaited before the canvas is handed out, so
 *  every canvas a request can see has a row to decide its access from. */
export function insertCanvas(c: Canvas): Promise<void> {
  noteActorSettings(c)
  return awaited(insertCanvasIn(db, c))
}

/** The same in the caller's transaction, beside rows of its own. */
export async function insertCanvasIn(tx: Pick<Db, 'insert'>, c: Canvas): Promise<void> {
  await tx.insert(t.canvases).values(insertColumns(c))
}

/** List a canvas in the Community gallery or describe it again (keeping its first listing date),
 *  or take it out (null), now: the listing columns only, awaited by the store before memory
 *  changes (server/workspaces/accessReads.ts `accessWrite`). Returns when it was first listed. A canvas with
 *  no row fails. A listing in a workspace that has stopped sharing beyond the team fails too: the
 *  workspace's policy is read under a share lock taken before the canvas's row lock, the order
 *  closing a workspace's sharing takes them in (server/workspaces/workspaces.ts `setLinkSharing`), so the two
 *  wait for each other rather than deadlock; a canvas moved meanwhile fails. */
export async function writeCanvasListing(
  canvasId: string,
  listing: { description: string | null; category: string } | null,
): Promise<number | null> {
  return db.transaction(async (tx) => {
    const [filed] = await tx
      .select({ workspaceId: t.canvases.workspaceId })
      .from(t.canvases)
      .where(eq(t.canvases.id, canvasId))
    if (!filed) throw new Error(`canvas ${canvasId} has no row`)
    if (listing && filed.workspaceId) {
      const [workspace] = await tx
        .select({ linkSharing: t.workspaces.linkSharing })
        .from(t.workspaces)
        .where(eq(t.workspaces.id, filed.workspaceId))
        .for('share')
      if (workspace?.linkSharing === 'off')
        throw new Error(`workspace ${filed.workspaceId} does not share beyond the team`)
    }
    const [row] = await tx
      .select({ workspaceId: t.canvases.workspaceId, publishedAt: t.canvases.publishedAt })
      .from(t.canvases)
      .where(eq(t.canvases.id, canvasId))
      .for('update')
    if (!row) throw new Error(`canvas ${canvasId} has no row`)
    if (listing && row.workspaceId !== filed.workspaceId) throw new Error(`canvas ${canvasId} moved while listed`)
    const publishedAt = listing ? (row.publishedAt ?? Date.now()) : null
    await tx
      .update(t.canvases)
      .set({ publishedAt, description: listing?.description ?? null, category: listing?.category ?? null })
      .where(eq(t.canvases.id, canvasId))
    return publishedAt
  })
}

/** Delete a canvas's row with its invites and everything else it has in the database. */
export function deleteCanvasRows(rows: RowBatch, canvasId: string) {
  rows.inSteps((tx) => deleteRowsOf(tx, canvasId))
}

/** every table with rows of a canvas, but its frames' */
const CANVAS_TABLES = [
  t.frameVersions,
  t.propertyEdits,
  t.components,
  t.componentRevisions,
  t.storybookSources,
  t.libraryComponents,
  t.designTokens,
  t.guidelines,
  t.guidelineVersions,
  t.tasks,
  t.feedback,
  t.comments,
  t.activity,
  t.decisions,
  t.memoryProposals,
  // Legacy pin snapshots stay private until their canvas is deleted.
  t.memoryReferences,
  t.canvasMembers,
]

/** Is the canvas still there? Locked, so that its deletion waits, and takes what is stored for it meanwhile too. */
async function holdCanvas(tx: Pick<Db, 'select'>, canvasId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: t.canvases.id })
    .from(t.canvases)
    .where(eq(t.canvases.id, canvasId))
    .for('key share')
  return rows.length > 0
}

/* in the order other transactions take these rows (the canvas's own first, a frame's before its
   refs, a component's before its revisions), so that none waits on this one while it waits on them */
async function deleteRowsOf(writer: Pick<Db, 'delete'>, canvasId: string): Promise<void> {
  await writer.delete(t.canvases).where(eq(t.canvases.id, canvasId))
  const frames = await writer.delete(t.frames).where(eq(t.frames.canvasId, canvasId)).returning({ id: t.frames.id })
  if (frames.length)
    await writer.delete(t.assetRefs).where(
      inArray(
        t.assetRefs.frameId,
        frames.map((frame) => frame.id),
      ),
    )
  for (const table of CANVAS_TABLES) await writer.delete(table).where(eq(table.canvasId, canvasId))
}

/** Persist a newly duplicated canvas as one unit. Unlike ordinary live edits,
 * duplication must not report success until every copied row is durable. `stored` is the text of
 * the frames memory does not hold. Answers the revision the copy is at, from a backend that
 * counts them. */
export function saveCanvasCopy(c: Canvas, stored: StoredCopies = new Map()): Promise<{ revision: number } | undefined> {
  return awaited(backendNamed(c.frameStore).saveCopy(c, stored))
}

/** An invite's role: null stands for edit. */
function storedMemberRole(role: CanvasRole): string | null {
  return role === 'edit' ? null : role
}

/* An invite is written now, and the store awaits it before memory changes, like every access
   change (server/workspaces/accessReads.ts `accessWrite`). */

export async function saveMember(
  canvasId: string,
  userId: string,
  addedBy: string,
  addedAt: number,
  role: CanvasRole,
): Promise<void> {
  await db
    .insert(t.canvasMembers)
    .values({ canvasId, userId, role: storedMemberRole(role), addedBy, addedAt })
    .onConflictDoNothing()
}

export async function saveMemberRole(canvasId: string, userId: string, role: CanvasRole): Promise<void> {
  await db
    .update(t.canvasMembers)
    .set({ role: storedMemberRole(role) })
    .where(and(eq(t.canvasMembers.canvasId, canvasId), eq(t.canvasMembers.userId, userId)))
}

export async function deleteMember(canvasId: string, userId: string): Promise<void> {
  await db
    .delete(t.canvasMembers)
    .where(and(eq(t.canvasMembers.canvasId, canvasId), eq(t.canvasMembers.userId, userId)))
}

/** Account deletion: the canvases only this person can reach, as the rows say: they own it, it is
 *  in no workspace and nobody else is invited. */
export async function readCanvasesOnlyFor(userId: string): Promise<string[]> {
  const othersInvited = db
    .select({ canvasId: t.canvasMembers.canvasId })
    .from(t.canvasMembers)
    .where(and(eq(t.canvasMembers.canvasId, t.canvases.id), ne(t.canvasMembers.userId, userId)))
  const rows = await db
    .select({ id: t.canvases.id })
    .from(t.canvases)
    .where(and(eq(t.canvases.ownerId, userId), isNull(t.canvases.workspaceId), notExists(othersInvited)))
  return rows.map((row) => row.id)
}

/** Account deletion: delete the canvas and every row it has, only while it is still theirs alone (as
 *  `readCanvasesOnlyFor` found it): a move into a workspace or an invite made meanwhile keeps it.
 *  Undefined when it kept it; `onActor` when the row kept its frames or content on its actor, whose
 *  cleanup is noted in the same transaction (finished by `deleteCanvas`, or by the next boot). */
export function deleteCanvasRowOnlyFor(canvasId: string, userId: string): Promise<{ onActor: boolean } | undefined> {
  return inCanvasOrder([canvasId], () =>
    db.transaction(async (tx) => {
      const othersInvited = tx
        .select({ canvasId: t.canvasMembers.canvasId })
        .from(t.canvasMembers)
        .where(and(eq(t.canvasMembers.canvasId, t.canvases.id), ne(t.canvasMembers.userId, userId)))
      const [row] = await tx
        .delete(t.canvases)
        .where(
          and(
            eq(t.canvases.id, canvasId),
            eq(t.canvases.ownerId, userId),
            isNull(t.canvases.workspaceId),
            notExists(othersInvited),
          ),
        )
        .returning({ frameStore: t.canvases.frameStore })
      if (!row) return undefined
      await deleteRowsOf(tx, canvasId)
      await backendNamed(row.frameStore).noteDeletion(tx, canvasId)
      return { onActor: row.frameStore === 'actor' }
    }),
  )
}

/** Account deletion: take the person off every canvas they are invited to. Returns those canvases. */
export async function deleteMemberships(userId: string): Promise<string[]> {
  const rows = await db
    .delete(t.canvasMembers)
    .where(eq(t.canvasMembers.userId, userId))
    .returning({ canvasId: t.canvasMembers.canvasId })
  return rows.map((row) => row.canvasId)
}

/** `historyWhole`: the definition's history holds every revision the table keeps (its canvas's
 *  revisions were read, or it has none); false files what it carries and leaves the rest. */
export function saveComponent(canvasId: string, def: ComponentDef, historyWhole: boolean) {
  backendOf(canvasId).saveComponent(canvasId, def, historyWhole)
}

export function deleteComponent(canvasId: string, id: string) {
  backendOf(canvasId).deleteComponent(canvasId, id)
}

export function saveLibraryComponent(rows: RowBatch, snapshot: LibraryComponent) {
  const row = { ...snapshot, code: snapshot.code ?? null, nested: snapshot.nested ?? null }
  const { canvasId: _canvasId, id: _id, ...set } = row
  rows.put(t.libraryComponents, row, Object.keys(set) as (keyof typeof set)[])
}

export function deleteLibraryComponent(rows: RowBatch, canvasId: string, id: string) {
  rows.drop(t.libraryComponents, { canvasId, id })
}

/** The canvases of a workspace that have published a library. */
export async function libraryCanvasIds(workspaceId: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ id: t.canvases.id })
    .from(t.canvases)
    .innerJoin(t.libraryComponents, eq(t.libraryComponents.canvasId, t.canvases.id))
    .where(eq(t.canvases.workspaceId, workspaceId))
  return rows.map((row) => row.id)
}

export function saveGuideline(rows: RowBatch, canvasId: string, doc: GuidelineDoc) {
  rows.put(
    t.guidelines,
    {
      canvasId,
      name: doc.name,
      markdown: doc.markdown,
      title: doc.title ?? null,
      updatedAt: doc.updatedAt,
      updatedBy: doc.updatedBy,
      x: doc.x ?? null,
      y: doc.y ?? null,
    },
    ['markdown', 'title', 'updatedAt', 'updatedBy', 'x', 'y'],
  )
}

export function deleteGuideline(rows: RowBatch, canvasId: string, name: string) {
  rows.drop(t.guidelines, { canvasId, name })
}

export function saveToken(rows: RowBatch, canvasId: string, token: DesignToken) {
  backendOf(canvasId).saveToken(rows, canvasId, token)
}

export function deleteToken(rows: RowBatch, canvasId: string, name: string) {
  backendOf(canvasId).deleteToken(rows, canvasId, name)
}

/* Append-only doc history: a snapshot per save, '' marks a deletion. */
const MAX_GUIDELINE_VERSIONS = 50

export function saveGuidelineVersion(
  rows: RowBatch,
  canvasId: string,
  name: string,
  markdown: string,
  by: string,
  at: number,
) {
  const id = nanoid(10)
  rows.put(t.guidelineVersions, { id, canvasId, name, markdown, savedAt: at, savedBy: by })
  /* the oldest of the others make room for it: a batch reads the table without its own rows, but with them when it is
     sent again */
  const excess = db
    .select({ id: t.guidelineVersions.id })
    .from(t.guidelineVersions)
    .where(
      and(
        eq(t.guidelineVersions.canvasId, canvasId),
        eq(t.guidelineVersions.name, storable(name)),
        ne(t.guidelineVersions.id, id),
      ),
    )
    .orderBy(desc(t.guidelineVersions.savedAt))
    .offset(MAX_GUIDELINE_VERSIONS - 1)
  rows.also(
    `trim guideline ${canvasId}\0${name}`,
    db.delete(t.guidelineVersions).where(inArray(t.guidelineVersions.id, excess)),
  )
}

/** Newest first. Cold path — read straight from the database on demand. */
export async function listGuidelineVersions(canvasId: string, name: string) {
  return db
    .select()
    .from(t.guidelineVersions)
    .where(and(eq(t.guidelineVersions.canvasId, canvasId), eq(t.guidelineVersions.name, name)))
    .orderBy(desc(t.guidelineVersions.savedAt))
}

export function saveDecision(rows: RowBatch, canvasId: string, d: DesignDecision) {
  rows.put(t.decisions, {
    id: d.id,
    canvasId,
    text: d.text,
    source: d.source,
    frameId: d.frameId ?? null,
    fromName: d.from,
    agentName: d.agentName ?? null,
    at: d.at,
  })
}

/** The model's short form of a decision. Undefined once the decision is deleted. */
export async function setDecisionSummary(canvasId: string, id: string, summary: string) {
  const [row] = await db.update(t.decisions).set(storable({ summary })).where(decisionIs(canvasId, id)).returning()
  return row && decisionOf(row)
}

/** Delete a decision, and dismiss the pending suggestions that quote it: these are answered. Undefined when there is
 *  no such decision. */
export function deleteDecision(canvasId: string, id: string, by: string): Promise<MemoryProposal[] | undefined> {
  return db.transaction(async (tx) => {
    const deleted = await tx.delete(t.decisions).where(decisionIs(canvasId, id)).returning({ id: t.decisions.id })
    if (!deleted.length) return undefined
    const quoting = sql`${id} = any(string_to_array(${t.memoryProposals.basedOn}, ','))`
    const dismissed = await tx
      .update(t.memoryProposals)
      .set({ status: 'dismissed', resolvedBy: by, resolvedAt: Date.now() })
      .where(and(pendingOn(canvasId), quoting))
      .returning()
    return dismissed.map(proposalOf)
  })
}

const decisionIs = (canvasId: string, id: string) => and(eq(t.decisions.canvasId, canvasId), eq(t.decisions.id, id))

/** Store a rule suggested from decisions, which are used up by it. False, and nothing stored, when one of them was
 *  deleted meanwhile. */
export function insertProposal(canvasId: string, proposal: MemoryProposal): Promise<boolean> {
  return db.transaction(async (tx) => {
    const evidence = and(eq(t.decisions.canvasId, canvasId), inArray(t.decisions.id, proposal.basedOn))
    /* locked, so none is deleted until the suggestion is there to be dismissed with it */
    const found = await tx.select({ id: t.decisions.id }).from(t.decisions).where(evidence).for('update')
    if (found.length < proposal.basedOn.length) return false
    await tx.update(t.decisions).set({ distilledAt: proposal.at }).where(evidence)
    const { basedOn, ...row } = proposal
    await tx.insert(t.memoryProposals).values(storable({ ...row, canvasId, basedOn: basedOn.join(',') }))
    return true
  })
}

/** Answer a suggested rule that is still pending: undefined when it is not. `then` goes with the answer: when it
 *  throws, the suggestion stays pending. */
export function answerProposal(
  canvasId: string,
  id: string,
  answer: Required<Pick<MemoryProposal, 'status' | 'resolvedBy' | 'resolvedAt'>>,
  then: (proposal: MemoryProposal) => void,
): Promise<MemoryProposal | undefined> {
  return db.transaction(async (tx) => {
    const pending = and(eq(t.memoryProposals.id, id), pendingOn(canvasId))
    const [row] = await tx.update(t.memoryProposals).set(answer).where(pending).returning()
    if (!row) return undefined
    const proposal = proposalOf(row)
    then(proposal)
    return proposal
  })
}

const pendingOn = (canvasId: string) =>
  and(eq(t.memoryProposals.canvasId, canvasId), eq(t.memoryProposals.status, 'pending'))

/** Persist a duplicated page as one unit: the canvas's new page list and
 * every copied frame land together or not at all, so a copy is never half
 * there after a crash. Like saveCanvasCopy, success means durable. */
export function savePageCopy(c: Canvas, frames: Frame[], stored: StoredCopies): Promise<void> {
  /* in the canvas's order, since it writes the row: a commit on its way must not land over the
     copy's page list, nor the copy over a later one.
     Never a canvas on an actor: its actor copies the frames (server/canvas/actor/actorHostCommands.ts) */
  return inCanvasOrder([c.id], () =>
    db.transaction(async (tx) => {
      await tx.update(t.canvases).set(canvasColumns(c)).where(eq(t.canvases.id, c.id))
      await insertCopiedFrames(tx, frames, stored, 'whole')
    }),
  )
}

const frameQueue = createFrameQueue((frame, mustLand, saves) =>
  backendOf(frame.canvasId).writeFrameRow(frame, mustLand, saves),
)
export const { saveFrameNow, frameWritePending, frameWriteBusy, retryFrameWrite } = frameQueue

/** Save the frame's row, and its HTML where that is kept here. `immediate` skips the debounce. */
export function saveFrame(f: Frame, immediate = false) {
  frameQueue.queueFrameRow(f, immediate)
}

/** Move a frame to another page without touching its html, for a frame
 *  whose canvas is not loaded (store.init's repair of an orphaned frame). */
export function saveFramePage(frameId: string, pageId: string) {
  /* not retried: a retry could land over a later move of it. A repair that failed runs again at
     the next boot. */
  swallow(writeFramePage(frameId, pageId))
}

async function writeFramePage(frameId: string, pageId: string) {
  await db.update(t.frames).set({ pageId }).where(eq(t.frames.id, frameId))
}

const frameMetaColumns = {
  id: t.frames.id,
  canvasId: t.frames.canvasId,
  pageId: t.frames.pageId,
  name: t.frames.name,
  x: t.frames.x,
  y: t.frames.y,
  width: t.frames.width,
  height: t.frames.height,
  createdAt: t.frames.createdAt,
  updatedAt: t.frames.updatedAt,
  updatedBy: t.frames.updatedBy,
  demo: t.frames.demo,
  hidden: t.frames.hidden,
  locked: t.frames.locked,
  z: t.frames.z,
  rotation: t.frames.rotation,
  approval: t.frames.approval,
}

/* Frame design history: one row per burst boundary (see server/canvas/actions/versions.ts), newest
   kept to MAX_FRAME_VERSIONS per frame. Appends are fire-and-forget; reads happen only when
   someone opens the history. */
const MAX_FRAME_VERSIONS = 50

/** A version is stored like a frame's row: its instances as references, made when its turn
 *  to be written comes, once the canvas's queued component writes have landed (a reference
 *  needs its definition's row). A preview or a restore renders them from the components as
 *  they are then. `map` is the frame's when it was replaced, `standing` when it was of that
 *  HTML and not of an earlier one. */
export function saveFrameVersion(version: FrameVersion, map?: FrameMap, standing = false) {
  void queueVersionWrite(version.frameId, version.canvasId, async () => {
    const html = await backendOf(version.canvasId).versionAtRest(version, map, standing)
    await appendFrameVersion({ ...version, html })
  })
}

export async function appendFrameVersion(version: FrameVersion, writer: Pick<Db, 'select' | 'insert' | 'delete'> = db) {
  /* a burst that ended where it began (an edit typed and reverted) would
     snapshot the same state twice — the newest row already holds it. Size
     counts: the same document at another frame size is a state of its own */
  const [latest] = await writer
    .select({ html: t.frameVersions.html, width: t.frameVersions.width, height: t.frameVersions.height })
    .from(t.frameVersions)
    .where(eq(t.frameVersions.frameId, version.frameId))
    .orderBy(desc(t.frameVersions.savedAt))
    .limit(1)
  if (latest && latest.html === version.html && latest.width === version.width && latest.height === version.height)
    return
  await writer.insert(t.frameVersions).values({
    id: version.id,
    frameId: version.frameId,
    canvasId: version.canvasId,
    html: version.html,
    width: version.width,
    height: version.height,
    savedAt: version.savedAt,
    savedBy: version.savedBy,
    savedByKind: version.savedByKind ?? null,
  })
  const excess = await writer
    .select({ id: t.frameVersions.id })
    .from(t.frameVersions)
    .where(eq(t.frameVersions.frameId, version.frameId))
    .orderBy(desc(t.frameVersions.savedAt))
    .offset(MAX_FRAME_VERSIONS)
  if (excess.length) {
    await writer.delete(t.frameVersions).where(
      inArray(
        t.frameVersions.id,
        excess.map((e) => e.id),
      ),
    )
  }
}

function frameVersionKind(kind: string | null): ActorKind | undefined {
  return kind === 'user' || kind === 'agent' ? kind : undefined
}

/** Newest first, without the HTML — the list stays light however large the
 *  designs are; `getFrameVersion` fetches one in full. */
export async function listFrameVersions(frameId: string): Promise<FrameVersionInfo[]> {
  /* a replace files its version behind the response; the list that follows
     it must show it */
  await pendingVersionWrites((id) => id === frameId)
  const rows = await db
    .select({
      id: t.frameVersions.id,
      frameId: t.frameVersions.frameId,
      canvasId: t.frameVersions.canvasId,
      width: t.frameVersions.width,
      height: t.frameVersions.height,
      savedAt: t.frameVersions.savedAt,
      savedBy: t.frameVersions.savedBy,
      savedByKind: t.frameVersions.savedByKind,
      htmlBytes: sql<number>`length(${t.frameVersions.html})`,
    })
    .from(t.frameVersions)
    .where(eq(t.frameVersions.frameId, frameId))
    .orderBy(desc(t.frameVersions.savedAt))
  return rows.map((row) => ({
    id: row.id,
    frameId: row.frameId,
    canvasId: row.canvasId,
    width: row.width,
    height: row.height,
    savedAt: row.savedAt,
    savedBy: row.savedBy,
    savedByKind: frameVersionKind(row.savedByKind),
    htmlBytes: Number(row.htmlBytes),
  }))
}

/** One version in full; undefined when the id is unknown OR belongs to
 *  another frame, so a caller can never read across frames by id alone. */
export async function getFrameVersion(frameId: string, versionId: string): Promise<FrameVersion | undefined> {
  const [row] = await db
    .select()
    .from(t.frameVersions)
    .where(and(eq(t.frameVersions.id, versionId), eq(t.frameVersions.frameId, frameId)))
    .limit(1)
  if (!row) return undefined
  return {
    id: row.id,
    frameId: row.frameId,
    canvasId: row.canvasId,
    width: row.width,
    height: row.height,
    savedAt: row.savedAt,
    savedBy: row.savedBy,
    savedByKind: frameVersionKind(row.savedByKind),
    htmlBytes: row.html.length,
    html: row.html,
  }
}

/** canvas-actors: a frame's `asset_refs` and `component_refs` worked out from this HTML
 *  (server/canvas/actor/actorRefs.ts, for a frame filed while its HTML was out of memory). Read there as a
 *  property of this module, which knip cannot follow.
 *  @public */
export async function writeAssetRefs(frame: Frame, html: string): Promise<void> {
  const { id, canvasId, updatedAt } = frame
  await awaited(fileActorOutline(frame, html, updatedAt))
  return awaited(
    db.transaction(async (tx) => {
      const [row] = await tx
        .select({ updatedAt: t.frames.updatedAt, pending: t.frames.assetRefsPending })
        .from(t.frames)
        .where(and(eq(t.frames.id, id), eq(t.frames.canvasId, canvasId)))
        .for('update')
      if (row && row.updatedAt > updatedAt) return
      await syncAssetRefs({ id, canvasId }, html, tx)
      if (row?.pending && row.updatedAt === updatedAt)
        await tx.update(t.frames).set({ assetRefsPending: null }).where(eq(t.frames.id, id))
    }),
  )
}

/** A frame rendered again in memory with no write of it (a component it uses changed its
 *  markup, store.rerenderFrame): the assets it shows may have changed with the component. */
export function refreshAssetRefs(frame: Frame) {
  /* not retried: a late retry could put back older ones than the frame's saves wrote since. The
     frame's next save puts a failed one right. */
  swallow(syncAssetRefs(frame, frame.html))
}

/** Saves of these frames still waiting their turn are not made: their canvas is deleted, and a
 *  row written after that would be of no canvas. */
export function dropFrameSaves(frames: readonly Pick<Frame, 'id'>[]) {
  for (const { id } of frames) frameQueue.cancel(id)
}

/** What is left of a canvas whose rows were deleted (`deleteCanvasRows`): its design, where that is
 *  kept elsewhere, and what a write already on its way has put back since. `onActor`: what
 *  `deleteCanvasRowOnlyFor` answered, for a canvas this process never read. */
export function deleteCanvas(canvasId: string, onActor?: boolean) {
  const backend = onActor === undefined ? backendOf(canvasId) : backendNamed(onActor ? 'actor' : null)
  const kept = backend.deleteDesign(canvasId)
  /* a debounced row write must not put a frame of the deleted canvas back */
  for (const frameId of kept) frameQueue.cancel(frameId)
  /* by ID too: a canvas from before its frames had rows here has none to find them by */
  if (kept.length) swallow(db.delete(t.assetRefs).where(inArray(t.assetRefs.frameId, kept)))
  swallow(sweepCanvas(canvasId))
}

async function sweepCanvas(canvasId: string) {
  await Promise.all([pendingComponentWrites(canvasId), pendingVersionWrites((_, of) => of === canvasId)])
  await inCanvasOrder([canvasId], () => {
    forgetOwed(canvasId)
    return db.transaction((tx) => deleteRowsOf(tx, canvasId))
  })
  forgetRevisionsFiled(canvasId)
}

/** Frame rows being deleted, or whose deletion failed (frame id -> its canvas): memory no longer
 *  holds a frame its table still does, so its canvas stays in memory (`canvasWritesPending`). */
const frameDeletes = new Map<string, string>()

export function deleteFrame(frameId: string, canvasId: string) {
  frameQueue.cancel(frameId)
  /* not retried: a late retry could delete the row of a frame brought back since */
  frameDeletes.set(frameId, canvasId)
  swallow(
    db
      .delete(t.frames)
      .where(eq(t.frames.id, frameId))
      .then(() => {
        if (frameDeletes.get(frameId) === canvasId) frameDeletes.delete(frameId)
      }),
  )
  swallow(db.delete(t.assetRefs).where(eq(t.assetRefs.frameId, frameId)))
  void queueVersionWrite(frameId, versionCanvas(frameId) ?? '', () =>
    db.delete(t.frameVersions).where(eq(t.frameVersions.frameId, frameId)),
  )
}

/** The frame/element a prompt card was scoped to, or nothing when the row
 *  carries none or it no longer parses. */
function scopeField(scope: string | null): Pick<AgentTask, 'scope'> {
  if (!scope) return {}
  try {
    const parsed = parseCardScope(JSON.parse(scope))
    return parsed ? { scope: parsed } : {}
  } catch {
    return {}
  }
}

/** The connection a card was sent to, or nothing when the row carries none
 *  or it no longer parses (the card then runs on the Settings default). */
function runnerField(runner: string | null): Pick<AgentTask, 'runner'> {
  if (!runner) return {}
  try {
    const parsed = parseRunnerPick(JSON.parse(runner))
    return parsed ? { runner: parsed } : {}
  } catch {
    return {}
  }
}

/** A structured card's kind + payload, or nothing when the row is a prompt
 *  card or its payload no longer parses (the card then reads as a plain one). */
function repoCardFields(kind: string | null, payload: string | null): Pick<AgentTask, 'kind' | 'payload'> {
  if (!kind || !payload) return {}
  try {
    return { kind: kind as RepoCardKind, payload: JSON.parse(payload) as RepoCardPayload }
  } catch {
    return {}
  }
}

function taskRow(canvasId: string, task: AgentTask): typeof t.tasks.$inferInsert {
  return {
    id: task.id,
    canvasId,
    agentName: task.agentName,
    agentKey: task.agentKey ?? null,
    owner: task.owner ?? null,
    color: task.color,
    status: task.status,
    startedAt: task.startedAt,
    runStartedAt: task.runStartedAt ?? null,
    endedAt: task.endedAt ?? null,
    auto: task.auto ?? false,
    progressDone: task.progress?.done ?? null,
    progressTotal: task.progress?.total ?? null,
    queuedBy: task.queuedBy ?? null,
    queuedByUserId: task.queuedByUserId ?? null,
    claimedAt: task.claimedAt ?? null,
    failedAt: task.failedAt ?? null,
    failureReason: task.failureReason ?? null,
    pipeline: task.pipeline?.join(',') ?? null,
    stage: task.stage ?? null,
    attachments: task.attachments?.join(',') ?? null,
    kind: task.kind ?? null,
    payload: task.payload ? JSON.stringify(task.payload) : null,
    scope: task.scope ? JSON.stringify(task.scope) : null,
    frameIds: task.frameIds?.join(',') ?? null,
    runner: task.runner ? JSON.stringify(task.runner) : null,
    reply: task.reply ?? null,
    ranOn: task.ranOn ?? null,
  }
}

/* Tasks (cards, what an agent says it works on, a job's progress) are never in memory: a change reads what is there,
   locked, and stores what it becomes. */

/** What a change is about: an agent's open tasks, the cards it took among them; one task, open or not; or every open
 *  card of the canvas, taken or not. Newest first. Changes of one agent's go one after the other, and so do those of
 *  the canvas's cards. */
export type WorkOf =
  | { agent: Pick<Actor, 'name' | 'agentKey'>; id?: string }
  | { agent?: undefined; id: string }
  | 'cards'

/** What to store, given the work as it is: what changed of it, and what is new. It may be asked twice. */
export type DecideWork = (work: AgentTask[]) => AgentTask[]

/** What the last try of a change stored, and in which transaction. It may have landed though its answer got lost: the
 *  next try asks Postgres, and then answers the same instead of deciding again. */
export interface Tried {
  transaction?: string
  tasks?: AgentTask[]
}

/** What a change stored, and the same tasks as they are: others may have changed them since, when its answer got lost. */
export interface ChangedWork {
  stored: AgentTask[]
  now: AgentTask[]
}

const agentsTasks = (canvasId: string, agent: Pick<Actor, 'name' | 'agentKey'>) =>
  and(
    eq(t.tasks.canvasId, canvasId),
    isNull(t.tasks.endedAt),
    eq(sql`coalesce(${t.tasks.agentKey}, ${t.tasks.agentName})`, agentKeyOf(agent)),
  )

const oneTask = (canvasId: string, id: string) => and(eq(t.tasks.id, id), eq(t.tasks.canvasId, canvasId))

const openCards = (canvasId: string) =>
  and(eq(t.tasks.canvasId, canvasId), isNull(t.tasks.endedAt), isNotNull(t.tasks.queuedBy))

type WorkTx = Pick<Db, 'select' | 'insert' | 'execute'>

async function changeWorkIn(
  tx: WorkTx,
  canvasId: string,
  of: WorkOf,
  decide: DecideWork,
  tried: Tried,
): Promise<ChangedWork> {
  const { agent, id } = of === 'cards' ? {} : of
  const line = of === 'cards' ? 'cards' : agent && `agent:${agentKeyOf(agent)}`
  /* calls come side by side: without this, two that each find nothing open would both add a task */
  if (line) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`work:${canvasId}:${line}`}))`)
  const those = id ? oneTask(canvasId, id) : agent ? agentsTasks(canvasId, agent) : openCards(canvasId)
  const work = await tx.select().from(t.tasks).where(those).orderBy(desc(t.tasks.startedAt)).for('update')
  /* the last try held the same locks, so it is over by now (a new task has none, but keeps its id) */
  if (tried.tasks && tried.transaction && (await landed(tx, tried.transaction))) {
    const ids = tried.tasks.map(({ id }) => id)
    const rows = await tx.select().from(t.tasks).where(inArray(t.tasks.id, ids)).for('update')
    const now = new Map(rows.map((row) => [row.id, taskFromRow(row)]))
    return { stored: tried.tasks, now: ids.flatMap((taskId) => now.get(taskId) ?? []) }
  }
  const changed: AgentTask[] = []
  for (const task of decide(work.map(taskFromRow))) {
    const row = storable(taskRow(canvasId, task))
    const [saved] = await tx
      .insert(t.tasks)
      .values(row)
      .onConflictDoUpdate({ target: t.tasks.id, set: row })
      .returning({ ...getTableColumns(t.tasks), transaction: sql<string>`pg_current_xact_id()::text` })
    if (!saved) continue
    changed.push(taskFromRow(saved))
    tried.transaction = saved.transaction
  }
  tried.tasks = changed
  return { stored: changed, now: changed }
}

/** Store a new card in the caller's transaction, beside the row that waits for it (Slack, Linear, automations). */
export async function insertCardIn(tx: Pick<Db, 'insert'>, canvasId: string, card: AgentTask): Promise<void> {
  await tx.insert(t.tasks).values(storable(taskRow(canvasId, card)))
}

/** Fail the cards among these that are still open, in the caller's transaction. */
export async function failCardsIn(tx: Pick<Db, 'update'>, ids: string[], failureReason: string): Promise<void> {
  await tx
    .update(t.tasks)
    .set({ failedAt: Date.now(), failureReason })
    .where(and(inArray(t.tasks.id, ids), isNull(t.tasks.endedAt)))
}

async function landed(tx: WorkTx, transaction: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`select pg_xact_status(${transaction}::xid8) as status`)
  return rows[0]?.status === 'committed'
}

/** Change tasks, unless the canvas is deleted. Without an answer it is tried once more; who goes on trying after that
 *  hands in the same `tried` each time. */
export async function changeWork(
  canvasId: string,
  of: WorkOf,
  decide: DecideWork,
  tried: Tried = {},
): Promise<ChangedWork> {
  const change = () =>
    db.transaction(async (tx) =>
      (await holdCanvas(tx, canvasId)) ? changeWorkIn(tx, canvasId, of, decide, tried) : { stored: [], now: [] },
    )
  try {
    return await change()
  } catch (error) {
    if (answered(error)) throw error
    return change()
  }
}

/** `changeWork` as part of an operation's commit; `changed` hears what was stored. */
export function changeWorkWith(
  rows: RowBatch,
  canvasId: string,
  of: WorkOf,
  decide: DecideWork,
  changed: (work: ChangedWork) => void,
) {
  const tried: Tried = {}
  rows.inSteps(async (tx) => changed(await changeWorkIn(tx, canvasId, of, decide, tried)))
}

/** Has the agent said what it works on, or taken a card, and not finished it? */
export async function hasAnnouncedTask(canvasId: string, agent: Pick<Actor, 'name' | 'agentKey'>): Promise<boolean> {
  const announced = and(agentsTasks(canvasId, agent), eq(t.tasks.auto, false))
  return (await db.select({ id: t.tasks.id }).from(t.tasks).where(announced).limit(1)).length > 0
}

/* Tasks are read when they are asked for, never at boot. What a restart left half done is settled in the table first (settleInterruptedWork). */

function taskFromRow(row: typeof t.tasks.$inferSelect): AgentTask {
  return {
    id: row.id,
    agentName: row.agentName,
    ...(row.agentKey != null ? { agentKey: row.agentKey } : {}),
    ...(row.owner != null ? { owner: row.owner } : {}),
    color: row.color,
    status: row.status,
    startedAt: row.startedAt,
    ...(row.runStartedAt != null ? { runStartedAt: row.runStartedAt } : {}),
    ...(row.endedAt != null ? { endedAt: row.endedAt } : {}),
    ...(row.auto ? { auto: true } : {}),
    ...(row.progressDone != null && row.progressTotal != null
      ? { progress: { done: row.progressDone, total: row.progressTotal } }
      : {}),
    ...(row.queuedBy != null ? { queuedBy: row.queuedBy } : {}),
    ...(row.queuedByUserId != null ? { queuedByUserId: row.queuedByUserId } : {}),
    ...(row.claimedAt != null ? { claimedAt: row.claimedAt } : {}),
    ...(row.failedAt != null ? { failedAt: row.failedAt } : {}),
    ...(row.failureReason != null ? { failureReason: row.failureReason } : {}),
    ...(row.pipeline ? { pipeline: row.pipeline.split(',').filter(Boolean) } : {}),
    ...(row.stage != null ? { stage: row.stage } : {}),
    ...(row.attachments ? { attachments: row.attachments.split(',').filter(Boolean) } : {}),
    ...repoCardFields(row.kind, row.payload),
    ...scopeField(row.scope),
    ...(row.frameIds ? { frameIds: row.frameIds.split(',').filter(Boolean) } : {}),
    ...runnerField(row.runner),
    ...(row.reply != null ? { reply: row.reply } : {}),
    ...(row.ranOn != null ? { ranOn: row.ranOn } : {}),
  }
}

function feedbackFromRow(row: typeof t.feedback.$inferSelect): TaskFeedback {
  return {
    id: row.id,
    taskId: row.taskId,
    canvasId: row.canvasId,
    agentName: row.agentName,
    ...(row.targetAgent != null ? { targetAgent: row.targetAgent } : {}),
    from: row.fromName,
    ...(row.fromUserId != null ? { fromUserId: row.fromUserId } : {}),
    ...runnerField(row.runner),
    text: row.text,
    at: row.at,
    ...(row.deliveredAt != null ? { deliveredAt: row.deliveredAt } : {}),
    ...(row.claimedBy != null ? { claimedBy: row.claimedBy } : {}),
    ...(row.claimedByResident != null ? { claimedByResident: row.claimedByResident } : {}),
    ...(row.completedAt != null ? { completedAt: row.completedAt } : {}),
    ...(row.failedAt != null ? { failedAt: row.failedAt } : {}),
    ...(row.failureReason != null ? { failureReason: row.failureReason } : {}),
    ...(row.reply != null ? { reply: row.reply } : {}),
    ...(row.ranOn != null ? { ranOn: row.ranOn } : {}),
  }
}

/** A canvas's newest tasks (and every card not finished, however old: the cap bounds
 *  history, never open work), newest first. */
export async function readTasks(canvasId: string): Promise<AgentTask[]> {
  const [newest, cards] = await Promise.all([
    db.select().from(t.tasks).where(eq(t.tasks.canvasId, canvasId)).orderBy(desc(t.tasks.startedAt)).limit(LOG_CAP),
    db.select().from(t.tasks).where(openCards(canvasId)),
  ])
  const ids = new Set(newest.map((row) => row.id))
  const older = cards.filter((row) => !ids.has(row.id)).sort((a, b) => b.startedAt - a.startedAt)
  return [...newest, ...older].map(taskFromRow)
}

export async function readTask(canvasId: string, id: string): Promise<AgentTask | undefined> {
  const [row] = await db.select().from(t.tasks).where(oneTask(canvasId, id))
  return row && taskFromRow(row)
}

/** A canvas's cards that are not finished, newest first. */
export async function readOpenCards(canvasId: string): Promise<AgentTask[]> {
  return (await db.select().from(t.tasks).where(openCards(canvasId)).orderBy(desc(t.tasks.startedAt))).map(taskFromRow)
}

/* Feedback is never in memory: a look at it reads it, and a change is one write that answers what it stored or changed. */

const FEEDBACK_IS = {
  /* not handed to an agent yet */
  waiting: and(isNull(t.feedback.deliveredAt), isNull(t.feedback.failedAt)),
  failed: isNotNull(t.feedback.failedAt),
  any: undefined,
}

/** A canvas's newest feedback, newest first. */
export async function readFeedback(canvasId: string): Promise<TaskFeedback[]> {
  const rows = await db
    .select()
    .from(t.feedback)
    .where(eq(t.feedback.canvasId, canvasId))
    .orderBy(desc(t.feedback.at))
    .limit(LOG_CAP)
  return rows.map(feedbackFromRow)
}

/** A canvas's feedback not handed to an agent yet, oldest first, with the identity of the agent whose work it is about,
 *  from its task. */
export async function readWaitingFeedback(canvasId: string): Promise<TaskFeedback[]> {
  const rows = await db
    .select({ feedback: t.feedback, agentKey: t.tasks.agentKey })
    .from(t.feedback)
    .leftJoin(t.tasks, eq(t.tasks.id, t.feedback.taskId))
    .where(and(eq(t.feedback.canvasId, canvasId), FEEDBACK_IS.waiting))
    .orderBy(asc(t.feedback.at))
  return rows.map(({ feedback, agentKey }) => ({ ...feedbackFromRow(feedback), ...(agentKey ? { agentKey } : {}) }))
}

/** Store new feedback, unless its canvas is deleted. */
export function insertFeedback(feedback: TaskFeedback): Promise<TaskFeedback[]> {
  return db.transaction(async (tx) => {
    if (!(await holdCanvas(tx, feedback.canvasId))) return []
    const { from, runner, ...row } = feedback
    const values = storable({ ...row, fromName: from, runner: runner ? JSON.stringify(runner) : null })
    return (await tx.insert(t.feedback).values(values).returning()).map(feedbackFromRow)
  })
}

/** Change these entries, the ones that are still in this state. */
export async function changeFeedback(
  ids: string[],
  state: keyof typeof FEEDBACK_IS,
  set: Partial<typeof t.feedback.$inferInsert>,
): Promise<TaskFeedback[]> {
  const those = and(inArray(t.feedback.id, ids), FEEDBACK_IS[state])
  return (await db.update(t.feedback).set(storable(set)).where(those).returning()).map(feedbackFromRow)
}

/** The canvas a task is on, from its row. */
export async function taskCanvasId(taskId: string): Promise<string | undefined> {
  const [row] = await db.select({ canvasId: t.tasks.canvasId }).from(t.tasks).where(eq(t.tasks.id, taskId))
  return row?.canvasId
}

export async function readFeedbackEntry(id: string): Promise<TaskFeedback | undefined> {
  const [row] = await db.select().from(t.feedback).where(eq(t.feedback.id, id))
  return row && feedbackFromRow(row)
}

/** An agent that worked on a canvas: the user whose token it connected under, and when it last
 *  started a task there. */
export interface CanvasAgent {
  name: string
  owner: string | undefined
  lastAt: number
}

/** For the home list, per canvas: the agents that worked on it among its newest tasks, most recent first, and its
 *  unfinished tasks. */
export async function readAgentWork(
  canvasIds: readonly string[],
): Promise<Map<string, { agents: CanvasAgent[]; active: AgentTask[] }>> {
  const work = new Map(canvasIds.map((id) => [id, { agents: [] as CanvasAgent[], active: [] as AgentTask[] }]))
  if (!canvasIds.length) return work
  const ids = sql.join(
    canvasIds.map((id) => sql`${id}`),
    sql`, `,
  )
  const [agentRows, openRows] = await Promise.all([
    /* each canvas's newest tasks through (canvas_id, started_at): never its whole history */
    db.execute(sql`
      select n.canvas_id, n.agent_name, n.owner, max(n.started_at) as last_at
      from canvases c
      cross join lateral (
        select canvas_id, agent_name, owner, started_at from tasks
        where tasks.canvas_id = c.id order by tasks.started_at desc limit ${LOG_CAP}
      ) n
      where c.id in (${ids}) and n.agent_name <> ''
      group by n.canvas_id, n.agent_name, n.owner
      order by last_at desc`),
    /* through tasks_open_idx: unfinished tasks are a handful */
    db
      .select()
      .from(t.tasks)
      .where(and(inArray(t.tasks.canvasId, [...canvasIds]), isNull(t.tasks.endedAt), isNull(t.tasks.failedAt)))
      .orderBy(desc(t.tasks.startedAt)),
  ])
  for (const row of openRows) work.get(row.canvasId)?.active.push(taskFromRow(row))
  for (const row of (agentRows as unknown as { rows: Record<string, unknown>[] }).rows) {
    const agents = work.get(String(row.canvas_id))?.agents
    const name = String(row.agent_name)
    /* one entry per name, under the owner it last worked for */
    if (!agents || agents.some((seen) => seen.name === name)) continue
    agents.push({ name, owner: row.owner == null ? undefined : String(row.owner), lastAt: Number(row.last_at) })
  }
  return work
}

/** Canvases with an unfinished task: the ones a Live Activity can follow. */
export async function canvasesWithOpenTasks(): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ canvasId: t.tasks.canvasId })
    .from(t.tasks)
    .where(and(isNull(t.tasks.endedAt), isNull(t.tasks.failedAt)))
  return new Set(rows.map((row) => row.canvasId))
}

/** Of these canvases (every canvas, when not given), the ones with a card no agent has
 *  claimed yet that a resident agent may pick up: not a repo card queued for the person's own
 *  agent (`payload.outside`). */
export async function canvasesWithWaitingCards(canvasIds?: readonly string[]): Promise<Set<string>> {
  if (canvasIds && !canvasIds.length) return new Set()
  const rows = await db
    .select({ canvasId: t.tasks.canvasId, kind: t.tasks.kind, payload: t.tasks.payload })
    .from(t.tasks)
    .where(
      and(
        isNull(t.tasks.endedAt),
        isNull(t.tasks.failedAt),
        isNotNull(t.tasks.queuedBy),
        eq(t.tasks.agentName, ''),
        canvasIds ? inArray(t.tasks.canvasId, [...canvasIds]) : undefined,
      ),
    )
  return new Set(
    rows.filter((row) => !repoCardFields(row.kind, row.payload).payload?.outside).map((row) => row.canvasId),
  )
}

/** Of these canvases, the ones with a comment asking an agent for work that no agent took yet. */
export async function canvasesWithWaitingComments(canvasIds: readonly string[]): Promise<Set<string>> {
  if (!canvasIds.length) return new Set()
  const rows = await db
    .selectDistinct({ canvasId: t.comments.canvasId })
    .from(t.comments)
    .where(and(COMMENT_IS.waiting, inArray(t.comments.canvasId, [...canvasIds])))
  return new Set(rows.map((row) => row.canvasId))
}

/** Of these canvases, the ones with feedback not handed to an agent yet. */
export async function canvasesWithWaitingFeedback(canvasIds: readonly string[]): Promise<Set<string>> {
  if (!canvasIds.length) return new Set()
  const rows = await db
    .selectDistinct({ canvasId: t.feedback.canvasId })
    .from(t.feedback)
    .where(and(FEEDBACK_IS.waiting, inArray(t.feedback.canvasId, [...canvasIds])))
  return new Set(rows.map((row) => row.canvasId))
}

/**
 * At boot, before anything reads a canvas's tasks: work the last process left half done ends
 * the way a person can see. A status task still open closes (no agent of that process will
 * post again); a server-side job (an import) it was running fails, its last word saying so; a
 * card an agent had claimed pauses as failed for a person to retry. Feedback an agent had
 * taken and not finished fails too, retryable.
 */
export async function settleInterruptedWork(now = Date.now()): Promise<void> {
  const stopped = 'The agent stopped before finishing. Retry when you are ready.'
  const [openTasks, takenFeedback] = await Promise.all([
    db
      .select({
        id: t.tasks.id,
        agentName: t.tasks.agentName,
        queuedBy: t.tasks.queuedBy,
        failedAt: t.tasks.failedAt,
        failureReason: t.tasks.failureReason,
      })
      .from(t.tasks)
      .where(isNull(t.tasks.endedAt)),
    db
      .select({ id: t.feedback.id, claimedBy: t.feedback.claimedBy, claimedByResident: t.feedback.claimedByResident })
      .from(t.feedback)
      .where(and(isNotNull(t.feedback.deliveredAt), isNull(t.feedback.completedAt), isNull(t.feedback.failedAt))),
  ])
  const closed: string[] = []
  const claimedCards: string[] = []
  const writes: Promise<unknown>[] = []
  for (const row of openTasks) {
    if (row.queuedBy != null) {
      if (row.agentName && row.failedAt == null) claimedCards.push(row.id)
    } else if (isJobWorker(row.agentName)) {
      const status = `${row.agentName} was interrupted by a server restart — start it again`
      writes.push(
        db
          .update(t.tasks)
          .set({ endedAt: now, status, failedAt: row.failedAt ?? now, failureReason: row.failureReason ?? status })
          .where(eq(t.tasks.id, row.id)),
      )
    } else closed.push(row.id)
  }
  if (closed.length) writes.push(db.update(t.tasks).set({ endedAt: now }).where(inArray(t.tasks.id, closed)))
  if (claimedCards.length)
    writes.push(
      db.update(t.tasks).set({ failedAt: now, failureReason: stopped }).where(inArray(t.tasks.id, claimedCards)),
    )
  /* a resident run's claim (or, from before claims recorded it, a built-in agent's) is this
     process's own run; any other claim was an outside agent's, cut off from this server */
  const resident = takenFeedback.filter(
    (row) => row.claimedByResident ?? roleByAgentName(row.claimedBy ?? undefined, AGENT_ROLES) != null,
  )
  const outside = takenFeedback.filter((row) => !resident.includes(row))
  const failFeedback = (rows: { id: string }[], failureReason: string) => {
    const ids = rows.map((row) => row.id)
    if (ids.length)
      writes.push(db.update(t.feedback).set({ failedAt: now, failureReason }).where(inArray(t.feedback.id, ids)))
  }
  failFeedback(resident, stopped)
  failFeedback(outside, 'Interrupted by a server restart. Retry when you are ready.')
  await Promise.all(writes)
}

/* Comments are never in memory: a look at them reads them, and a change is one write that takes a comment only while it
   is as the change expects. */

/** How many comments of a canvas are shown, newest first. */
const COMMENTS_SHOWN = 100

const COMMENT_IS = {
  open: isNull(t.comments.resolvedAt),
  /* asks an agent for work that no agent took yet */
  waiting: and(
    eq(t.comments.forAgent, true),
    isNull(t.comments.claimedBy),
    isNull(t.comments.failedAt),
    isNull(t.comments.resolvedAt),
  ),
  failed: and(isNotNull(t.comments.failedAt), isNull(t.comments.resolvedAt)),
  /* still anchored by a positional CSS path from before element ids */
  unstamped: isNotNull(t.comments.selector),
}

/** The conversation a comment belongs to: its root and the replies. */
function threadOf({ canvasId, id, parentId }: Pick<ElementComment, 'canvasId' | 'id' | 'parentId'>) {
  const rootId = parentId ?? id
  return and(eq(t.comments.canvasId, canvasId), or(eq(t.comments.id, rootId), eq(t.comments.parentId, rootId)))
}

function commentOf(row: typeof t.comments.$inferSelect): ElementComment {
  return {
    id: row.id,
    canvasId: row.canvasId,
    ...(row.frameId != null ? { frameId: row.frameId } : {}),
    ...(row.elementId != null ? { elementId: row.elementId } : {}),
    ...(row.elementOrigin != null ? { elementOrigin: row.elementOrigin } : {}),
    snippet: row.snippet,
    ...(row.pageId != null ? { pageId: row.pageId } : {}),
    ...(row.x != null ? { x: row.x } : {}),
    ...(row.y != null ? { y: row.y } : {}),
    from: row.fromName,
    ...(row.fromUserId != null ? { fromUserId: row.fromUserId } : {}),
    text: row.text,
    at: row.at,
    ...(row.forAgent ? { forAgent: true } : {}),
    ...(row.authorKind ? { authorKind: row.authorKind } : {}),
    ...(row.editedAt != null ? { editedAt: row.editedAt } : {}),
    ...(row.targetAgent != null ? { targetAgent: row.targetAgent } : {}),
    ...(row.claimedBy != null ? { claimedBy: row.claimedBy } : {}),
    ...(row.claimedAt != null ? { claimedAt: row.claimedAt } : {}),
    ...(row.failedAt != null ? { failedAt: row.failedAt } : {}),
    ...(row.failureReason != null ? { failureReason: row.failureReason } : {}),
    ...(row.resolvedBy != null ? { resolvedBy: row.resolvedBy } : {}),
    ...(row.resolvedAt != null ? { resolvedAt: row.resolvedAt } : {}),
    ...(row.parentId != null ? { parentId: row.parentId } : {}),
  }
}

/** A canvas's newest `COMMENTS_SHOWN` comments, newest first. */
export async function readComments(canvasId: string): Promise<ElementComment[]> {
  const rows = await db
    .select()
    .from(t.comments)
    .where(eq(t.comments.canvasId, canvasId))
    .orderBy(desc(t.comments.at))
    .limit(COMMENTS_SHOWN)
  return rows.map(commentOf)
}

export async function readComment(id: string): Promise<ElementComment | undefined> {
  const [row] = await db.select().from(t.comments).where(eq(t.comments.id, id))
  return row && commentOf(row)
}

/** The whole conversation a comment belongs to, oldest first. */
export async function readThread(comment: ElementComment): Promise<ElementComment[]> {
  const rows = await db.select().from(t.comments).where(threadOf(comment)).orderBy(asc(t.comments.at))
  return rows.map(commentOf)
}

/** A canvas's comments that ask an agent for work no agent took yet, oldest first. */
export async function readWaitingComments(canvasId: string): Promise<ElementComment[]> {
  const waiting = and(eq(t.comments.canvasId, canvasId), COMMENT_IS.waiting)
  const rows = await db.select().from(t.comments).where(waiting).orderBy(asc(t.comments.at))
  return rows.map(commentOf)
}

/* Each write answers the comments it stored or changed, as they are now. */

/** The columns of a comment's `CommentPlace`. */
const COMMENT_PLACE = {
  frameId: t.comments.frameId,
  elementId: t.comments.elementId,
  elementOrigin: t.comments.elementOrigin,
  snippet: t.comments.snippet,
  pageId: t.comments.pageId,
  x: t.comments.x,
  y: t.comments.y,
}

/** Store a new comment, unless its canvas is deleted. A reply goes where its thread is by now, later than all of it
 *  (`at` puts a thread in order), and there is none once the thread is resolved. */
export function insertComment(comment: ElementComment): Promise<ElementComment[]> {
  return db.transaction(async (tx) => {
    if (!(await holdCanvas(tx, comment.canvasId))) return []
    const { from, ...row } = comment
    let place: Partial<typeof t.comments.$inferInsert> = {}
    if (comment.parentId) {
      const root = and(eq(t.comments.id, comment.parentId), COMMENT_IS.open)
      /* locked, so the thread is neither resolved nor moved until the reply is in it */
      const [thread] = await tx.select(COMMENT_PLACE).from(t.comments).where(root).for('update')
      if (!thread) return []
      place = thread
    }
    const next = tx
      .select({ at: sql`max(${t.comments.at}) + 1` })
      .from(t.comments)
      .where(threadOf(comment))
    const rows = await tx
      .insert(t.comments)
      .values({
        ...storable({ ...row, fromName: from }),
        ...place,
        at: sql`greatest(${comment.at}::bigint, (${next}))`,
      })
      .returning()
    return rows.map(commentOf)
  })
}

/** Change these comments, the ones that are still in this state. */
export async function changeComments(
  ids: string[],
  state: keyof typeof COMMENT_IS,
  set: Partial<typeof t.comments.$inferInsert>,
): Promise<ElementComment[]> {
  const those = and(inArray(t.comments.id, ids), COMMENT_IS[state])
  const rows = await db.update(t.comments).set(storable(set)).where(those).returning()
  return rows.map(commentOf)
}

/** Reword a comment, unless it was resolved or edited since it was read. */
export async function rewordComment({ id, at, editedAt }: ElementComment, text: string): Promise<ElementComment[]> {
  const asRead = editedAt === undefined ? isNull(t.comments.editedAt) : eq(t.comments.editedAt, editedAt)
  const rows = await db
    .update(t.comments)
    .set(storable({ text, editedAt: Math.max(Date.now(), (editedAt ?? at) + 1) }))
    .where(and(eq(t.comments.id, id), COMMENT_IS.open, asRead))
    .returning()
  return rows.map(commentOf)
}

/** Wait for a reply on its way to this comment's thread, which holds the same lock: the next statement sees it. */
const lockComment = (tx: Pick<Db, 'select'>, id: string) =>
  tx.select({ id: t.comments.id }).from(t.comments).where(eq(t.comments.id, id)).for('update')

/** Take a whole thread to another place. */
export function moveThread(root: ElementComment, anchor: CommentPlace): Promise<ElementComment[]> {
  const nowhere = {
    frameId: null,
    elementId: null,
    elementOrigin: null,
    selector: null,
    pageId: null,
    x: null,
    y: null,
  }
  return db.transaction(async (tx) => {
    await lockComment(tx, root.id)
    const place = storable({ ...nowhere, ...anchor })
    const rows = await tx.update(t.comments).set(place).where(threadOf(root)).returning()
    return rows.map(commentOf)
  })
}

/** Resolve a comment, and with a root the open replies under it. */
export function resolveComments(comment: ElementComment, by: string): Promise<ElementComment[]> {
  const closing = and(comment.parentId ? eq(t.comments.id, comment.id) : threadOf(comment), COMMENT_IS.open)
  return db.transaction(async (tx) => {
    await lockComment(tx, comment.id)
    const rows = await tx.update(t.comments).set({ resolvedBy: by, resolvedAt: Date.now() }).where(closing).returning()
    return rows.map(commentOf)
  })
}

/** A comment still anchored by a positional CSS path, from before element ids. */
export interface LegacyComment {
  id: string
  frameId: string
  selector: string
}

/** At boot: a request an agent had claimed but not finished when the process stopped will not
 *  be finished, so it is failed, for the person to retry. Then the comments still anchored the old way. */
async function bootComments(): Promise<LegacyComment[]> {
  await db
    .update(t.comments)
    .set({ failedAt: Date.now(), failureReason: 'The agent stopped before finishing. Retry when you are ready.' })
    .where(and(isNotNull(t.comments.claimedBy), isNull(t.comments.resolvedAt), isNull(t.comments.failedAt)))
  const legacy = await db
    .select({ id: t.comments.id, frameId: t.comments.frameId, selector: t.comments.selector })
    .from(t.comments)
    .where(
      and(isNull(t.comments.elementId), isNotNull(t.comments.frameId), notInArray(t.comments.selector, ['', 'body'])),
    )
  return legacy.flatMap(({ id, frameId, selector }) => (frameId && selector ? [{ id, frameId, selector }] : []))
}

/* Activity lines are never held in memory: each is written here and sent to the canvas's room
   as it happens, and read back from the table when something shows them (the Activity tab, the
   home feed). */

function activityItem(row: typeof t.activity.$inferSelect): ActivityItem {
  return {
    id: row.id,
    actorName: row.actorName,
    actorKind: row.actorKind as ActivityItem['actorKind'],
    actorColor: row.actorColor,
    message: row.message,
    ...(row.frameId != null ? { frameId: row.frameId } : {}),
    at: row.at,
  }
}

/** A canvas's newest activity lines, newest first. A line is stored before its room hears of it, so
 *  a reader who joined after that still gets it. */
export async function readActivity(canvasId: string, limit: number): Promise<ActivityItem[]> {
  const rows = await db
    .select()
    .from(t.activity)
    .where(eq(t.activity.canvasId, canvasId))
    .orderBy(desc(t.activity.at))
    .limit(limit)
  return rows.map(activityItem)
}

/** The newest activity lines across these canvases, newest first, each with its canvas. */
export async function readRecentActivity(
  canvasIds: readonly string[],
  limit: number,
): Promise<(ActivityItem & { canvasId: string })[]> {
  if (!canvasIds.length) return []
  /* each canvas's newest few through (canvas_id, at), then the newest of those: never every row */
  const result = await db.execute(sql`
    select a.id, a.canvas_id, a.actor_name, a.actor_kind, a.actor_color, a.message, a.frame_id, a.at
    from canvases c
    cross join lateral (
      select * from activity where activity.canvas_id = c.id order by activity.at desc limit ${limit}
    ) a
    where c.id in (${sql.join(
      canvasIds.map((id) => sql`${id}`),
      sql`, `,
    )})
    order by a.at desc
    limit ${limit}`)
  const rows = (result as unknown as { rows: Record<string, unknown>[] }).rows
  return rows.map((row) => ({
    ...activityItem({
      id: String(row.id),
      canvasId: String(row.canvas_id),
      actorName: String(row.actor_name),
      actorKind: String(row.actor_kind),
      actorColor: String(row.actor_color),
      message: String(row.message),
      frameId: row.frame_id == null ? null : String(row.frame_id),
      at: Number(row.at),
    }),
    canvasId: String(row.canvas_id),
  }))
}

export function saveActivity(rows: RowBatch, canvasId: string, item: ActivityItem) {
  rows.put(t.activity, {
    id: item.id,
    canvasId,
    actorName: item.actorName,
    actorKind: item.actorKind,
    actorColor: item.actorColor,
    message: item.message,
    frameId: item.frameId ?? null,
    at: item.at,
  })
}

/** What this module has waiting for the database, counted: frames not yet stored (on their
 *  debounce, in flight or failed), queued version and component writes, the background writes in
 *  flight (`swallow`), and the ones callers await (`awaited`: every operation's commit, canvas and
 *  page copies). */
export function pendingWrites() {
  return {
    frames: frameQueue.dirtyCount(),
    versions: versionCount(),
    components: componentCount(),
    ...writeCounts(),
  }
}

/** Shutdown: every write this module has waiting, landed, and what was waiting when it began.
 *  A component write waiting out a retry gets its last try at once, every dirty frame is written
 *  (a failed one included, not only the debounced ones), then `settleWrites` waits for the rest,
 *  the operations still being stored among them, again while one leaves another behind. */
export async function flush(getFrame: (id: string) => Frame | undefined): Promise<ReturnType<typeof pendingWrites>> {
  const waiting = pendingWrites()
  /* a frame's row waits for its canvas's component writes (it may hold references to them),
     and must not sit out a retry's wait behind one */
  stopRetryDelays()
  await frameQueue.drain(getFrame, true)
  await settleWrites(getFrame)
  return waiting
}

/** The writes this module has waiting, landed: the last part of `flush`, and for tests
 *  (`POST /test/settle-writes`, behind DOOP_TEST_HOOKS) a way to read stored state or restart the
 *  server without sleeping past FRAME_DEBOUNCE_MS. A debounced frame row is written now instead of
 *  when its timer fires; then queued version and component writes, every background write
 *  (`swallow`) and the writes callers await (`awaited`) are awaited, again while one leaves another
 *  behind. On its own it leaves the server as it runs: a failed component write keeps its retry
 *  wait (up to 35 s), a frame whose write failed is not tried again, and actor content is not
 *  drained. */
export async function settleWrites(getFrame: (id: string) => Frame | undefined): Promise<void> {
  const idle = () => {
    const { background, awaited } = writeCounts()
    return !frameQueue.scheduled() && !versionCount() && !componentCount() && !background && !awaited
  }
  for (let round = 0; round < 20; round++) {
    await frameQueue.drain(getFrame, false)
    await pendingVersionWrites(() => true)
    await pendingComponentWrites()
    await waitForWrites()
    if (idle()) return
  }
  throw new Error('database writes kept coming after 20 rounds')
}

/* ------------------------------------------------------------------ */
/* Boot hydration                                                     */
/* ------------------------------------------------------------------ */

export interface Hydrated {
  /** `backfillElementIds` turns the path of each into a stamp */
  legacyComments: LegacyComment[]
}

const LOG_CAP = 100

/** What boot reads: no canvas (each is read when something opens it, `store.open`), only the
 *  comments still anchored the old way. */
export async function hydrate(): Promise<Hydrated> {
  const legacyComments = await bootComments()
  /* earlier revisions are read per canvas when something needs them (store.loadRevisions) */
  forgetRevisionsFiled()
  return { legacyComments }
}

/** Has the database any canvas at all? What boot asks before it seeds or imports, since it reads
 *  no canvas. */
export async function anyCanvas(): Promise<boolean> {
  const [row] = await db.select({ id: t.canvases.id }).from(t.canvases).limit(1)
  return row !== undefined
}

/** One canvas: its row, its frames without their HTML, members, components, tokens, guidelines and
 *  what it has published (publication.ts).
 *  What `store.open` reads for a canvas that is not in memory. Undefined when it has no row. */
export async function readCanvas(canvasId: string): Promise<Canvas | undefined> {
  const [[c], frameRows, guidelineRows, componentRows, tokenRows, memberRows, libraryRows] = await Promise.all([
    db.select().from(t.canvases).where(eq(t.canvases.id, canvasId)),
    /* every column but html: frame HTML is most of the database and loads
       per canvas when something needs it (store.load) */
    db.select(frameMetaColumns).from(t.frames).where(eq(t.frames.canvasId, canvasId)),
    db.select().from(t.guidelines).where(eq(t.guidelines.canvasId, canvasId)).orderBy(t.guidelines.name),
    db.select().from(t.components).where(eq(t.components.canvasId, canvasId)).orderBy(t.components.name),
    db
      .select()
      .from(t.designTokens)
      .where(eq(t.designTokens.canvasId, canvasId))
      .orderBy(t.designTokens.order, t.designTokens.name),
    db.select().from(t.canvasMembers).where(eq(t.canvasMembers.canvasId, canvasId)).orderBy(t.canvasMembers.addedAt),
    db
      .select()
      .from(t.libraryComponents)
      .where(eq(t.libraryComponents.canvasId, canvasId))
      .orderBy(t.libraryComponents.name),
  ])

  if (!c) return undefined
  const canvas: Canvas = {
    id: c.id,
    name: c.name,
    pages: c.pages ?? undefined,
    ...(c.guides?.length ? { guides: c.guides } : {}),
    ...(c.printColors?.length ? { printColors: c.printColors } : {}),
    ...(c.tokenThemes?.length ? { tokenThemes: c.tokenThemes } : {}),
    ...(!c.decisionCaptureEnabled ? { decisionCaptureEnabled: false } : {}),
    ownerId: c.ownerId ?? undefined,
    /* 'view' / 'comment' / 'edit'; null and anything unknown read as private */
    linkAccess: storedLinkAccess(c.linkAccess),
    ...(c.publishedAt != null ? { publishedAt: c.publishedAt } : {}),
    ...(c.description ? { description: c.description } : {}),
    ...(isCommunityCategory(c.category) ? { category: c.category } : {}),
    ...(c.copyCount ? { copyCount: c.copyCount } : {}),
    ...(c.workspaceId ? { workspaceId: c.workspaceId } : {}),
    ...(c.workspaceId && c.folderId ? { folderId: c.folderId } : {}),
    ...(c.frameStore === 'actor' ? { frameStore: 'actor' as const } : {}),
    ...(c.thumbnailFrameId ? { thumbnailFrameId: c.thumbnailFrameId } : {}),
    ...(c.previewFrameId != null ? { previewFrameId: c.previewFrameId } : {}),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    frames: [],
  }
  for (const m of memberRows) {
    ;(canvas.memberIds ??= []).push(m.userId)
    if (m.role === 'view' || m.role === 'comment') canvas.memberRoles = { ...canvas.memberRoles, [m.userId]: m.role }
  }
  for (const f of frameRows) {
    /* rows written before shared/frameFields.ts `frameRowFields` may hold false or a turn of 0 */
    const frame = normalizeFrameFields(f) as Frame
    unloadHtml(frame)
    canvas.frames.push(frame)
  }
  canvas.frames.sort(byStack)
  /* canvas-actors: its frames come from their rows like any other; the actor is read on load */
  noteActorCanvases([canvas])
  for (const row of componentRows) {
    const { canvasId: _canvasId, code, source, communityOrigin, status, deletedAt, deletedBy, renderRev, ...def } = row
    const read: ComponentDef = {
      ...def,
      ...(renderRev != null && renderRev < def.rev ? { renderRev } : {}),
      history: [],
      ...(code ? { code } : {}),
      ...(source ? { source } : {}),
      ...(communityOrigin ? { communityOrigin } : {}),
      ...(status === 'deleted' ? { status, deletedAt: deletedAt ?? def.updatedAt, deletedBy: deletedBy ?? '' } : {}),
    }
    noteStored(read)
    ;(canvas.components ??= []).push(read)
  }
  setPublication(
    canvas,
    libraryRows.map(({ code, nested, ...row }) => ({
      ...row,
      ...(code ? { code } : {}),
      ...(nested ? { nested } : {}),
    })),
  )
  for (const g of guidelineRows) {
    ;(canvas.guidelines ??= []).push({
      name: g.name,
      markdown: g.markdown,
      ...(g.title != null ? { title: g.title } : {}),
      updatedAt: g.updatedAt,
      updatedBy: g.updatedBy,
      ...(g.x != null ? { x: g.x } : {}),
      ...(g.y != null ? { y: g.y } : {}),
    })
  }
  for (const row of tokenRows) {
    ;(canvas.tokens ??= []).push({
      name: row.name,
      type: row.type as TokenType,
      value: row.value,
      ...(row.themes && Object.keys(row.themes).length ? { themes: row.themes } : {}),
      ...(row.description != null ? { description: row.description } : {}),
      order: row.order,
      updatedAt: row.updatedAt,
      updatedBy: row.updatedBy,
    })
  }
  return canvas
}

/** The canvas a frame is on, from its row: for a route or tool that names a frame of a canvas
 *  that is not in memory (`store.openFrame`). */
export async function frameCanvasId(frameId: string): Promise<string | undefined> {
  const [row] = await db.select({ canvasId: t.frames.canvasId }).from(t.frames).where(eq(t.frames.id, frameId))
  return row?.canvasId
}

/** Is a write of this canvas on its way (an operation being stored, a frame, a version, a
 *  component), or a frame's or component's given up? Then memory holds what the tables do not, and
 *  the canvas stays in memory (`store.evictIdle`). */
export function canvasWritesPending(canvas: Canvas): boolean {
  if (committing(canvas.id) || hasVersionWrites(canvas.id)) return true
  for (const of of frameDeletes.values()) if (of === canvas.id) return true
  return componentWritePending(canvas.id) || canvas.frames.some((frame) => frameWritePending(frame.id))
}

/** A canvas's newest `LOG_CAP` decisions, newest first. */
export async function readDecisions(canvasId: string): Promise<DesignDecision[]> {
  const rows = await db
    .select()
    .from(t.decisions)
    .where(eq(t.decisions.canvasId, canvasId))
    .orderBy(desc(t.decisions.at))
    .limit(LOG_CAP)
  return rows.map(decisionOf)
}

/** Does the canvas have a decision in exactly these words? */
export async function hasDecision(canvasId: string, text: string): Promise<boolean> {
  const same = and(eq(t.decisions.canvasId, canvasId), eq(t.decisions.text, text))
  return (await db.select({ id: t.decisions.id }).from(t.decisions).where(same).limit(1)).length > 0
}

const decisionOf = (row: typeof t.decisions.$inferSelect): DesignDecision => ({
  id: row.id,
  text: row.text,
  ...(row.summary != null ? { summary: row.summary } : {}),
  source: row.source as DesignDecision['source'],
  ...(row.frameId != null ? { frameId: row.frameId } : {}),
  from: row.fromName,
  ...(row.agentName != null ? { agentName: row.agentName } : {}),
  at: row.at,
  ...(row.distilledAt != null ? { distilledAt: row.distilledAt } : {}),
})

/** A canvas's newest `LOG_CAP` suggested rules, newest first. */
export async function readProposals(canvasId: string): Promise<MemoryProposal[]> {
  const rows = await db
    .select()
    .from(t.memoryProposals)
    .where(eq(t.memoryProposals.canvasId, canvasId))
    .orderBy(desc(t.memoryProposals.at))
    .limit(LOG_CAP)
  return rows.map(proposalOf)
}

const proposalOf = (row: typeof t.memoryProposals.$inferSelect): MemoryProposal => ({
  id: row.id,
  guideName: row.guideName,
  ...(row.guideTitle != null ? { guideTitle: row.guideTitle } : {}),
  rule: row.rule,
  rationale: row.rationale,
  basedOn: row.basedOn.split(',').filter(Boolean),
  at: row.at,
  status: row.status as MemoryProposal['status'],
  ...(row.resolvedBy != null ? { resolvedBy: row.resolvedBy } : {}),
  ...(row.resolvedAt != null ? { resolvedAt: row.resolvedAt } : {}),
})

/** How many style guides each of these canvases has, from the table: for a list whose canvases
 *  are not all in memory (a canvas leaves memory only once its writes have landed). */
export async function guidelineCounts(canvasIds: readonly string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  if (!canvasIds.length) return counts
  const rows = await db
    .select({ canvasId: t.guidelines.canvasId, n: sql<number>`count(*)::int` })
    .from(t.guidelines)
    .where(inArray(t.guidelines.canvasId, [...canvasIds]))
    .groupBy(t.guidelines.canvasId)
  for (const row of rows) counts.set(row.canvasId, Number(row.n))
  return counts
}

/** One-time import of the pre-DB data/store.json so existing canvases survive. */
export async function importLegacyJson(): Promise<Canvas[] | null> {
  const file = path.join(process.cwd(), 'data', 'store.json')
  let parsed: Canvas[]
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null
  for (const c of parsed) {
    await db
      .insert(t.canvases)
      .values({ id: c.id, name: c.name, createdAt: c.createdAt, updatedAt: c.updatedAt })
      .onConflictDoNothing()
    for (const f of c.frames) await frameQueue.writeFrame(f)
  }
  fs.renameSync(file, `${file}.imported`)
  console.log(`[db] imported ${parsed.length} canvas(es) from legacy store.json`)
  return parsed
}
