import { sectionStartFrame } from '../../shared/prototype'
import { beginMutation } from './editorMutation'
import { t } from './i18n'
import { pageHtmlReady } from './pages'
import { pageLink } from './pageLink'
import { prototypePath } from './prototype'
import { pageSections } from './sectionEdits'
import { useStore } from './store'

export function sectionLink(canvasId: string, pageId: string, sectionId: string) {
  const url = new URL(pageLink(canvasId, pageId))
  url.searchParams.set('section', sectionId)
  return url.href
}

export function copySectionLink(sectionId: string, pageId = useStore.getState().activePageId) {
  return copyLink(sectionId, pageId, false)
}

export function copySectionPrototypeLink(sectionId: string, pageId = useStore.getState().activePageId) {
  return copyLink(sectionId, pageId, true)
}

async function copyLink(sectionId: string, pageId: string | null, prototype: boolean) {
  const state = useStore.getState()
  if (!state.canvas || !pageId || !pageSections(state, pageId)?.some((s) => s.id === sectionId)) return
  if (prototype && pageHtmlReady(state, pageId) && !sectionStartFrame(state.canvas, { pageId, sectionId })) {
    state.pushNotice(t('panels.protoSectionUnavailable'))
    return
  }
  const { current } = beginMutation(state.canvas.id)
  try {
    const url = prototype
      ? new URL(prototypePath(state.canvas.id, { pageId, sectionId }), location.origin).href
      : sectionLink(state.canvas.id, pageId, sectionId)
    await navigator.clipboard.writeText(url)
    if (current()) state.pushNotice(t('stage.linkCopied'))
  } catch {
    if (current()) state.pushNotice(t('stage.copyClipboardFailed'))
  }
}
