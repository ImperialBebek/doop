/**
 * Whether a frame the room sends (`frame:created`, `frame:updated`) goes to one connection with
 * its HTML. Pure, so the rule is tested on its own (tests/roomFrames.fast.test.ts).
 *
 * - A browser from before page loading gets every frame whole.
 * - A browser that reads pages on demand gets the HTML of the pages it was sent whole (`init`,
 *   `page:frames`) and of pages made since it joined; elsewhere it reads the page when it opens it.
 * - A browser that reads frames from the canvas's actor (`actorReads`, an actor canvas: step 7a
 *   of .context/plans/actor-owns-writes.md) gets no frame HTML from the room, since the actor
 *   tells it of every committed write and it reads the frames there. Except a frame mid-stream or
 *   mid-playback on a page it shows: the room sends each chunk healed (and playback is the
 *   server's alone), which keeps a live stream as live as it was.
 */
export type RoomReader = {
  onDemand: boolean
  actorReads: boolean
  pages: ReadonlySet<string>
  joinedPages: ReadonlySet<string>
  shown: ReadonlySet<string>
}

export function roomSendsHtml(conn: RoomReader, pageId: string | undefined, streaming: boolean): boolean {
  if (conn.actorReads) return streaming && !!pageId && conn.shown.has(pageId)
  if (!conn.onDemand) return true
  return !!pageId && (conn.pages.has(pageId) || !conn.joinedPages.has(pageId))
}
