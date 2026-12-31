import { framePageId } from '../../shared/pages'
import { sectionAction, type SectionDestination } from '../../shared/prototype'
import { frameSection, sectionHierarchy, sectionParent } from '../../shared/sectionGeometry'
import type { Canvas, CanvasPageInfo, CanvasSection } from '../../shared/types'

export function sectionChoices(page: CanvasPageInfo) {
  const { roots, childrenById } = sectionHierarchy(page.sections ?? [])
  const options: { value: string; label: string; section: SectionDestination }[] = []
  function add(node: CanvasSection, label: string) {
    const section = { pageId: page.id, sectionId: node.id }
    options.push({ value: sectionAction(section), label, section })
    for (const child of childrenById.get(node.id) ?? []) add(child, label + ' / ' + child.name)
  }
  for (const node of roots) add(node, node.name)
  return options
}

export function rememberSectionVisit(
  visits: Map<string, string>,
  canvas: Pick<Canvas, 'id' | 'pages' | 'frames'>,
  frameId: string,
) {
  const frame = canvas.frames.find((f) => f.id === frameId)
  if (!frame) return
  const pageId = framePageId(canvas, frame)
  const sections = canvas.pages?.find((p) => p.id === pageId)?.sections
  if (!sections) return
  for (let owner = frameSection(frame, sections); owner; owner = sectionParent(owner, sections)) {
    visits.set(sectionAction({ pageId, sectionId: owner.id }), frameId)
  }
}
