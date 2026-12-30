import { isWidePreview } from '../../shared/canvasPreview.ts'
import type { Canvas, CanvasMeta, ClientMessage } from '../../shared/types.ts'
import { higherRole, roleAllows, type CanvasRole } from '../../shared/canvasRole.ts'
import {
  accessRole,
  canvasRoleOf,
  folderRoleAllows,
  higherFolderRole,
  topFolder,
  type FolderRole,
} from '../../shared/folders.ts'
import {
  accessOn,
  personAccess,
  readCanvasesAccess,
  readCanvasesReaching,
  readListedFrames,
  readPeopleAccess,
  type CanvasAccess,
  type FolderNode,
  type PersonAccess,
} from './accessReads.ts'
import { store } from '../canvas/store.ts'

/**
 * Check the role required for the operation. Read access alone can come from a view link. Creating a workspace
 * canvas grants no lasting right to it after workspace access is lost.
 */
/**
 * Never grant instance admins blanket canvas access here. MCP agents using their OAuth tokens share this gate.
 * Admin impersonation has a separate audit trail.
 */
export function isAdmin(user: { role?: string | null } | undefined): boolean {
  return user?.role === 'admin'
}

/** What this person may do on this canvas, or null for no access at all. */
function roleFrom(person: PersonAccess | undefined, canvas: CanvasAccess | undefined): CanvasRole | null {
  if (!canvas) return null
  if (!canvas.ownerId) return 'edit'
  if (!person) return null
  return higherRole(durableFrom(person, canvas), sharedLinkLevel(canvas))
}

/** What this person may do on this canvas for good — as its owner, an invited
 *  member, or through its workspace and folder — never counting the share link. */
function durableFrom(person: PersonAccess | undefined, canvas: CanvasAccess | undefined): CanvasRole | null {
  if (!person || !canvas?.ownerId) return null
  const invited = canvas.invites.get(person.userId) ?? null
  /* a personal canvas, or one whose workspace is gone, is its owner's */
  if (!canvas.workspaceId) return canvas.ownerId === person.userId ? 'edit' : invited
  const role = workspaceRoleOn(person, canvas)
  return higherRole(role && canvasRoleOf(role), invited)
}

/** A workspace role can grant access independently of a canvas invitation. */
function workspaceRoleOn(
  person: PersonAccess,
  canvas: Pick<CanvasAccess, 'workspaceId' | 'folderId'>,
): FolderRole | null {
  const role = canvas.workspaceId ? person.workspaces.get(canvas.workspaceId) : undefined
  if (!role) return null
  if (role !== 'member') return 'approve'
  return canvas.folderId ? memberFolderRole(person, canvas.folderId, canvas.workspaceId) : 'edit'
}

/** Subfolders inherit access from their top-level folder. */
function memberFolderRole(person: PersonAccess, folderId: string, workspaceId?: string): FolderRole | null {
  const root = topFolder(person.folders, folderId)
  /* a folder of another workspace than the canvas's gives nothing either */
  if (!root || (workspaceId !== undefined && root.workspaceId !== workspaceId)) return null
  return higherFolderRole(accessRole(root.access), person.grants.get(root.id) ?? null)
}

/** Enforce workspace policy even if a stale row still grants link access. */
function sharedLinkLevel(canvas: CanvasAccess): 'view' | 'comment' | 'edit' | null {
  if (canvas.linkSharing === 'off' || canvas.linkAccess === 'none') return null
  return canvas.linkAccess
}

/** Approval can require additional workspace rights even for editors. */
function approverFrom(person: PersonAccess | undefined, canvas: CanvasAccess | undefined): boolean {
  if (!canvas || !roleAllows(roleFrom(person, canvas), 'edit')) return false
  if (!canvas.workspaceId || canvas.approvals !== 'approvers') return true
  return !!person && workspaceRoleOn(person, canvas) === 'approve'
}

/** A signed-out visitor can only view a shared canvas. Ownerless legacy canvases require sign-in. */
function guestRoleFrom(canvas: CanvasAccess | undefined): 'view' | null {
  if (!canvas?.ownerId) return null
  return sharedLinkLevel(canvas) ? 'view' : null
}

