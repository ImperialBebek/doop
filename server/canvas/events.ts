import type { Actor, ActorKind, AgentTask, ElementComment, Frame } from '../../shared/types.ts'

/* Notification failures must not roll back a canvas write. */
export type CanvasEvent =
  /* `frame` is an element comment's frame; a canvas comment has none */
  /* `mentions`: the people the text @mentions (shared/personMentions.ts) */
  | {
      type: 'comment.created'
      comment: ElementComment
      frame: Frame | undefined
      actorKind: ActorKind
      mentions?: string[]
    }
  | {
      type: 'comment.replied'
      comment: ElementComment
      frame: Frame | undefined
      actorKind: ActorKind
      mentions?: string[]
    }
  /** the root of a thread (or a lone reply) was resolved; `by` is a display name */
  | { type: 'comment.resolved'; comment: ElementComment; frame: Frame | undefined; by: string }
  | { type: 'frame.created'; frame: Frame; actor: Actor }
  /** a card an agent finished — status tasks ending are not events */
  | { type: 'task.completed'; task: AgentTask }
  | { type: 'task.failed'; task: AgentTask; reason: string }
  /** an image landed in object storage for a canvas (fonts, avatars and svg are not events) */
  | { type: 'asset.stored'; asset: { id: string; mime: string; ext: string; size: number; canvasId: string } }

export type CanvasEventListener = (canvasId: string, event: CanvasEvent) => void

const listeners = new Set<CanvasEventListener>()

/** Observe every canvas event; returns the unsubscribe. */
export function onCanvasEvent(listener: CanvasEventListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function emitCanvasEvent(canvasId: string, event: CanvasEvent): void {
  for (const listener of listeners) {
    try {
      listener(canvasId, event)
    } catch (err) {
      console.error(`[events] ${event.type} listener failed`, err)
    }
  }
}
