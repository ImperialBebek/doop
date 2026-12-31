import type { FrameFields } from './frameFields.ts'
import { MAX_STACK_WRITES } from './frameStack.ts'

type Point = { x: number; y: number }

export interface SectionFrameMove {
  id: string
  before: Point
  after: Point
}

function point(value: unknown): value is Point {
  return (
    !!value &&
    typeof value === 'object' &&
    'x' in value &&
    typeof value.x === 'number' &&
    Math.abs(value.x) <= 1_000_000 &&
    'y' in value &&
    typeof value.y === 'number' &&
    Math.abs(value.y) <= 1_000_000
  )
}

export function validSectionMoves(value: unknown): value is SectionFrameMove[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_STACK_WRITES &&
    value.every(
      (move: Partial<SectionFrameMove> | null) =>
        typeof move?.id === 'string' &&
        !!move.id &&
        !move.id.includes('\u0000') &&
        point(move.before) &&
        point(move.after),
    ) &&
    new Set(value.map((move: SectionFrameMove) => move.id)).size === value.length
  )
}

export function framesForMove(
  canvasId: string,
  pages: readonly string[],
  pageId: string,
  moves: readonly SectionFrameMove[],
  read: (id: string) => FrameFields | undefined,
) {
  if (!pages.includes(pageId)) return
  const checked: { frame: FrameFields; patch: Point }[] = []
  for (const { id, before, after } of moves) {
    const frame = read(id)
    if (
      !frame ||
      frame.canvasId !== canvasId ||
      (frame.pageId ?? pages[0]) !== pageId ||
      frame.locked ||
      frame.x !== before.x ||
      frame.y !== before.y
    )
      return
    checked.push({ frame, patch: { x: after.x, y: after.y } })
  }
  return checked
}