/** The canvas's access as the database has it; undefined when it has no row. */
async function canvasAccess(canvas: Pick<Canvas, 'id'>): Promise<CanvasAccess | undefined> {
  return (await readCanvasesAccess([canvas.id])).get(canvas.id)
}

/** The person and the canvas, for one decision (accessReads.ts `accessOn`). */
async function both(
  userId: string | undefined,
  canvas: Pick<Canvas, 'id'>,
): Promise<[PersonAccess | undefined, CanvasAccess | undefined]> {
  if (!userId) return [undefined, await canvasAccess(canvas)]
  return accessOn(userId, canvas.id)
}

/** What this user may do on this canvas, or null for no access at all. Only its id is read: a
 *  canvas this server does not hold is decided from its row like any other. */
export async function canvasRole(userId: string | undefined, canvas: Pick<Canvas, 'id'>): Promise<CanvasRole | null> {
  return roleFrom(...(await both(userId, canvas)))
}

/* Only visitors without durable access are missing from canvasesFor() on
   a later ban. Decide this from the same database read as the ticket role. */
export async function actorTicketAccess(userId: string, canvas: Pick<Canvas, 'id'>) {
  const [person, access] = await both(userId, canvas)
  return { role: roleFrom(person, access), visitor: !durableFrom(person, access) }
}

/** The role and whether they may approve, from one read: what a room connection and the canvas
 *  page are told. Signed out, a guest's role. */
export async function canvasAccessFor(
  userId: string | undefined,
  canvas: Canvas,
): Promise<{ role: CanvasRole | null; approver: boolean }> {
  const [person, access] = await both(userId, canvas)
  if (!person) return { role: guestRoleFrom(access), approver: false }
  return { role: roleFrom(person, access), approver: approverFrom(person, access) }
}

/** A signed-out visitor's role on the canvas (guestRoleFrom). */
export async function guestCanvasRole(canvas: Pick<Canvas, 'id'>): Promise<'view' | null> {
  return guestRoleFrom(await canvasAccess(canvas))
}

/** May this user read the canvas (open it, join its room, see its frames)? */
export async function canAccessCanvas(userId: string | undefined, canvas: Canvas): Promise<boolean> {
  return (await canvasRole(userId, canvas)) !== null
}

/** May this user comment, reply, resolve and react? */
export async function canCommentCanvas(userId: string | undefined, canvas: Canvas): Promise<boolean> {
  return roleAllows(await canvasRole(userId, canvas), 'comment')
}

/** May this user change the canvas: frames, pages, docs, assets, imports,
 *  agent work, approvals, versions? */
export async function canEditCanvas(userId: string | undefined, canvas: Canvas): Promise<boolean> {
  return roleAllows(await canvasRole(userId, canvas), 'edit')
}

/** May this user mark the canvas's frames approved (approverFrom)? */
export async function canApproveCanvas(userId: string | undefined, canvas: Canvas): Promise<boolean> {
  return approverFrom(...(await both(userId, canvas)))
}

/** Access that outlives a visit must exclude grants from share links. */
export async function hasDurableCanvasAccess(
  userId: string | undefined,
  canvas: Pick<Canvas, 'id'>,
  need: CanvasRole = 'edit',
): Promise<boolean> {
  return roleAllows(durableFrom(...(await both(userId, canvas))), need)
}

/** Which of these people have the canvas for good, at `need` at least: one read of the canvas and
 *  one of the people, whatever their number. */
export async function durableHolders(
  userIds: readonly string[],
  canvas: Canvas,
  need: CanvasRole = 'edit',
): Promise<string[]> {
  const [people, access] = await Promise.all([readPeopleAccess(userIds), canvasAccess(canvas)])
  return userIds.filter((id) => roleAllows(durableFrom(people.get(id), access), need))
}

/** Which of these people may read the canvas at all, share link included. */
export async function readersOf(userIds: readonly string[], canvas: Canvas): Promise<string[]> {
  const [people, access] = await Promise.all([readPeopleAccess(userIds), canvasAccess(canvas)])
  return userIds.filter((id) => roleFrom(people.get(id), access) !== null)
}

