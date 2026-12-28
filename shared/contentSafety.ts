export const SAFETY_PAGE_SIZE = 50
export const REPORT_KINDS = ['user', 'comment', 'frame', 'task'] as const
export type ReportKind = (typeof REPORT_KINDS)[number]

export interface SafetyReport {
  id: string
  canvasId: string
  canvasOwnerId?: string
  kind: ReportKind
  targetId: string | null
  threadId?: string
  reason: string
  details: string
  subjectId: string | null
  createdAt: number
}
