import { recordOf } from '../../shared/isRecord'
import { remapFrameTargets, type SectionRemap } from '../../shared/prototype'
import type { Frame } from '../../shared/types'
import { api } from './api'
import { editorSession } from './editorSession'
import { t } from './i18n'
import { frameHtmlReady } from './pages'
import { loadFramePages } from './ws'
import { isConflict } from './history/entries'
import { useStore } from './store'
import { tellEditFailed } from './tellEditFailed'

export interface FrameRequest {
  canvasId: string
  sourceId?: string
  frame: Parameters<typeof api.createFrame>[1]
}

interface Copy {
  sourceId: string
  frame: Pick<Frame, 'id' | 'html' | 'updatedAt'>
}

export async function relinkCopies(copies: Copy[], sections?: SectionRemap) {
  const session = editorSession()
  const ids = new Map(copies.map(({ sourceId, frame }) => [sourceId, frame.id]))
  const retryHtml = new Map<string, string>()
  const saved = new Map<string, Frame>()
  const results = await Promise.allSettled(
    copies.map(async ({ frame }) => {
      // Creating a copy of a component main renders a new instance from the original template.
      const html = remapFrameTargets(frame.html, ids, sections)
      if (html === frame.html) return
      // A room can deliver metadata before the POST returns the frame's HTML.
      retryHtml.set(frame.id, html)
      if (!frameHtmlReady(useStore.getState(), frame.id)) await loadFramePages([frame.id])
      if (session.disposed) return
      const updated = await api.updateFrame(frame.id, { html }, frame.updatedAt)
      retryHtml.delete(frame.id)
      saved.set(frame.id, updated)
      if (session.disposed) return
      const state = useStore.getState()
      const live = state.canvas?.frames.find((f) => f.id === frame.id)
      if (live && live.updatedAt === frame.updatedAt && live.html === frame.html) state.upsertFrame(updated)
    }),
  )
  const failure = results.find((result) => result.status === 'rejected')
  if (failure) {
    console.error('Saving copied prototype links failed', failure.reason)
    const what = t('inspector.saveFailed')
    const { canvasId } = session
    const error: unknown = failure.reason
    tellEditFailed(what, { error, canvasId, says: what, shown: !session.disposed })
  }
  return { ids, saved, retryHtml, failed: !!failure }
}

export async function createFrameCopies(requests: FrameRequest[], sections?: SectionRemap) {
  const session = editorSession()
  const results = await Promise.allSettled(requests.map((r) => api.createFrame(r.canvasId, r.frame)))
  if (session.disposed) return { results, linkFailed: true }
  const copies = results.flatMap((result, i) => {
    const sourceId = requests[i]?.sourceId
    return sourceId && result.status === 'fulfilled' ? [{ sourceId, frame: result.value }] : []
  })
  if (!copies.length) return { results, linkFailed: false }
  const { saved, failed, retryHtml } = await relinkCopies(copies, sections)
  for (const result of results) {
    if (result.status === 'fulfilled') result.value = saved.get(result.value.id) ?? result.value
  }
  return { results, linkFailed: failed, retryHtml }
}

export async function discardCopies<T extends Pick<Frame, 'id' | 'updatedAt'>>(frames: T[]) {
  const removed = await Promise.allSettled(frames.map((f) => api.deleteFrame(f.id, f.updatedAt)))
  return frames.filter((_, i) => {
    const result = removed[i]
    return result?.status === 'rejected' && recordOf(result.reason).status !== 404 && !isConflict(result.reason)
  })
}