export async function connectionsAccess(
  connections: readonly { canvasId: string; userId?: string }[],
): Promise<{ role: CanvasRole | null; approver: boolean }[]> {
  const [canvases, people] = await Promise.all([
    readCanvasesAccess(connections.map(({ canvasId }) => canvasId)),
    readPeopleAccess(connections.flatMap(({ userId }) => (userId ? [userId] : []))),
  ])
  return connections.map(({ canvasId, userId }) => {
    const access = canvases.get(canvasId)
    const person = userId ? people.get(userId) : undefined
    if (!person) return { role: guestRoleFrom(access), approver: false }
    return { role: roleFrom(person, access), approver: approverFrom(person, access) }
  })
}

export async function canvasesAllowing(
  userId: string | undefined,
  canvasIds: readonly string[],
  need: CanvasRole = 'view',
): Promise<Set<string>> {
  return decideEach(userId, canvasIds, (person, canvas) => roleAllows(roleFrom(person, canvas), need))
}

/** Which of these canvases this person has for good at `need` at least (edit unless asked): as
 *  `canvasesAllowing`, never counting a share link (`hasDurableCanvasAccess`). */
export async function canvasesHeld(
  userId: string | undefined,
  canvasIds: readonly string[],
  need: CanvasRole = 'edit',
): Promise<Set<string>> {
  return decideEach(userId, canvasIds, (person, canvas) => roleAllows(durableFrom(person, canvas), need))
}

async function decideEach(
  userId: string | undefined,
  canvasIds: readonly string[],
  allows: (person: PersonAccess, canvas: CanvasAccess) => boolean,
): Promise<Set<string>> {
  if (!userId || !canvasIds.length) return new Set()
  const [person, canvases] = await Promise.all([personAccess(userId), readCanvasesAccess(canvasIds)])
  return new Set([...canvases.values()].filter((canvas) => allows(person, canvas)).map((canvas) => canvas.id))
}

/** Dashboard listings exclude access granted solely by a link. */
export async function listedCanvasesFor(userId: string): Promise<{ meta: CanvasMeta; people: string[] }[]> {
  const rows = await heldRows(userId)
  /* Loaded state can be newer than its database row while a content save is pending. */
  const held = new Map(
    rows.flatMap(({ access }) => {
      const canvas = store.canvasIfLoaded(access.id)
      if (!canvas) return []
      const { name, updatedAt, frames } = canvas
      const previewFrameId = store.previews.frameOf(canvas)
      const preview = previewFrameId && store.getFrame(previewFrameId)
      return [
        [
          access.id,
          {
            name,
            updatedAt,
            frameCount: frames.length,
            previewFrameId,
            fitPreview: !!preview && isWidePreview(preview),
          },
        ],
      ]
    }),
  )
  /* a canvas not in memory has its frames counted, and its preview picked, from their rows */
  const stored = await readListedFrames(rows.filter(({ access }) => !held.has(access.id)))
  for (const [id, frames] of stored) if (frames.reviewPreview) store.previews.review(id)
  const listed = rows.map(({ access, ...row }) => {
    const copy = held.get(access.id)
    const frames = copy ?? stored.get(access.id)
    const meta: CanvasMeta = {
      id: access.id,
      name: copy?.name ?? row.name,
      ownerId: access.ownerId,
      shared: access.ownerId !== userId || undefined,
      ...(access.workspaceId ? { workspaceId: access.workspaceId } : {}),
      ...(access.folderId ? { folderId: access.folderId } : {}),
      createdAt: row.createdAt,
      updatedAt: copy?.updatedAt ?? row.updatedAt,
      frameCount: frames?.frameCount ?? 0,
      previewFrameId: frames?.previewFrameId,
      ...(frames?.fitPreview ? { fitPreview: true } : {}),
    }
    return { meta, people: [...new Set([...(access.ownerId ? [access.ownerId] : []), ...access.invites.keys()])] }
  })
  return listed.sort((a, b) => b.meta.updatedAt - a.meta.updatedAt)
}

/** The rows of every canvas a user has for good, each decided like a single canvas. */
async function heldRows(userId: string) {
  const person = await personAccess(userId)
  return (await readCanvasesReaching(person)).filter(({ access }) => durableFrom(person, access) !== null)
}

/** The name of every canvas a user has for good, as its row holds it: what Home's activity feed
 *  labels its lines with. Reads no frames. */
