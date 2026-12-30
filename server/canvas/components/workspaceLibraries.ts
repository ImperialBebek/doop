import * as persist from '../../db/persist.ts'
import { canvasesHeld } from '../../workspaces/access.ts'
import { readWorkspaceFolders, workspaceCanvasIds } from '../../workspaces/accessReads.ts'
import { workspaceActive } from '../../workspaces/workspaceBilling.ts'
import { serves } from './componentLibrary.ts'

/** Every library of a workspace that this person can open, wherever it is filed, for the workspace's page. Read from
 *  Postgres for both kinds of canvas: none is loaded. */
export async function librariesOfWorkspace(workspaceId: string, userId: string) {
  if (!(await workspaceActive(workspaceId))) return []
  /* components are stored just behind the answer to their change: those on their way land first */
  await Promise.all((await workspaceCanvasIds(workspaceId)).map((id) => persist.pendingComponentWrites(id)))
  const [published, links, { folders }] = await Promise.all([
    persist.readPublishedIn(workspaceId),
    persist.readLibraryLinksIn(workspaceId),
    readWorkspaceFolders(workspaceId),
  ])
  const libraries = [...new Map(published.map((entry) => [entry.canvasId, entry])).values()]
  const held = await canvasesHeld(
    userId,
    libraries.map((library) => library.canvasId),
    'view',
  )
  const listed = libraries.flatMap((library) => {
    const id = library.canvasId
    const entries = published.filter((entry) => entry.canvasId === id)
    /* one its canvas has deleted is published only as what others are built from */
    const offered = entries.filter((entry) => entry.status !== 'deleted')
    if (!offered.length || !held.has(id)) return []
    const revs = new Map(entries.map((entry) => [entry.componentId, entry.rev]))
    const using = links.filter((link) => link.source.canvasId === id)
    const waiting = using.filter(
      (link) =>
        link.canvasId !== id &&
        link.status === 'active' &&
        (revs.get(link.source.componentId) ?? 0) > link.source.rev &&
        serves(library, link, folders),
    )
    return [
      {
        id,
        name: library.canvasName,
        components: offered.length,
        publishedAt: Math.max(...offered.map((entry) => entry.publishedAt)),
        usedBy: canvasesIn(using),
        behind: canvasesIn(waiting),
      },
    ]
  })
  return listed.sort((a, b) => a.name.localeCompare(b.name))
}

const canvasesIn = (links: readonly { canvasId: string }[]) => new Set(links.map((link) => link.canvasId)).size
