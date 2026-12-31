import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { DOOP_ATTR } from './doopAttrs.ts'
import { composeFrameHtml, type FrameResources } from './frameCompose.ts'
import { approvalCategory, isApproved, isReopened } from './frameStatuses.ts'
import { frameSection, pageSectionContents, sectionContents } from './sectionGeometry.ts'
import type { CanvasPageInfo, CanvasSection, Frame } from './types.ts'

export type SectionHandoffStatus = 'ready_for_dev' | 'completed'

export interface SectionHandoff {
  sectionId: string
  status: SectionHandoffStatus
  note?: string
  approvedBy: string
  approvedByUserId: string
  approvedVia?: string
  approvedAt: number
  snapshot: string
}

const encoder = new TextEncoder()
const digest = (value: string) => bytesToHex(sha256(encoder.encode(value)))
const stamp = new RegExp(` ${DOOP_ATTR.id}="[a-z0-9]{6}"(?=\\s*\\/?>)`, 'g')

function byId([a]: readonly [string, ...unknown[]], [b]: readonly [string, ...unknown[]]) {
  return a < b ? -1 : a > b ? 1 : 0
}

type DesignDigest = (frame: Frame) => string

function reviewPage(page: CanvasPageInfo, designDigest: DesignDigest) {
  const designs = new Map<string, readonly [string, string | undefined, number, number, number, string]>()
  return (contents: ReturnType<typeof sectionContents<Frame>>) => {
    const { sections, parentById, frames } = contents
    const section = sections[0]!
    const record = page.sectionHandoffs?.find((r) => r.sectionId === section.id)
    const children = sections.slice(1).map((s) => [s.id, parentById.get(s.id)?.id] as const)
    const screens = frames.map((frame) => {
      let design = designs.get(frame.id)
      if (!design) {
        const owner = frameSection(frame, page.sections ?? [])
        design = [frame.id, owner?.id, frame.width, frame.height, frame.rotation ?? 0, designDigest(frame)]
        designs.set(frame.id, design)
      }
      return design
    })
    const snapshot = digest(JSON.stringify([page.id, section.id, children.sort(byId), screens.sort(byId)]))
    const version = digest(JSON.stringify([snapshot, sectionHandoffRevision(page, section.id)]))
    return {
      record,
      version,
      snapshot,
      frames,
      changed: !!record && record.snapshot !== snapshot,
      signedOff: frames.filter((f) => isApproved(f.approval)).length,
      done: frames.filter((f) => approvalCategory(f.approval) === 'done').length,
      reopened: frames.filter((f) => isReopened(f.approval)).length,
    }
  }
}

export function handoffDigest(html: string, resources: FrameResources) {
  return digest(composeFrameHtml(html, resources).replace(stamp, ''))
}

const cache = new WeakMap<Frame, FrameResources & { hash: string }>()
export function handoffDesigns(resources: FrameResources): DesignDigest {
  return (frame) => {
    const cached = cache.get(frame)
    if (
      cached &&
      cached.tokens === resources.tokens &&
      cached.themes === resources.themes &&
      cached.components === resources.components
    )
      return cached.hash
    const hash = handoffDigest(frame.html, resources)
    cache.set(frame, { ...resources, hash })
    return hash
  }
}

export function sectionHandoff(
  page: CanvasPageInfo,
  section: CanvasSection,
  frames: readonly Frame[],
  design: DesignDigest,
) {
  return reviewPage(page, design)(sectionContents(section, page.sections ?? [], frames))
}

export function pageSectionHandoffs(page: CanvasPageInfo, frames: readonly Frame[], design: DesignDigest) {
  const reviews = new Map<string, ReturnType<typeof sectionHandoff>>()
  if (!page.sectionHandoffs?.length) return reviews
  const signed = new Set(page.sectionHandoffs.map((r) => r.sectionId))
  const review = reviewPage(page, design)
  for (const contents of pageSectionContents(page.sections ?? [], frames)) {
    const id = contents.sections[0]!.id
    if (signed.has(id)) reviews.set(id, review(contents))
  }
  return reviews
}

export function sectionHandoffRevision(page: CanvasPageInfo, sectionId: string): number {
  const revision = page.sectionHandoffRevisions?.[sectionId]
  if (typeof revision === 'number') return revision
  return page.sectionHandoffs?.find((record) => record.sectionId === sectionId)?.approvedAt ?? 0
}

export function applyHandoff(
  page: CanvasPageInfo,
  sectionId: string,
  record: SectionHandoff | null,
  revision: number,
): CanvasPageInfo {
  if (revision <= sectionHandoffRevision(page, sectionId)) return page
  const { sectionHandoffs, sectionHandoffRevisions, ...rest } = page
  const kept = sectionHandoffs?.filter((r) => r.sectionId !== sectionId) ?? []
  if (record) kept.push(record)
  return {
    ...rest,
    ...(kept.length ? { sectionHandoffs: kept } : {}),
    sectionHandoffRevisions: { ...sectionHandoffRevisions, [sectionId]: revision },
  }
}
