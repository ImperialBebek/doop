import { nanoid } from 'nanoid'
import { parseColorAlpha } from '../../shared/color.ts'
import { resolveColorToken } from '../../shared/designTokens.ts'
import { canvasPages, framePageId, pageFrames } from '../../shared/pages.ts'
import {
  alignSectionContents,
  fitSectionContents,
  insertSection,
  paddedBounds,
  pageSectionContents,
  sectionContents,
  translateSection,
} from '../../shared/sectionGeometry.ts'
import type { SectionFrameMove } from '../../shared/sectionMoves.ts'
import { sameSection, type SectionChange } from '../../shared/sectionWrites.ts'
import type { Actor, Canvas, CanvasSection, Frame } from '../../shared/types.ts'
import { frameStatusOf, isReopened } from '../../shared/frameStatuses.ts'
import { frameStatusesFor } from '../canvas/actions.ts'
import { getUserName } from '../accounts/auth.ts'
import { setSectionHandoff, withSectionReview } from '../canvas/sectionHandoff.ts'
import { sectionEdit } from '../../shared/sectionSchemas.ts'
import type { sectionToolShapes } from './sectionToolShapes.ts'
import { writeSections } from '../canvas/sectionWrites.ts'
import type { SharedToolHandler } from './sharedToolHandlers.ts'
import { queuePageWrite } from '../canvas/canvasCopies.ts'
import { store } from '../canvas/store.ts'

const FIT_CONFLICT =
  'Wrapping would change the section hierarchy or frame membership. Try different padding or adjust the selection.'

type Input<Name extends keyof typeof sectionToolShapes> = Parameters<SharedToolHandler<Name>['run']>[0]
type Plan = { pageId: string; changes: SectionChange[]; frames?: SectionFrameMove[] }

function describeSection(pageId: string, contents: ReturnType<typeof sectionContents>) {
  return {
    ...contents.sections[0]!,
    pageId,
    parent_section_id: contents.parent?.id ?? null,
    child_section_ids: contents.children.map((child) => child.id),
    frame_ids: contents.frames.map((frame) => frame.id),
    section_ids: contents.sections.slice(1).map((child) => child.id),
  }
}

function findSection(canvas: Canvas, { pageId, section_id }: Input<'delete_section'>) {
  const matches = canvasPages(canvas).flatMap((page) => {
    if (pageId && page.id !== pageId) return []
    const section = page.sections?.find((s) => s.id === section_id)
    return section ? [{ page, section }] : []
  })
  if (matches.length > 1) return 'Multiple pages have this section ID. Pass its pageId from list_sections.'
  return matches[0] ?? `No section ${section_id} on the requested page or canvas.`
}

function styled(canvas: Canvas, section: CanvasSection, input: Input<'create_section'> | Input<'update_section'>) {
  const next = { ...section }
  if (input.color !== undefined) {
    if (input.color && next.colorToken && next.fillOpacity === undefined) {
      const alpha = parseColorAlpha(resolveColorToken(canvas.tokens, next.colorToken))
      if (alpha === null) next.fillOpacity = next.colorTokenOpacity
      else if (alpha < 1) next.fillOpacity = Math.round(alpha * 100)
    }
    delete next.colorToken
    delete next.colorTokenOpacity
  }
  if (input.stroke !== undefined) delete next.strokeToken
  for (const key of ['color', 'fillOpacity', 'stroke', 'strokeWidth', 'borderRadius', 'padding'] as const) {
    const value = input[key]
    if (value === null) delete next[key]
    else if (value !== undefined) Object.assign(next, { [key]: value })
  }
  return next
}

function createSection(canvas: Canvas, input: Input<'create_section'>): Plan | string {
  const { frame_ids, name, x, y, width, height } = input
  let pageId = input.pageId
  let bounds
  let frames: Frame[] | undefined
  if (frame_ids) {
    if ([x, y, width, height].some((v) => v !== undefined)) return 'Choose frame_ids or explicit bounds.'
    const ids = new Set(frame_ids)
    frames = canvas.frames.filter((frame) => ids.has(frame.id))
    if (ids.size !== frame_ids.length || frames.length !== ids.size) return 'Use unique frame_ids from this canvas.'
    pageId ??= framePageId(canvas, frames[0]!)
    if (frames.some((frame) => framePageId(canvas, frame) !== pageId))
      return 'A section can only wrap frames on the same page.'
    bounds = paddedBounds(frames, [], input.padding ?? undefined)
  } else if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
    bounds = { x, y, width, height }
  }
  if (!bounds) return 'Provide frame_ids or all four bounds (x, y, width, height).'
  const after = styled(canvas, { id: nanoid(10), name, ...bounds }, input)
  pageId ??= canvasPages(canvas)[0]!.id
  const sections = canvasPages(canvas).find((page) => page.id === pageId)?.sections ?? []
  const changes = insertSection(after, sections, frames && { selected: frames, pageFrames: pageFrames(canvas, pageId) })
  return changes === 'conflict' ? FIT_CONFLICT : { pageId, changes }
}