export async function canvasNamesFor(userId: string): Promise<Map<string, string>> {
  return new Map((await heldRows(userId)).map(({ access, name }) => [access.id, name]))
}

/** Every canvas a user has for good, for their dashboard, search and agents (`listedCanvasesFor`). */
export async function canvasesFor(userId: string): Promise<CanvasMeta[]> {
  return (await listedCanvasesFor(userId)).map(({ meta }) => meta)
}

/** Ownership alone is insufficient after losing durable edit access. */
function ownsFrom(person: PersonAccess | undefined, canvas: CanvasAccess | undefined): boolean {
  return !!person && !!canvas && canvas.ownerId === person.userId && roleAllows(durableFrom(person, canvas), 'edit')
}

export async function ownsCanvas(userId: string | undefined, canvas: Canvas): Promise<boolean> {
  return ownsFrom(...(await both(userId, canvas)))
}

export async function canManageCanvas(userId: string | undefined, canvas: Canvas): Promise<boolean> {
  if (!userId) return false
  const [person, access] = await both(userId, canvas)
  const role = access?.workspaceId ? person?.workspaces.get(access.workspaceId) : undefined
  return (!!role && role !== 'member') || ownsFrom(person, access)
}

/** What this person may do in a folder: null when they may not see it at all. */
function folderRoleOn(person: PersonAccess, folderId: string): FolderRole | null {
  const folder = person.folders.get(folderId)
  if (!folder) return null
  if (person.workspaces.get(folder.workspaceId) !== 'member') return 'approve'
  return memberFolderRole(person, folderId)
}

/** One person's say in folders, their access read once: what they may do in a folder, the
 *  top-level folder that decides it, whether they may manage it, and where they may put a canvas. */
export async function folderAccess(userId: string | undefined): Promise<{
  role: (folderId: string) => FolderRole | null
  root: (folderId: string) => FolderNode | undefined
  manages: (folderId: string) => boolean
  mayFileIn: (workspaceId: string, folderId?: string) => boolean
}> {
  const person = userId ? await personAccess(userId) : undefined
  return {
    role: (folderId) => (person ? folderRoleOn(person, folderId) : null),
    root: (folderId) => person && topFolder(person.folders, folderId),
    /* Only top-level folders define sharing boundaries. */
    manages: (folderId) => {
      const folder = person?.folders.get(folderId)
      if (!person || !folder) return false
      if (person.workspaces.get(folder.workspaceId) !== 'member') return true
      return !!folder.parentId && folderRoleAllows(folderRoleOn(person, folderId), 'edit')
    },
    /* a new canvas, or one moved, in this workspace: in this folder or on its top level */
    mayFileIn: (workspaceId, folderId) => {
      if (!person?.workspaces.has(workspaceId)) return false
      if (!folderId) return true
      const folder = person.folders.get(folderId)
      return !!folder && folder.workspaceId === workspaceId && folderRoleAllows(folderRoleOn(person, folderId), 'edit')
    },
  }
}

/** What this user may do in a folder: null when they may not see it at all. */
export async function folderRoleFor(userId: string | undefined, folderId: string): Promise<FolderRole | null> {
  return (await folderAccess(userId)).role(folderId)
}

/** May this user rename or delete a folder (`folderAccess`)? */
export async function canManageFolder(userId: string | undefined, folderId: string): Promise<boolean> {
  return (await folderAccess(userId)).manages(folderId)
}

/** May this user put a canvas (a new one, or one moved) in this workspace,
 *  in this folder or on its top level? */
export async function mayFileIn(userId: string | undefined, workspaceId: string, folderId?: string): Promise<boolean> {
  return (await folderAccess(userId)).mayFileIn(workspaceId, folderId)
}

/** Require edit rights for unknown message types so a new mutation cannot default to read access. */
export function roomMessageNeeds(msg: ClientMessage): CanvasRole {
  switch (msg.type) {
    case 'join':
    case 'room:limits':
    case 'page:load':
    case 'cursor':
    case 'viewport':
      return 'view'
    case 'editing':
    case 'typing':
    case 'frame:drag':
      return 'edit'
    default:
      return 'edit'
  }
}
