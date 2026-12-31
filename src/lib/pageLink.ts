import { defaultPageId, framePageId, openingPageId, type LinkedCanvas } from '../../shared/pages'

export { defaultPageId, openingPageId }

/** A page link is `/c/<canvas>?page=<page>`. It always names its page, the
 *  default one too, so it keeps meaning that page when the default moves. */
export function pageLink(canvasId: string, pageId: string, origin: string = location.origin): string {
  const url = new URL(`/c/${encodeURIComponent(canvasId)}`, origin)
  url.searchParams.set('page', pageId)
  return url.href
}

export function linkedSection(canvas: LinkedCanvas, params: URLSearchParams) {
  const pageId = params.get('page')
  const sectionId = params.get('section')
  if (!pageId || !sectionId) return
  const page = canvas.pages?.find((p) => p.id === pageId)
  const section = page?.sections?.find((s) => s.id === sectionId)
  if (section) return { pageId, section }
}

export function pageSearch(canvas: LinkedCanvas, search: string, activePageId: string): string {
  const params = new URLSearchParams(search)
  const frameId = params.get('frame')
  const frame = frameId ? canvas.frames.find((candidate) => candidate.id === frameId) : undefined
  const onLinkedFrame = !!frame && framePageId(canvas, frame) === activePageId
  if (openingPageId(canvas, search) !== activePageId) params.delete('comment')
  if (!onLinkedFrame) {
    params.delete('frame')
    params.delete('element')
  }
  const onLinkedSection = !onLinkedFrame && linkedSection(canvas, params)?.pageId === activePageId
  if (!onLinkedSection) params.delete('section')
  if (onLinkedFrame || (!onLinkedSection && activePageId === defaultPageId(canvas))) params.delete('page')
  else params.set('page', activePageId)
  const next = params.toString()
  return next ? `?${next}` : ''
}
