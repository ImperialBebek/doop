import type { Canvas } from '../../shared/types.ts'
import { contentLoaded, setContent, type LoadedContent } from './canvasContent.ts'
import type { CanvasLifecycle } from './canvasLifecycle.ts'

const CONTENT_READS_AT_ONCE = 4

const DONE = Promise.resolve()
const NOTHING_MISSED: Promise<ReadonlySet<string>> = Promise.resolve(new Set<string>())

interface KeptPerCanvas {
  /** Return undefined if already loaded. A cache hit still counts as use. */
  load(canvasId: string): Promise<void> | undefined
  evict(idle: (canvasId: string, usedAt: number) => boolean): void
}

/** What a canvas's frames are rendered from: its components and tokens, and those of the canvases it takes
 *  components from. */
export class ContentLoads {
  private readonly canvas: (id: string) => Canvas | undefined
  private readonly lifecycle: CanvasLifecycle
  private asleep = new Map<string, () => Promise<LoadedContent>>()
  private reading = new Map<string, Promise<void>>()
  /** Workspace libraries and canvases that supply linked components. */
  private reach: (canvas: Canvas) => Iterable<string> = () => []
  private openReach: (canvas: Canvas) => Promise<ReadonlySet<string>> = () => NOTHING_MISSED
  private reachLoaded = new Set<string>()
  private keptPerCanvas: KeptPerCanvas[] = []

  constructor(canvas: (id: string) => Canvas | undefined, lifecycle: CanvasLifecycle) {
    this.canvas = canvas
    this.lifecycle = lifecycle
  }

  /** How many canvases in memory have their content still to be read. */
  get asleepCount() {
    return this.asleep.size
  }

  /** The canvas came into memory without its content, which `read` answers. */
  leftOut(canvasId: string, read: () => Promise<LoadedContent>) {
    this.asleep.set(canvasId, read)
  }

  forget(canvasId: string) {
    this.asleep.delete(canvasId)
    this.reachLoaded.delete(canvasId)
  }

  keepPerCanvas(kept: KeptPerCanvas) {
    this.keptPerCanvas.push(kept)
  }

  evictKept(idle: (canvasId: string, usedAt: number) => boolean) {
    for (const kept of this.keptPerCanvas) kept.evict(idle)
  }

  setReach(
    reach: (canvas: Canvas) => Iterable<string>,
    open: (canvas: Canvas) => Promise<ReadonlySet<string>> = () => NOTHING_MISSED,
  ) {
    this.reach = reach
    this.openReach = open
  }

  /** A new link affects one canvas. Publishing or withdrawing a library can affect many. */
  reachChanged(canvasId?: string) {
    if (canvasId === undefined) this.reachLoaded.clear()
    else this.reachLoaded.delete(canvasId)
  }

  /** Fail if the canvas's own content is unavailable. Retry missing dependencies on the next open. */
  load(canvasId: string): Promise<void> {
    if (!this.canvas(canvasId))
      return this.lifecycle.readIn(canvasId).then((read) => (read ? this.load(canvasId) : undefined))
    this.lifecycle.useCanvas(canvasId)
    const content = this.loadOwn(canvasId)
    const reads = this.loadKept(canvasId)
    if (content === DONE && !reads) return DONE
    /* A slow actor read can outlast the eviction timeout. */
    return this.lifecycle.loading(canvasId, reads ? Promise.all([content, ...reads]).then(() => undefined) : content)
  }

  loadOwn(canvasId: string): Promise<void> {
    if (this.reachLoaded.has(canvasId) && !this.asleep.has(canvasId)) return DONE
    const canvas = this.canvas(canvasId)
    return canvas ? this.wake(canvas) : DONE
  }

  private loadKept(canvasId: string): Promise<void>[] | undefined {
    let reads: Promise<void>[] | undefined
    for (const kept of this.keptPerCanvas) {
      const read = kept.load(canvasId)
      if (read) (reads ??= []).push(read)
    }
    return reads
  }

  /** In tolerant mode, return the IDs of failed reads. A missing row is skipped in either mode. */
  async loadOthers(canvasIds: Iterable<string>, { tolerant }: { tolerant: boolean }): Promise<Set<string>> {
    const unavailable = new Set<string>()
    const ids = [...new Set(canvasIds)]
    /* Refresh usage before these canvases wait for a reader. */
    for (const id of ids) if (this.canvas(id)) this.lifecycle.useCanvas(id)
    /* Each actor handles one call at a time, so parallelize across canvases. */
    let next = 0
    const reader = async () => {
      while (next < ids.length) {
        const id = ids[next++]!
        try {
          if (this.canvas(id) || (await this.lifecycle.readIn(id)))
            await Promise.all([this.read(id), ...(this.loadKept(id) ?? [])])
        } catch (error) {
          if (!tolerant) throw error
          console.error('[store] a canvas another one reads from could not be read; left out', id, error)
          unavailable.add(id)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONTENT_READS_AT_ONCE, ids.length) }, reader))
    return unavailable
  }

  private async wake(canvas: Canvas) {
    await this.read(canvas.id)
    let opened = true
    await this.openReach(canvas).then(
      (missed) => {
        opened = !missed.size
      },
      (error: unknown) => {
        console.error('[store] the libraries a canvas reads from could not be read; left out', canvas.id, error)
        opened = false
      },
    )
    /* Discover linked sources only after reading the component definitions. */
    const unavailable = await this.loadOthers(this.reach(canvas), { tolerant: true })
    if (opened && !unavailable.size && this.canvas(canvas.id) === canvas) this.reachLoaded.add(canvas.id)
  }

  /** Even a read on behalf of another canvas must prevent eviction until it finishes. */
  private read(canvasId: string): Promise<void> {
    const read = this.asleep.get(canvasId)
    if (!read) return DONE
    let reading = this.reading.get(canvasId)
    if (!reading) {
      reading = read()
        .then((content) => {
          const canvas = this.canvas(canvasId)
          if (canvas && this.asleep.delete(canvasId)) setContent(canvas, content)
        })
        .finally(() => this.reading.delete(canvasId))
      this.reading.set(canvasId, reading)
    }
    return this.lifecycle.loading(canvasId, reading)
  }

  /** Keep libraries and linked sources available to synchronous readers on the remaining canvases. */
  reachedFromOthers(dropping: ReadonlySet<string>): Set<string> {
    const reached = new Set<string>()
    for (const canvasId of this.lifecycle.residentIds()) {
      const canvas = this.canvas(canvasId)
      if (!canvas || dropping.has(canvasId) || !contentLoaded(canvas)) continue
      try {
        for (const other of this.reach(canvas)) reached.add(other)
      } catch (error) {
        console.error('[store] could not tell what a canvas takes components from', canvasId, error)
      }
    }
    return reached
  }
}
