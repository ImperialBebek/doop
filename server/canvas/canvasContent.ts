import type { ComponentDef } from '../../shared/components.ts'
import type { DesignToken } from '../../shared/designTokens.ts'
import type { Canvas } from '../../shared/types.ts'

/**
 * A canvas on an actor, the one place its components and tokens are kept
 * (`frameStore: 'actor'`, server/canvas/actor/actorContent.ts), has none of them in memory when it is read:
 * `store.loadContent` reads them from the actor the first time something needs the canvas.
 * Until then `components` and `tokens` are accessors that throw on read, as an unloaded
 * frame's `html` does (server/canvas/frames/frameHtml.ts), so a code path that forgot to load fails loudly
 * instead of taking the canvas for one with no components and writing that back.
 *
 * The accessors are not enumerable: a spread or a JSON copy of an unloaded canvas (a
 * dashboard row, a page copy's canvas columns) leaves them out rather than throwing, and
 * reads nothing through them.
 */

export class CanvasContentNotLoadedError extends Error {
  readonly canvasId: string

  constructor(canvasId: string) {
    super(
      `canvas ${canvasId}'s components and tokens were read before they were loaded from its actor: await store.loadContent at the entry point`,
    )
    this.canvasId = canvasId

    this.name = 'CanvasContentNotLoadedError'
  }
}

/** Called on every read of unloaded content, so the store can start loading it and a
 *  retry succeeds. */
let onMiss: (canvasId: string) => void = () => {}

export function setContentMissHandler(handler: (canvasId: string) => void) {
  onMiss = handler
}

const FIELDS = ['components', 'tokens'] as const

/** What a canvas's actor keeps for it, as memory holds it. */
export interface LoadedContent {
  components: ComponentDef[]
  tokens: DesignToken[]
  /** undefined when the canvas has none */
  themes: string[] | undefined
}

/** Leave the canvas's components and tokens out of memory until they are read from its actor. */
export function unloadContent(canvas: Canvas) {
  for (const field of FIELDS) {
    Object.defineProperty(canvas, field, {
      enumerable: false,
      configurable: true,
      get() {
        onMiss(canvas.id)
        throw new CanvasContentNotLoadedError(canvas.id)
      },
      set() {
        throw new CanvasContentNotLoadedError(canvas.id)
      },
    })
  }
}

/** Take what the actor keeps into memory: from here on the canvas reads like any other. */
export function setContent(canvas: Canvas, content: LoadedContent) {
  for (const field of FIELDS) {
    const value = content[field]
    /* a canvas with none leaves the field out, as one read from the database does */
    if (value.length)
      Object.defineProperty(canvas, field, { value, writable: true, enumerable: true, configurable: true })
    else delete canvas[field]
  }
  if (content.themes?.length) canvas.tokenThemes = [...content.themes]
  else delete canvas.tokenThemes
}

/** The canvas's components and tokens are in memory: always, unless they live in its
 *  actor and have not been read yet. */
export function contentLoaded(canvas: Canvas): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(canvas, 'components')
  return descriptor === undefined || 'value' in descriptor
}
