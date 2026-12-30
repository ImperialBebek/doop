/**
 * Actor readers still need room updates during a visible stream or playback. Pages created after joining were
 * absent from the initial page list.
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
