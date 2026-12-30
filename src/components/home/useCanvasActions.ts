import { useState } from 'react'
import type { CanvasMeta } from '../../../shared/types'
import { api } from '../../lib/api'
import { useT } from '../../lib/i18n'
import { posthog } from '../../lib/posthog'
import type { CanvasActions } from './CanvasMenu'
import { openCanvas } from './openCanvas'
import type { HomeDialogsState } from './useHomeDialogs'
import type { HomeLists } from './useHomeLists'

/** What each canvas's menu does; an action the person may not take is left out. */
export function useCanvasActions({
  lists: { workspaces, reload },
  show,
  showToast,
}: {
  lists: HomeLists
  show: HomeDialogsState['show']
  showToast: (message: string) => void
}): (canvas: CanvasMeta) => CanvasActions {
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null)
  const t = useT()

  /** delete and move are the owner's — and, in a workspace, its admins' */
  function canManage(c: CanvasMeta): boolean {
    if (!c.ownerId) return false
    if (!c.shared) return true
    const ws = c.workspaceId ? workspaces.find((w) => w.id === c.workspaceId) : undefined
    return !!ws && ws.role !== 'member'
  }

  async function duplicate(canvas: CanvasMeta) {
    if (duplicatingId) return
    setDuplicatingId(canvas.id)
    try {
      const copy = await api.duplicateCanvas(canvas.id)
      posthog.capture('canvas_duplicated')
      reload()
      openCanvas(copy.id, copy.name)
    } catch (error) {
      console.error(error)
      showToast(t('home.duplicateFailed'))
    } finally {
      setDuplicatingId(null)
    }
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
    duplicating: duplicatingId === canvas.id,
    onShare: () => void share(canvas),
    onDuplicate: () => void duplicate(canvas),
    onRename: () => show({ rename: canvas }),
    onMove: workspaces.length && canManage(canvas) ? () => show({ move: canvas }) : undefined,
    onMoveToFolder: canvas.workspaceId && canManage(canvas) ? () => show({ moveToFolder: canvas }) : undefined,
    onDelete: canManage(canvas) ? () => show({ deleteCanvas: canvas }) : undefined,
  })
}
