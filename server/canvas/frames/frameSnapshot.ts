import { wireComponent, type ComponentDef } from '../../../shared/components.ts'
import type { Frame } from '../../../shared/types.ts'
import { resident } from './frameHtml.ts'
import { standingMap } from './frameMaps.ts'

export type FrameDocument =
  | { html: string }
  | { id: string; source: string; defs: readonly ComponentDef[]; digest?: string }

export const readBatchChars = 512 * 1024

/** Capture one revision without invoking compact getters. The store replaces
 * definitions, so each batch shares copies without retaining old revisions.
 * Frames held as their references exclude hollow definitions and out-of-date instances. */
export function frameSnapshots() {
  const copies = new Map<ComponentDef, ComponentDef>()
  function copy(def: ComponentDef) {
    let kept = copies.get(def)
    if (!kept) {
      kept = { ...wireComponent(def), history: [] }
      copies.set(def, kept)
    }
    return kept
  }
  return (frame: Frame): FrameDocument => {
    const compact = resident(frame) ?? standingMap(frame)
    if (!compact?.defs) return { html: frame.html }
    const { source, defs, digest } = compact
    return { id: frame.id, source, digest, defs: defs.map(copy) }
  }
}

/** Allow space for metadata so even a batch of empty frames has a limit. */
export function documentSize(input: FrameDocument) {
  return (
    1024 +
    ('html' in input
      ? input.html.length
      : input.source.length + input.defs.reduce((n, def) => n + def.template.length + def.css.length, 0))
  )
}
