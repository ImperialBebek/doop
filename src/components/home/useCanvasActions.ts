import { useMutation } from '@tanstack/react-query'
import type { CanvasMeta, WorkspaceSummary } from '../../../shared/types'
import { api } from '../../lib/api'
import { useT } from '../../lib/i18n'
import { posthog } from '../../lib/posthog'
import type { CanvasActions } from './CanvasMenu'
import { openCanvas } from './openCanvas'
import type { HomeDialogsState } from './useHomeDialogs'

/** What each canvas's menu does; an action the person may not take is left out. */
export function useCanvasActions({
  workspaces,
  show,
  showToast,
}: {
  workspaces: WorkspaceSummary[]
  show: HomeDialogsState['show']
  showToast: (message: string) => void
}): (canvas: CanvasMeta) => CanvasActions {
  const t = useT()
  const duplicate = useMutation({
    mutationFn: async (canvas: CanvasMeta) => {
      const copy = await api.duplicateCanvas(canvas.id)
      posthog.capture('canvas_duplicated')
      openCanvas(copy.id, copy.name)
    },
    onError: () => showToast(t('home.duplicateFailed')),
  })

  /** delete and move are the owner's — and, in a workspace, its admins' */
  function canManage(c: CanvasMeta): boolean {
    if (!c.ownerId) return false
    if (!c.shared) return true
    const ws = c.workspaceId ? workspaces.find((w) => w.id === c.workspaceId) : undefined
    return !!ws && ws.role !== 'member'
  }

  async function share(canvas: CanvasMeta) {
    try {
      show({ share: await api.getCanvas(canvas.id) })
    } catch (error) {
      console.error(error)
      showToast(t('home.shareFailed'))
    }
  }

  return (canvas) => ({
    duplicating: duplicate.isPending && duplicate.variables.id === canvas.id,
    onShare: () => void share(canvas),
    onDuplicate: () => !duplicate.isPending && duplicate.mutate(canvas),
    onRename: () => show({ rename: canvas }),
    onMove: workspaces.length && canManage(canvas) ? () => show({ move: canvas }) : undefined,
    onMoveToFolder: canvas.workspaceId && canManage(canvas) ? () => show({ moveToFolder: canvas }) : undefined,
    onDelete: canManage(canvas) ? () => show({ deleteCanvas: canvas }) : undefined,
  })
}
