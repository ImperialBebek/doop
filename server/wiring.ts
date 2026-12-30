import { contentReachOf, openWorkspaceLibraries } from './canvas/components/componentLibrary.ts'
import { fontsInUse } from './canvas/heldFonts.ts'
import { workspacesInUse } from './canvas/heldWorkspaces.ts'
import { renderableFrame } from './canvas/frames/unloadedFrames.ts'
import { store } from './canvas/store.ts'
import * as actions from './canvas/actions.ts'
import { onCanvasEvent } from './canvas/events.ts'
import * as imageDescriptions from './assets/imageDescriptions.ts'
import * as commentNotifications from './canvas/commentNotifications.ts'
import * as webhooks from './integrations/webhooks.ts'
import * as persist from './db/persist.ts'
import { readHtmlForRefsThrough } from './canvas/actor/actorRefs.ts'
import { wireCanvasWrites } from './canvas/canvasWrites.ts'
import { composedHtml } from './canvas/frames/frameCompose.ts'
import { findTypistsThrough } from './canvas/frames/frameInUse.ts'
import { purgeThumbsThrough } from './canvas/actions/effects.ts'
import { purge } from './render/thumbs.ts'
import { typistIn } from './realtime/rooms.ts'
import { broadcast, listeningCanvases } from './realtime/broadcast.ts'
import { agentTouch } from './realtime/presence.ts'

export function wireServices(): void {
  actions.wire(broadcast, agentTouch, listeningCanvases)
  /* an agent's design does not replace a frame that somebody is typing in */
  findTypistsThrough(typistIn)
  /* the thumbnail of a frame goes with the frame, and with the look it shows */
  purgeThumbsThrough(purge)
  /* idle streams settle, and canvases kept in actors are seeded and fed, through the canvas
     write entry: wired here, once, rather than by importing it */
  wireCanvasWrites()
  /* asset bookkeeping (no deletion): every upload records its canvas, and
     asset_refs tracks which frames reference which assets, kept in sync on
     every durable frame write (db/persist.ts). Nothing is ever deleted;
     asset_refs is the ledger any future cleanup would be built on. There is
     no full rebuild: it read all frame HTML on every boot; a ref that drifted
     (a failed write) is put right by the frame's next save. */
  /* asset_refs follow each frame as it renders, its components' stylesheets included */
  persist.viewAssetsThrough(composedHtml)
  /* an actor canvas's frame filed out of memory has its refs worked out from its HTML read back */
  readHtmlForRefsThrough(async (frame) => (await renderableFrame(frame.id))?.html)
  /* reading a canvas's components reaches into its libraries: their content is loaded with it */
  store.content.setReach(contentReachOf, openWorkspaceLibraries)
  /* and which of them serve it goes by its workspace's folders and plan, held with its frame statuses */
  store.content.keepPerCanvas(workspacesInUse)
  /* and the fonts its frames name */
  store.content.keepPerCanvas(fontsInUse)
  /* frames rest as references into their canvas's components (server/canvas/frames/frameRest.ts); a canvas
     on an actor keeps its frames' HTML there, rendered, and is stored as given */
  persist.restFramesThrough((canvasId) => {
    const canvas = store.getCanvas(canvasId)
    /* its components not in memory (they live in its actor, not read yet): stored as given */
    if (!canvas || !store.contentLoaded(canvasId)) return undefined
    return canvas.components ?? []
  })
  /* after the room has been told: email for the people who were not in it */
  onCanvasEvent(commentNotifications.onCanvasEvent)
  onCanvasEvent(webhooks.onCanvasEvent)
  onCanvasEvent(imageDescriptions.onCanvasEvent)
}
