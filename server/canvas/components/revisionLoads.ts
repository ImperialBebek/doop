import { MAX_COMPONENT_HISTORY, type ComponentDef, type ComponentSnapshot } from '../../../shared/components.ts'
import type { Canvas } from '../../../shared/types.ts'
import * as persist from '../../db/persist.ts'
import { backendFor } from '../canvasBackend.ts'
import { readsKeptRevisions } from '../frames/frameRest.ts'

/** Stored revisions at or above the current revision belong to a previous component that used this ID. */
function joinedHistory(stored: readonly ComponentSnapshot[], def: ComponentDef): ComponentSnapshot[] {
  const byRev = new Map<number, ComponentSnapshot>()
  for (const entry of stored) if (entry.rev < def.rev) byRev.set(entry.rev, entry)
  for (const entry of def.history) byRev.set(entry.rev, entry)
  return [...byRev.values()].sort((a, b) => a.rev - b.rev).slice(-MAX_COMPONENT_HISTORY)
}

/** The earlier revisions of a canvas's components: read when something needs them, dropped when idle. */
export class RevisionLoads {
  private readonly canvas: (id: string) => Canvas | undefined
  /** Tracks last use for eviction. An absent entry means revisions may need loading. */
  private used = new Map<string, number>()
  private reading = new Map<string, Promise<void>>()

  constructor(canvas: (id: string) => Canvas | undefined) {
    this.canvas = canvas
  }

  get size() {
    return this.used.size
  }

  /** Every revision of the canvas's components is in memory. */
  isLoaded(canvasId: string): boolean {
    return this.used.has(canvasId)
  }

  isReading(canvasId: string): boolean {
    return this.reading.has(canvasId)
  }

  noteLoaded(canvasId: string) {
    this.used.set(canvasId, Date.now())
  }

  forget(canvasId: string) {
    this.used.delete(canvasId)
  }

  /** Until this resolves, history can be incomplete. A stale save needs the revision its instance was based on. */
  load(canvasId: string): Promise<void> {
    return this.gate(canvasId) ?? Promise.resolve()
  }

  /** Undefined lets a write proceed without yielding. */
  gate(canvasId: string): Promise<void> | undefined {
    if (this.ready(canvasId)) return undefined
    let reading = this.reading.get(canvasId)
    if (!reading) {
      reading = persist
        .readComponentRevisions(canvasId)
        .then((read) => {
          const canvas = this.canvas(canvasId)
          if (canvas && !this.used.has(canvasId)) this.take(canvas, read)
        })
        .finally(() => this.reading.delete(canvasId))
      this.reading.set(canvasId, reading)
    }
    return reading
  }

  /** Reads them if any of this stored HTML looks at them. */
  async loadFor(canvasId: string, stored: Iterable<string>) {
    const canvas = this.canvas(canvasId)
    if (!canvas || this.used.has(canvasId)) return
    const defs = canvas.components ?? []
    if (!defs.length) return
    for (const html of stored) if (readsKeptRevisions(html, defs)) return this.load(canvasId)
  }

  /** Checking readiness also refreshes the eviction timer. */
  private ready(canvasId: string): boolean {
    const canvas = this.canvas(canvasId)
    if (!canvas) return true
    if (!this.used.has(canvasId) && canvas.components?.length) return false
    this.noteLoaded(canvasId)
    return true
  }

  /** Merge in-memory revisions too. Their writes may still be pending. */
  private take(canvas: Canvas, read: ReadonlyMap<string, readonly ComponentSnapshot[]>) {
    for (const def of canvas.components ?? []) {
      const stored = read.get(def.id)
      if (stored?.length) def.history = joinedHistory(stored, def)
    }
    this.noteLoaded(canvas.id)
  }

  /** Only discard history the backend can reload. */
  evict(idle: (canvasId: string, usedAt: number) => boolean) {
    for (const [canvasId, usedAt] of this.used) {
      if (!idle(canvasId, usedAt)) continue
      const canvas = this.canvas(canvasId)
      if (canvas && !backendFor(canvas).revisionsStored(canvasId)) continue
      for (const def of canvas?.components ?? []) def.history = []
      this.used.delete(canvasId)
    }
  }
}
