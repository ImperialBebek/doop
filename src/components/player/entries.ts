import type { OverlaySettings, ProtoTransition } from '../../../shared/prototype'

export type Point = { x: number; y: number }

export interface OverlayAnchor {
  id?: number
  senderKey: number
  trigger: Point
  initialBasePoint: Point
}

/* Each visit has its own identity and arrival transition so Back can play it in reverse. */
export interface Entry {
  key: number
  frameId: string
  transition: ProtoTransition
  duration: number
  depth: number
  scroll?: { left: number; top: number }
  /** an overlay: where it opens and how it closes */
  overlay?: OverlaySettings
  anchor?: OverlayAnchor
}

/* a navigation in flight: both screens are mounted until it settles */
export interface Move {
  from: Entry
  to: Entry
  transition: ProtoTransition
  duration: number
  back: boolean
  ready: boolean
}

export function entryFor(
  frameId: string,
  key: number,
  transition: ProtoTransition = 'instant',
  duration = 0,
  depth = 0,
): Entry {
  return { key, frameId, transition, duration, depth }
}