function updateSection(canvas: Canvas, input: Input<'update_section'>): Plan | string {
  const found = findSection(canvas, input)
  if (typeof found === 'string') return found
  const { page, section: before } = found
  const { x, y, width, height, align, fit_to_content } = input
  const bounds = [x, y, width, height].some((v) => v !== undefined)
  if ((bounds && (align || fit_to_content)) || (align && fit_to_content))
    return 'Use only one of explicit bounds, fit_to_content or align.'
  const after = styled(canvas, before, input)
  after.name = input.name ?? before.name
  after.x = x ?? before.x
  after.y = y ?? before.y
  after.width = width ?? before.width
  after.height = height ?? before.height
  const edit = { pageId: page.id, changes: [{ before, after }] }
  const dx = after.x - before.x
  const dy = after.y - before.y
  if (!fit_to_content && !align && !dx && !dy) return edit
  const contents = sectionContents(before, page.sections!, pageFrames(canvas, page.id))
  if (fit_to_content) {
    const fitted = fitSectionContents(contents, after)
    if (!fitted) return 'Cannot fit an empty section.'
    if (fitted === 'conflict') return FIT_CONFLICT
    return { pageId: page.id, ...fitted }
  }
  const move = align ? alignSectionContents(contents, align) : translateSection(contents, dx, dy)
  if (move === 'conflict')
    return 'Alignment would change section membership. Check locked frames and overlapping sections.'
  return { ...edit, changes: [...edit.changes, ...move.changes.slice(1)], frames: move.frames }
}

function editSections(canvas: Canvas, actor: Actor, plan: () => Plan | string) {
  return queuePageWrite(canvas.id, async () => {
    const edit = plan()
    if (typeof edit === 'string') return { ok: false as const, error: edit }
    const checked = sectionEdit.safeParse(edit)
    if (!checked.success) return { ok: false as const, error: 'Section or frame positions exceed the canvas limits.' }
    const { pageId } = edit
    const { changes, frames } = checked.data
    const { before, after } = changes[0]!
    const arranged = frames.length > 0 || changes.some((change) => !sameSection(change.before, change.after))
    if (arranged) {
      const ids = frames.map(({ id }) => id)
      const release = store.hold(canvas.id, { pages: [], frames: ids })
      try {
        if (ids.length) await store.loadPages(canvas.id, [], ids)
        const saved = await writeSections(canvas, pageId, checked.data, actor)
        if (!saved.ok) return saved
      } finally {
        release()
      }
    }
    const sections = canvasPages(canvas).find((page) => page.id === pageId)?.sections ?? []
    const data = after
      ? { ok: true, section: describeSection(pageId, sectionContents(after, sections, pageFrames(canvas, pageId))) }
      : { ok: true, pageId, section_id: before!.id }
    return { ok: true as const, data, arranged }
  })
}

export const sectionToolHandlers = {
  list_sections: {
    access: 'view',
    run({ pageId }, { canvas }) {
      const pages = canvasPages(canvas).filter((page) => !pageId || page.id === pageId)
      if (!pages.length) return { ok: false, error: 'Page not found.' }
      const sections = pages.flatMap((page) => {
        if (!page.sections?.length) return []
        return pageSectionContents(page.sections, pageFrames(canvas, page.id)).map((contents) => ({
          ...describeSection(page.id, contents),
          has_handoff: !!page.sectionHandoffs?.some((record) => record.sectionId === contents.sections[0]!.id),
        }))
      })
      return { ok: true, data: { sections } }
    },
  },
  get_section_handoff: {
    access: 'view',
    async run(input, { canvas }) {
      const target = findSection(canvas, input)
      if (typeof target === 'string') return { ok: false, error: target }
      const { id: pageId } = target.page
      return withSectionReview(canvas, pageId, input.section_id, (current) => {
        if (!current) return { ok: false as const, error: 'Section not found.' }
        const { review, section, streaming } = current
        const { frames, record, changed, version, signedOff, done, reopened } = review
        const statuses = frameStatusesFor(canvas.id)
        const data = {
          pageId,
          section_id: section.id,
          name: section.name,
          status: changed ? 'changed' : (record?.status ?? null),
          changed,
          streaming,
          lastHandoff: record
            ? {
                status: record.status,
                approvedBy: record.approvedBy,
                approvedAt: record.approvedAt,
                approvedVia: record.approvedVia,
                note: record.note,
              }
            : null,
          expectedVersion: version,
          signedOff,
          done,
          reopened,
          frames: frames.map((frame) => {
            const status = frameStatusOf(frame.approval, statuses)
            return {
              frame_id: frame.id,
              name: frame.name,
              hidden: !!frame.hidden,
              locked: !!frame.locked,
              status: status.name,
              category: status.category,
              reopened: isReopened(frame.approval),
            }
          }),
        }
        return { ok: true as const, data }
      })
    },
  },
  set_section_handoff: {
    access: 'edit',
    async run(input, { canvas, actor, userId }) {
      if (!userId) return { ok: false, error: 'An approver must request this change.' }
      const target = findSection(canvas, input)
      if (typeof target === 'string') return { ok: false, error: target }
      const name = await getUserName(userId)
      if (!name) return { ok: false, error: 'The person who asked could not be found.' }
      const pageId = target.page.id
      const saved = await setSectionHandoff(canvas, pageId, input.section_id, input, { id: userId, name }, actor)
      if (!saved.ok) return saved
      return { ok: true, data: { pageId, section_id: input.section_id, handoff: saved.handoff }, arranged: true }
    },
  },
  create_section: {
    access: 'edit',
    run(input, { canvas, actor }) {
      return editSections(canvas, actor, () => createSection(canvas, input))
    },
  },
  update_section: {
    access: 'edit',
    run(input, { canvas, actor }) {
      return editSections(canvas, actor, () => updateSection(canvas, input))
    },
  },
  delete_section: {
    access: 'edit',
    run(input, { canvas, actor }) {
      return editSections(canvas, actor, () => {
        const found = findSection(canvas, input)
        if (typeof found === 'string') return found
        return { pageId: found.page.id, changes: [{ before: found.section, after: null }] }
      })
    },
  },
} satisfies { [Name in keyof typeof sectionToolShapes]: SharedToolHandler<Name> }
