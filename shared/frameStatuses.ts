import type { FrameApproval } from './types.ts'

/** Workspace labels can change. Use the category to decide whether a status counts as sign-off. */
export const FRAME_STATUS_CATEGORIES = ['draft', 'review', 'approved', 'done'] as const
export type FrameStatusCategory = (typeof FRAME_STATUS_CATEGORIES)[number]

export interface FrameStatus {
  /** stable id; frames and automations name a status by it */
  id: string
  name: string
  /** `#rrggbb` */
  color: string
  category: FrameStatusCategory
}

export const MAX_FRAME_STATUSES = 20
export const MAX_FRAME_STATUS_NAME = 40

export const DEFAULT_FRAME_STATUSES: readonly FrameStatus[] = [
  { id: 'draft', name: 'Draft', color: '#9c9b99', category: 'draft' },
  { id: 'review', name: 'Ready for review', color: '#d97706', category: 'review' },
  { id: 'approved', name: 'Approved', color: '#16a34a', category: 'approved' },
  { id: 'done', name: 'Implemented', color: '#0177d3', category: 'done' },
]

export function isFrameStatusCategory(value: unknown): value is FrameStatusCategory {
  return FRAME_STATUS_CATEGORIES.includes(value as FrameStatusCategory)
}

/** Signed off: OK to build (approved) or built (done). */
export function isSignOff(category: FrameStatusCategory): boolean {
  return category === 'approved' || category === 'done'
}

/** The category a frame's approval record puts it in. Records from before
 *  statuses carry only the legacy `status`. */
export function approvalCategory(approval: FrameApproval | null | undefined): FrameStatusCategory {
  if (!approval) return 'draft'
  if (approval.category) return approval.category
  if (approval.status === 'ready_for_dev') return 'approved'
  if (approval.status === 'needs_review') return 'review'
  return 'draft'
}

/** The frame is signed off for implementation (approved or done). */
export function isApproved(approval: FrameApproval | null | undefined): boolean {
  return isSignOff(approvalCategory(approval))
}

/** The frame left a sign-off because its design changed, not because someone
 *  moved it (the editor says "changed since approved"). */
export function isReopened(approval: FrameApproval | null | undefined): boolean {
  if (!approval) return false
  return approval.reopened === true || (!approval.category && approval.status === 'needs_review')
}

/** The pre-statuses reading of a category, still written on every record so
 *  clients and agents that know only `ready_for_dev` keep working. */
function legacyApprovalStatus(category: FrameStatusCategory): FrameApproval['status'] {
  if (isSignOff(category)) return 'ready_for_dev'
  return category === 'review' ? 'needs_review' : 'draft'
}

/** The first status of a category: where a frame lands when its own status is
 *  gone from the list, or when an edit reopens it (the first `review`). */
function firstOfCategory(statuses: readonly FrameStatus[], category: FrameStatusCategory): FrameStatus {
  return (
    statuses.find((s) => s.category === category) ??
    DEFAULT_FRAME_STATUSES.find((s) => s.category === category) ??
    DEFAULT_FRAME_STATUSES[0]!
  )
}

/** The status a frame is in: its own when the list still has it, else the
 *  first of its category. */
export function frameStatusOf(
  approval: FrameApproval | null | undefined,
  statuses: readonly FrameStatus[],
): FrameStatus {
  const category = approvalCategory(approval)
  const own = approval?.statusId ? statuses.find((s) => s.id === approval.statusId) : undefined
  return own && own.category === category ? own : firstOfCategory(statuses, category)
}

/** The first draft status is a frame with no status at all: moving there
 *  clears the record, so nothing remembers the move. */
export function clearsStatus(status: FrameStatus, statuses: readonly FrameStatus[]): boolean {
  return status.id === firstOfCategory(statuses, 'draft').id
}

/** What a frame's status reads as for agents: the status's name and category,
 *  plus the pre-statuses `approvalStatus` older agents filter on. */
export interface FrameStatusView {
  status: string
  statusCategory: FrameStatusCategory
  approvalStatus: FrameApproval['status']
}

export function statusView(
  approval: FrameApproval | null | undefined,
  statuses: readonly FrameStatus[],
): FrameStatusView {
  const status = frameStatusOf(approval, statuses)
  return { status: status.name, statusCategory: status.category, approvalStatus: legacyApprovalStatus(status.category) }
}

/** Who moves a frame to a status, and the version of it they saw. */
export interface StatusSetter {
  user: { id: string; name: string }
  /** the agent that set it for the person, when one did */
  agentName?: string
  at: number
  frameUpdatedAt: number
}

/** The record a frame carries once moved to `status`: null for the first draft
 *  status (no status), else the status with who set it. */
