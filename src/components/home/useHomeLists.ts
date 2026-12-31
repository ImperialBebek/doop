import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useUserEvents } from '../../hooks/use-user-events'
import { pruneTabs } from '../../lib/desktop'
import { justRead, routeQuery } from '../../lib/queries'

/** The canvases and workspaces Home lists, and the folders of the workspace in view. */
export function useHomeLists(workspaceId: string | undefined) {
  const client = useQueryClient()
  const canvases = useQuery(routeQuery('GET /api/canvases'))
  const workspaces = useQuery(routeQuery('GET /api/workspaces'))
  const folders = useQuery({
    ...routeQuery('GET /api/workspaces/:id/folders', { id: workspaceId ?? '' }),
    enabled: !!workspaceId,
  })

  /* something was shared with this account, or taken from it, elsewhere */
  useUserEvents((event) => {
    if (event.type === 'canvases') void readAgain()
  })
  async function readAgain() {
    /* a first load still on its way may have read before the change: it is shown, then read again */
    const loading = client.isFetching({ predicate: ({ state }) => state.data === undefined })
    await client.invalidateQueries()
    if (loading) await client.invalidateQueries()
  }

  /* tabs of canvases that are gone close; one kept from an earlier visit may miss a canvas made since */
  const listed = justRead(canvases) ? canvases.data : undefined
  useEffect(() => {
    if (listed) pruneTabs(new Set(listed.map((c) => c.id)))
  }, [listed])

  return { canvases, workspaces, folders }
}
