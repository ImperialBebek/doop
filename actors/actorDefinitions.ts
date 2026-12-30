import { MAX_COMPONENT_HISTORY, type ComponentDef, type ComponentSnapshot } from '../shared/components.ts'
import type { StoredRead } from '../shared/frameWake.ts'
import { componentDefinitions, componentVersions, keptSnapshots, type SqlDatabase } from './actor-db/rows.ts'

export type { SqlDatabase } from './actor-db/rows.ts'

type Kept = { rev: number; updatedAt: number; def: ComponentDef }

export const RENDERED_FRAMES_CHARS = 16_000_000

/**
 * Preserve object identity for the engine's caches until a definition changes. Load history lazily because it
 * can contain many copies of the markup.
 */
export class ActorDefinitions {
  private readonly kept = new Map<string, Kept>()
  private changes = 0
  private readonly frames = new Map<string, { updatedAt: number; read: StoredRead }>()
  private framesChars = 0

  private readonly db: SqlDatabase

  constructor(db: SqlDatabase) {
    this.db = db
  }

  /** Include deleted definitions so existing references can still render. */
  read(): ComponentDef[] {
    const held = componentVersions(this.db)
    const missing = held.filter((row) => {
      const kept = this.kept.get(row.id)
      return !kept || kept.rev !== row.rev || kept.updatedAt !== row.updatedAt
    })
    for (const row of componentDefinitions(
      this.db,
      missing.map((entry) => entry.id),
    ))
      this.kept.set(row.id, { rev: row.rev, updatedAt: row.updatedAt, def: this.definition(row) })
    const ids = new Set(held.map((row) => row.id))
    let gone = 0
    for (const id of this.kept.keys()) if (!ids.has(id) && this.kept.delete(id)) gone++
    if (missing.length || gone) this.changed()
    return held
      .flatMap((row) => this.kept.get(row.id)?.def ?? [])
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  /** Equal revisions guarantee the same definition objects. */
  revision(): number {
    return this.changes
  }

  forget(id: string) {
    if (this.kept.delete(id)) this.changed()
  }

  forgetAll() {
    this.kept.clear()
    this.changed()
  }

  /**
   * Writes often inspect the same large frame for a main. Invalidate renders on changes to either the frame or
   * its definitions.
   */
  renderedFrame(frameId: string, updatedAt: number): StoredRead | undefined {
    const kept = this.frames.get(frameId)
    if (!kept || kept.updatedAt !== updatedAt) return undefined
    /* most lately used last */
    this.frames.delete(frameId)
    this.frames.set(frameId, kept)
    return kept.read
  }

  /** Cache missing references alongside HTML so later writes get the same diagnostics. */
  keepRenderedFrame(frameId: string, updatedAt: number, read: StoredRead, at: number) {
    if (at !== this.changes || read.failure !== undefined || read.html.length > RENDERED_FRAMES_CHARS) return
    this.dropFrame(frameId)
    this.frames.set(frameId, { updatedAt, read })
    this.framesChars += read.html.length
    for (const oldest of this.frames.keys()) {
      if (this.framesChars <= RENDERED_FRAMES_CHARS) break
      this.dropFrame(oldest)
    }
  }

  forgetFrames() {
    this.frames.clear()
    this.framesChars = 0
  }

  private dropFrame(frameId: string) {
    this.framesChars -= this.frames.get(frameId)?.read.html.length ?? 0
    this.frames.delete(frameId)
  }

  private changed() {
    this.changes++
    this.forgetFrames()
  }

  /**
   * Spreading a definition also triggers the history read. Storage failures must escape the renderer's
   * placeholder fallback.
   */
  private definition(row: { id: string; def: string }): ComponentDef {
    const def = JSON.parse(row.def) as ComponentDef
    const read = () => this.revisions(row.id)
    Object.defineProperty(def, 'history', {
      enumerable: true,
      configurable: true,
      get() {
        const history = read()
        Object.defineProperty(def, 'history', { value: history, enumerable: true, configurable: true, writable: true })
        return history
      },
    })
    return def
  }

  private revisions(componentId: string): ComponentSnapshot[] {
    return keptSnapshots(this.db, componentId, MAX_COMPONENT_HISTORY).map(
      (snapshot) => JSON.parse(snapshot) as ComponentSnapshot,
    )
  }
}