export function statusRecord(
  status: FrameStatus,
  statuses: readonly FrameStatus[],
  by: StatusSetter,
): FrameApproval | null {
  if (clearsStatus(status, statuses)) return null
  return {
    status: legacyApprovalStatus(status.category),
    statusId: status.id,
    category: status.category,
    approvedBy: by.user.name,
    approvedByUserId: by.user.id,
    approvedAt: by.at,
    approvedFrameUpdatedAt: by.frameUpdatedAt,
    ...(by.agentName ? { approvedVia: by.agentName } : {}),
  }
}

/** A signed-off record after its design changed: the first review status,
 *  keeping the sign-off it lost as attribution. */
export function reopenedRecord(approval: FrameApproval): FrameApproval {
  const { statusId: _statusId, ...signOff } = approval
  return { ...signOff, status: 'needs_review', category: 'review', reopened: true }
}

/* a Map, so a name like `constructor` or `__proto__` finds nothing */
const LEGACY_NAMES = new Map<string, FrameStatusCategory>([
  ['ready_for_dev', 'approved'],
  ['needs_review', 'review'],
])

/** A status named the way an agent or an older client names one: its id, its
 *  name (any case), a category, or a legacy value (`ready_for_dev`, `draft`). */
export function findFrameStatus(statuses: readonly FrameStatus[], query: string): FrameStatus | undefined {
  const q = query.trim()
  if (!q) return undefined
  const byId = statuses.find((s) => s.id === q)
  if (byId) return byId
  const lower = q.toLowerCase()
  const byName = statuses.find((s) => s.name.toLowerCase() === lower)
  if (byName) return byName
  const category = LEGACY_NAMES.get(lower) ?? (isFrameStatusCategory(lower) ? lower : undefined)
  return category ? firstOfCategory(statuses, category) : undefined
}

/** The status a request to set one names: `statusId`, or the pre-statuses
 *  `status: ready_for_dev | draft`. Undefined when it names none of `statuses`. */
export function requestedStatus(
  statuses: readonly FrameStatus[],
  { statusId, status }: { statusId?: unknown; status?: unknown },
): FrameStatus | undefined {
  if (typeof statusId === 'string') return statuses.find((s) => s.id === statusId)
  if (status === 'ready_for_dev' || status === 'draft') return findFrameStatus(statuses, status)
  return undefined
}

const STATUS_ID = /^[A-Za-z0-9_-]{1,32}$/
const HEX = /^#[0-9a-fA-F]{6}$/

/** A workspace's list as an admin sent it: the statuses, or what is wrong.
 *  At least one status per category, unique ids and names, at most 20. */
export function parseFrameStatuses(raw: unknown): FrameStatus[] | string {
  if (!Array.isArray(raw)) return 'statuses must be a list'
  if (raw.length > MAX_FRAME_STATUSES) return `at most ${MAX_FRAME_STATUSES} statuses`
  const out: FrameStatus[] = []
  const ids = new Set<string>()
  const names = new Set<string>()
  for (const item of raw as unknown[]) {
    if (!item || typeof item !== 'object') return 'every status must be an object'
    const r = item as Record<string, unknown>
    const id = typeof r.id === 'string' ? r.id.trim() : ''
    const name = typeof r.name === 'string' ? r.name.trim().replace(/\s+/g, ' ') : ''
    const color = typeof r.color === 'string' ? r.color.trim().toLowerCase() : ''
    if (!STATUS_ID.test(id)) return 'every status needs an id of letters, digits, - or _'
    if (!name) return 'every status needs a name'
    if (name.length > MAX_FRAME_STATUS_NAME) return `status names are at most ${MAX_FRAME_STATUS_NAME} characters`
    if (!HEX.test(color)) return `“${name}” needs a color like #16a34a`
    if (!isFrameStatusCategory(r.category)) return `“${name}” needs a category: draft, review, approved or done`
    if (ids.has(id)) return `two statuses share the id ${id}`
    if (names.has(name.toLowerCase())) return `two statuses are called “${name}”`
    ids.add(id)
    names.add(name.toLowerCase())
    out.push({ id, name, color, category: r.category })
  }
  for (const category of FRAME_STATUS_CATEGORIES)
    if (!out.some((s) => s.category === category)) return `keep at least one ${category} status`
  /* listed by category, in the order given within one */
  return FRAME_STATUS_CATEGORIES.flatMap((category) => out.filter((s) => s.category === category))
}

/** What agents are shown of a list: no colors. */
export function statusesForAgents(statuses: readonly FrameStatus[]): Omit<FrameStatus, 'color'>[] {
  return statuses.map(({ id, name, category }) => ({ id, name, category }))
}
