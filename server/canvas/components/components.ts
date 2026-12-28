import { customAlphabet } from 'nanoid'
import { type ComponentDef, type ComponentIssue, type LibraryComponent } from '../../../shared/components.ts'
import * as pipeline from '../../../shared/framePipeline.ts'
import type { FrameWriteStore, LibraryAdoption, PreparedHtml } from '../../../shared/framePipeline.ts'
import type { Canvas } from '../../../shared/types.ts'
/* the engine through the server's entry: the work budget in front of its parses */
import './componentEngine.ts'
import type { EngineContext } from './componentEngine.ts'
import { findInLibraries, libraryOrigin, snapshotClosure } from './componentLibrary.ts'
import { takeUpNamed, type NameResolution } from '../../../shared/libraryCommands.ts'
import { env } from '../../env.ts'
import { store } from '../store.ts'
import { holdsMain } from '../frames/storedText.ts'
import { noteCanvas } from '../workBudget.ts'

/**
 * Where components meet the server's frame store. The pass every frame write is prepared
 * by is shared/framePipeline.ts, which reads and writes a canvas through a
 * `FrameWriteStore`; this is the server's: the in-memory store (whose writes the journal
 * records and undoes, server/db/writes/journal.ts), the storage switches from the environment, the
 * canvas noted on the operation in progress, and a component the canvas does not have
 * taken up from its workspace library. See .context/reference/component-model.md.
 */

const componentSuffix = customAlphabet('abcdefghijklmnopqrstuvwxyz0123456789', 9)

export function newComponentId(): string {
  return `c${componentSuffix()}`
}

/** The server's store, as the write pipeline reads and writes one canvas. */
export function writeStoreFor(canvasId: string): FrameWriteStore {
  return {
    canvasId,
    components: () => store.getComponents(canvasId),
    frameHtml: (frameId) => store.getFrame(frameId)?.html,
    frameHoldsMain(frameId, componentId) {
      const frame = store.getFrame(frameId)
      return !!frame && holdsMain(frame, componentId)
    },
    saveComponent: (def) => store.saveComponent(canvasId, def),
    iconOrigin: env.BETTER_AUTH_URL,
    get leanFrames() {
      return env.DOOP_LEAN_FRAME_STORAGE
    },
    compactFrames: true,
    missingComponent: (ref, adoption, issues) => fromLibrary(canvasId, ref, adoption, issues),
    noteWork: () => noteCanvas(canvasId),
  }
}

/** Nothing on the canvas has this name: its workspace library may. A local
 *  component always wins the name, so this is reached only for a new one. */
function fromLibrary(
  canvasId: string,
  ref: string,
  adoption: LibraryAdoption,
  issues: ComponentIssue[],
): ComponentDef | undefined {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return undefined
  return takeUpNamed(
    writeStoreFor(canvasId),
    resolveInLibraries(canvas, ref),
    adoption,
    issues,
    libraryOrigin,
    Date.now(),
  )
}

/** What a name resolves to across the canvas's workspace libraries (shared/libraryCommands.ts
 *  `NameResolution`): the one publication and its closure, the issue when more than one
 *  publishes it, or nothing. The resolver a canvas actor is sent the answer of
 *  (server/canvas/components/libraryAttachment.ts). */
export function resolveInLibraries(canvas: Pick<Canvas, 'id' | 'workspaceId'>, ref: string): NameResolution {
  const candidates = findInLibraries(canvas, ref)
  const [snapshot] = candidates
  if (!snapshot) return undefined
  if (candidates.length > 1) return { issue: ambiguousInLibraries(ref, candidates) }
  return { closure: snapshotClosure(snapshot) }
}

/** A name more than one of the canvas's libraries publishes: which to use is the writer's call. */
function ambiguousInLibraries(ref: string, candidates: readonly LibraryComponent[]): ComponentIssue {
  const where = candidates.map(
    (entry) => `${store.getCanvas(entry.canvasId)?.name ?? entry.canvasId} (${entry.canvasId})`,
  )
  return {
    code: 'library_ambiguous',
    message: `“${ref}” is published by more than one library: ${where.join(', ')}. Call import_component with the source_canvas_id you mean, then use it.`,
  }
}

export function contextFor(canvasId: string, adoption?: LibraryAdoption): EngineContext {
  return pipeline.contextFor(writeStoreFor(canvasId), adoption)
}

export function prepareFrameHtml(
  canvas: Canvas,
  frameId: string,
  incoming: string,
  by: string,
  priorHtml = '',
  options: pipeline.PrepareOptions = {},
): PreparedHtml {
  return pipeline.prepareFrameHtml(writeStoreFor(canvas.id), frameId, incoming, by, priorHtml, options)
}

/** A frame write prepared and finished as memory holds it (shared/framePipeline.ts
 *  `prepareFrameDocument`): `finish` adds what the canvas supplies (server/canvas/frames/canvasFaces.ts). */
export function prepareFrameDocument(
  canvas: Canvas,
  frameId: string,
  incoming: string,
  by: string,
  priorHtml: string,
  finish: (html: string) => string,
  options: pipeline.PrepareOptions = {},
): PreparedHtml {
  return pipeline.prepareFrameDocument(writeStoreFor(canvas.id), frameId, incoming, by, priorHtml, finish, options)
}

/** One chunk of a live stream: components render as they arrive (shared/framePipeline.ts). */
export function prepareChunk(
  canvas: Canvas,
  chunk: string,
  soFar: string,
  by: string,
): { html: string; issues: ComponentIssue[]; adopted: ComponentDef[] } {
  return pipeline.prepareChunk(writeStoreFor(canvas.id), chunk, soFar, by)
}

/** A blank component, before its main has been written: the first prepare fills it in. */
export function blankComponent(input: Parameters<typeof pipeline.blankComponent>[1]): ComponentDef {
  return pipeline.blankComponent(newComponentId, input)
}

export { bumpRevision, dedupeIssues, referencesComponent } from '../../../shared/framePipeline.ts'
export type { LibraryAdoption, PreparedHtml } from '../../../shared/framePipeline.ts'
