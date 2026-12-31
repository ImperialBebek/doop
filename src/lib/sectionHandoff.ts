import { pageFrames } from '../../shared/pages'
import {
  applyHandoff,
  handoffDesigns,
  sectionHandoff,
  sectionHandoffRevision,
  type SectionHandoffStatus,
} from '../../shared/sectionHandoff'
import { api, ApiError } from './api'
import { beginMutation } from './editorMutation'
import { resourcesOf } from './frameCompose'
import { useFrameSaves } from './frameSaves'
import { t } from './i18n'
import { pageHtmlReady } from './pages'
import { canApproveOpenCanvas, useStore } from './store'
import { tellEditFailed } from './tellEditFailed'

export async function saveSectionHandoff(
  pageId: string,
  sectionId: string,
  status: SectionHandoffStatus | null,
  version: string,
  note?: string,
): Promise<boolean> {
  const s = useStore.getState()
  const { canvas } = s
  const page = canvas?.pages?.find((p) => p.id === pageId)
  const section = page?.sections?.find((item) => item.id === sectionId)
  if (!canvas || !page || !section || !canApproveOpenCanvas(s)) return false
  if (!pageHtmlReady(s, pageId)) {
    s.pushNotice(t('stage.pageLoading'))
    return false
  }
  const { frames, version: current } = sectionHandoff(
    page,
    section,
    pageFrames(canvas, pageId),
    handoffDesigns(resourcesOf(canvas)),
  )
  if (version !== current) {
    s.pushNotice(t('stage.sectionConflict'))
    return false
  }
  const pending = useFrameSaves.getState().pending
  if (status && frames.some((f) => pending[f.id] || s.streams[f.id])) {
    s.pushNotice(t('stage.approvalWait'))
    return false
  }
  const mutation = beginMutation(canvas.id)
  try {
    const { handoff, revision } = await mutation.track(
      api.setSectionHandoff(canvas.id, pageId, sectionId, status, version, note),
    )
    if (!mutation.current()) return false
    const live = useStore.getState().canvas!
    const latest = live.pages?.find((p) => p.id === pageId)
    if (!latest?.sections?.some((item) => item.id === sectionId)) return false
    const currentRevision = sectionHandoffRevision(latest, sectionId)
    if (currentRevision >= revision) return currentRevision === revision
    const pages = live.pages?.map((p) => (p === latest ? applyHandoff(p, sectionId, handoff, revision) : p))
    useStore.setState({ canvas: { ...live, pages } })
    return true
  } catch (error) {
    tellEditFailed(t('stage.sectionSaveFailed'), {
      error,
      canvasId: canvas.id,
      says: error instanceof ApiError && error.status === 409 ? t('stage.sectionConflict') : undefined,
      shown: mutation.current(),
    })
    return false
  }
}
