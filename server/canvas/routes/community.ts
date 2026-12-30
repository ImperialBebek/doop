import express from 'express'
import { refuse, routesOn, signedIn } from '../../http/apiRoute.ts'
import { duplicateCanvas } from '../canvasCopies.ts'
import * as settings from '../canvasSettings.ts'
import { store } from '../store.ts'
import { getUserName } from '../../accounts/auth.ts'
import { workspaceActive } from '../../workspaces/workspaceBilling.ts'
import { getWorkspace, linkSharingAllowed, personalCanvasHome, planRequired } from '../../workspaces/workspaces.ts'
import type { Canvas, CommunityItem } from '../../../shared/types.ts'
import { componentThumbnail } from '../../render/componentThumbnails.ts'
import { withoutImportIdentity } from '../communityOrigins.ts'
import { answeredCopies } from '../frames/frameCopies.ts'
import { activeComponents, withWireComponents } from '../../../shared/components.ts'
import { readPublishedCanvases, type PublishedRow } from '../canvasRows.ts'

/**
 * The community gallery, mounted at /api/community (behind the session gate
 * in index.ts). Owners opt a canvas in from the share modal; everyone
 * signed in can browse the listings and copy one into their own account.
 *
 * Deliberately NOT a change to canAccessCanvas: a published canvas is still
 * private to its collaborators. The gallery hands out frame IDs for /i/,
 * component previews and fresh copies. It grants no access to the original
 * frames' HTML or to the canvas room.
 */
export const communityRouter = express.Router()
const on = routesOn(communityRouter, '/api/community')

/** What a canvas must have to be worth listing: at least one frame the
 *  owner (or their agents) actually made, not just the welcome tour. */
export function publishableFrames(canvas: Canvas) {
  return canvas.frames.filter((frame) => !frame.demo)
}

/** A listing from the server's copy of its canvas, which is ahead of its rows (a rename, a frame,
 *  a copy just made); null once it is withdrawn. */
function heldListing(canvas: Canvas): PublishedRow | null {
  if (canvas.publishedAt === undefined) return null
  return {
    id: canvas.id,
    name: canvas.name,
    ...(canvas.ownerId ? { ownerId: canvas.ownerId } : {}),
    ...(canvas.workspaceId ? { workspaceId: canvas.workspaceId } : {}),
    ...(canvas.description ? { description: canvas.description } : {}),
    ...(canvas.category ? { category: canvas.category } : {}),
    publishedAt: canvas.publishedAt,
    updatedAt: canvas.updatedAt,
    copyCount: canvas.copyCount ?? 0,
    /* every real frame, oldest first — the preview modal promises the whole
       design, and ids plus sizes are cheap enough to ship for all of them */
    frames: publishableFrames(canvas)
      .slice()
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((frame) => ({ id: frame.id, name: frame.name, width: frame.width, height: frame.height })),
  }
}

async function toItem(listing: PublishedRow): Promise<CommunityItem> {
  return {
    id: listing.id,
    name: listing.name,
    ...(listing.description ? { description: listing.description } : {}),
    category: listing.category ?? 'other',
    authorName: (listing.ownerId && (await getUserName(listing.ownerId))) || 'Unknown',
    publishedAt: listing.publishedAt,
    updatedAt: listing.updatedAt,
    copyCount: listing.copyCount,
    frames: listing.frames,
  }
}

/** Every listing, newest first: from the canvases' rows, and for a canvas the server holds from
 *  its copy, which is ahead of them. Sorting by trend is the client's choice — the whole gallery
 *  is small enough to ship at once. */
on('GET /api/community', signedIn, async () => {
  const listed = (await readPublishedCanvases()).flatMap((row) => {
    const held = store.canvasIfLoaded(row.id)
    const listing = held ? heldListing(held) : row
    return listing?.frames.length ? [listing] : []
  })
  return Promise.all(listed.map(toItem))
})

/** A listing grants no general canvas access. Recheck it on every read and copy. */
export async function publishedCanvas(id: string) {
  /* Read this canvas alone. Opening it as an editor would also load its
     private imports and the rest of its workspace libraries. */
  await store.content.loadOthers([id], { tolerant: false })
  const source = store.canvasIfLoaded(id)
  const allowed = await linkSharingAllowed(source?.workspaceId)
  return allowed && source?.publishedAt !== undefined ? source : undefined
}

/* As with a whole copy, the definition comes from this listing alone. The
   ordinary preview route still requires membership of its canvas. */
on('GET /api/community/:id/components/:componentId/preview', signedIn, async ({ user, params, res }) => {
  const source = await publishedCanvas(params.id)
  const def = activeComponents(source?.components).find((item) => item.id === params.componentId)
  if (!source || !def) return refuse(404, 'component not found')
  res.set('Cache-Control', 'private, no-store')
  const preview = await componentThumbnail(source.id, def, user.id)
  return 'html' in preview ? { ...preview, html: withoutImportIdentity(preview.html) } : preview
})

const notListed = refuse(404, 'not in the gallery')

/** Copy a listing into the caller's account. The copy keeps the listing's
 *  name and drops the welcome tour; the source stays untouched apart from
 *  its copy count. */
on('POST /api/community/:id/copy', signedIn, async ({ user, params }) => {
  const source = await publishedCanvas(params.id)
  if (!source) return notListed
  /* where the person's new canvases go: their personal space, or the workspace
     that keeps every canvas of theirs */
  const home = await personalCanvasHome(user.id)
  if (home === 'ambiguous')
    return refuse(400, {
      error: 'personal_canvases_off',
      message: 'your workspaces keep every canvas: move a copy in from one of them',
    })
  const homeWorkspace = home ? await getWorkspace(home.workspaceId) : undefined
  if (homeWorkspace && !(await workspaceActive(homeWorkspace.id))) return planRequired(homeWorkspace)
  const copy = await duplicateCanvas(source.id, user.id, user.name, {
    name: source.name,
    community: true,
    ...(homeWorkspace ? { workspaceId: homeWorkspace.id } : {}),
  })
  if (!copy) return notListed
  settings.recordCommunityCopy(source.id)
  return { ...withWireComponents(copy), frames: answeredCopies(copy.frames) }
})
