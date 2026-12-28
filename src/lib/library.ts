import { useCallback, useEffect, useState } from 'react'
import type { CanvasLibrary, ComponentLibrary } from '../../shared/api/components'
import { api } from './api'
import { useStore } from './store'

/** What a canvas's library is waiting on someone for: changes it has not
 *  published, and published updates it has not pulled. */
export function libraryAttention(status: CanvasLibrary | null): { unpublished: number; updates: number } {
  if (!status?.entitled) return { unpublished: 0, updates: 0 }
  return {
    /* a canvas that never published owes nobody anything yet, and someone who
       may not publish is not the one its changes wait on */
    unpublished:
      status.library && status.canPublish ? status.changes.filter((entry) => entry.change !== 'unchanged').length : 0,
    updates: status.updates.length,
  }
}

/**
 * One status for the tab dot and the open panel. Only request consumer
 * details and published libraries while the panel is visible.
 */
export function useCanvasLibrary(canvasId: string | undefined, canEdit: boolean, open: boolean) {
  const tick = useStore((s) => s.libraryTick)
  const components = useStore((s) => s.canvas?.components)
  const [loaded, setLoaded] = useState<{ canvasId: string; status: CanvasLibrary; libraries: ComponentLibrary[] }>()
  const [reloads, setReloads] = useState(0)
  const reload = useCallback(() => setReloads((count) => count + 1), [])
  useEffect(() => {
    if (!canvasId || !canEdit) return
    let live = true
    api
      .canvasLibrary(canvasId, !open)
      .then((status) => {
        if (!live) return
        const list = open && status.entitled
        setLoaded((previous) => ({
          canvasId,
          status,
          libraries: list && previous?.canvasId === canvasId ? previous.libraries : [],
        }))
        if (!list) return
        return api.componentLibraries(canvasId, true).then((all) => {
          if (live) setLoaded({ canvasId, status, libraries: all.filter((library) => library.library) })
        })
      })
      .catch(console.error)
    return () => {
      live = false
    }
  }, [canvasId, canEdit, open, tick, components, reloads])
  const current = canEdit && loaded?.canvasId === canvasId ? loaded : undefined
  return { status: current?.status ?? null, libraries: current?.libraries ?? [], reload }
}

const UPSELL_KEY = 'doop:library-upsell'
/** The card comes back once, when a canvas has grown this many components. */
const UPSELL_RETURN_AT = 5

type UpsellMemory = { dismissed: number }

/* what this page has dismissed, for a browser whose storage cannot be written
   (full, blocked, private mode): the card still goes away for the visit */
let dismissedHere = 0

function readStored(): number {
  try {
    const parsed = JSON.parse(localStorage.getItem(UPSELL_KEY) ?? 'null') as UpsellMemory | null
    return typeof parsed?.dismissed === 'number' ? parsed.dismissed : 0
  } catch {
    return 0
  }
}

function readUpsell(): UpsellMemory {
  return { dismissed: Math.max(readStored(), dismissedHere) }
}

/** Whether to show the library card: until dismissed, then once more for a
 *  canvas that has clearly taken to components, then never again. */
export function upsellVisible(componentCount: number): boolean {
  const { dismissed } = readUpsell()
  if (dismissed === 0) return true
  return dismissed === 1 && componentCount >= UPSELL_RETURN_AT
}

/** For tests: forget what this page dismissed. */
export function resetUpsellMemory() {
  dismissedHere = 0
}

export function dismissUpsell(componentCount: number) {
  const { dismissed } = readUpsell()
  /* dismissing it on a canvas already past the mark uses up the second showing too */
  const next = componentCount >= UPSELL_RETURN_AT ? 2 : Math.min(2, dismissed + 1)
  dismissedHere = next
  try {
    localStorage.setItem(UPSELL_KEY, JSON.stringify({ dismissed: next }))
  } catch {
    /* storage refused the write: the card returns on the next visit, not this one */
  }
}
