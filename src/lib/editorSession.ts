import { FrameRenderer } from './frameRenderer'
import { CanvasViews } from './canvasViews'
import type { MappedText } from '../../shared/frameMap'
import type { PropertyCommand } from '../../shared/componentPropertyCommand'
import { nanoid } from 'nanoid'
import { createStore } from 'zustand/vanilla'
import type { HistoryEntry } from './history'
import type { Command } from './history/entries'
import { framePageId } from '../../shared/pages'
import type { WireCanvas, WireFrame } from '../../shared/types'
import type { SectionFrameMove } from '../../shared/sectionMoves'
import type { FlagQueue } from './frameMutations'
import type { Flags } from './theirSaves'

export interface StylePriority {
  selector: string
  fallback: string | null
}

type SectionPreview = { pageId: string; frames: SectionFrameMove[]; cancel(): void }

type HtmlDraft = { html: string; state: 'dirty' } | { state: 'saved' }

/** One visit to a canvas. Already submitted writes may finish after navigation,
 *  but they cannot publish into a later visit, even to the same canvas. */
function createSession(canvasId?: string, userId?: string) {
  return {
    canvasId,
    views: new CanvasViews(canvasId, userId),
    /** Mounted frames still waiting for their first document, by mount time. */
    startingFrames: new Map<string, number>(),
    /** Frames as the server sent them, to save them without the instances an edit left alone. */
    references: new Map<string, MappedText>(),
    disposed: false,
    history: { undo: [] as HistoryEntry[], redo: [] as HistoryEntry[], busy: false },
    saves: new Set<Promise<unknown>>(),
    htmlDrafts: createStore<Record<string, HtmlDraft>>(() => ({})),
    flags: new Map<string, FlagQueue>(),
    // Presence uses localStorage across tabs. Only this visit can safely
    // ignore the room echo of an instance PATCH when building undo history.
    instanceEditClientId: 'instance-' + nanoid(12),
    sectionEditClientId: 'section-' + nanoid(12),
    sectionEdits: new Set<Command<'sections'>>(),
    sectionPreview: undefined as SectionPreview | undefined,
    propertyRenderer: new FrameRenderer(),
    instanceEdits: new Map<string, Promise<void>>(),
    propertyDrafts: createStore<
      Record<
        string,
        {
          command: Extract<
            PropertyCommand,
            {
              type:
                | 'set-component-property'
                | 'set-component-part-field'
                | 'set-component-slot-text'
                | 'edit-component-overrides'
            }
          >
          priority?: StylePriority
          group?: string[]
          state: 'editing' | 'saving' | 'retry' | 'conflict'
        }
      >
    >(() => ({})),
    theirSaves: new Map<string, number>(),
    flagWatchers: new Map<string, Set<Flags[]>>(),
    dispose() {
      if (this.disposed) return
      this.disposed = true
      this.history.undo.length = this.history.redo.length = 0
      this.saves.clear()
      this.startingFrames.clear()
      this.references.clear()
      this.htmlDrafts.setState({}, true)
      this.flags.clear()
      this.propertyRenderer.stop()
      this.instanceEdits.clear()
      this.propertyDrafts.setState({}, true)
      this.theirSaves.clear()
      for (const observers of this.flagWatchers.values()) {
        for (const saves of observers) saves.length = 0
        observers.clear()
      }
      this.flagWatchers.clear()
      if (current === this) current = undefined
    },
  }
}

export type EditorSession = ReturnType<typeof createSession>
let current: EditorSession | undefined

/** Standalone editors and test fixtures can also use history without CanvasPage. */
export function editorSession(): EditorSession {
  return (current ??= createSession())
}

export function openEditorSession(canvasId: string, userId?: string): EditorSession {
  current?.dispose()
  current = createSession(canvasId, userId)
  return current
}

export function withPendingPosition<F extends WireFrame>(canvas: Pick<WireCanvas, 'id' | 'pages'>, frame: F): F {
  if (!current || current.canvasId !== canvas.id || frame.locked) return frame
  const { sectionEdits, sectionPreview } = current
  if (!sectionEdits.size && !sectionPreview) return frame
  const pageId = framePageId(canvas, frame)
  function apply(edit: Pick<SectionPreview, 'pageId' | 'frames'>) {
    if (edit.pageId !== pageId) return
    const move = edit.frames.find((m) => m.id === frame.id)
    if (move && frame.x === move.before.x && frame.y === move.before.y) frame = { ...frame, ...move.after }
  }
  for (const edit of sectionEdits) apply(edit)
  if (sectionPreview) apply(sectionPreview)
  return frame
}

export function editorViews(canvasId: string) {
  return current?.canvasId === canvasId ? current.views : undefined
}

/** Both the room join and the first paint need to ask for the same page.
 *  An explicit destination always uses the usual link and fallback rules. */
export function editorOpeningSearch(canvasId: string, search: string) {
  const page = editorViews(canvasId)?.lastPageId
  if (!page) return search
  const params = new URLSearchParams(search)
  if (['page', 'frame', 'element', 'comment'].some((key) => params.has(key))) return search
  params.set('page', page)
  return '?' + params.toString()
}
