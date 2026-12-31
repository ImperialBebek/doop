import { nanoid } from 'nanoid'
import type { CommandIds } from '../../../shared/componentCommands.ts'
import { canvasPages, COMPONENTS_PAGE } from '../../../shared/pages.ts'
import type { Canvas } from '../../../shared/types.ts'
import type { DryRunCommand, DryRunSettings } from '../../../actors/actor.ts'
import { openStreams } from '../actions.ts'
import type { Before } from './actorHostCommands.ts'
import type { CanvasWrite, LibraryWrite } from '../canvasWrites.ts'
import { newComponentId } from '../components/components.ts'
import { env } from '../../env.ts'
import { fontsForCanvas } from '../../assets/fonts.ts'
import { libraryDryRunCommand } from '../components/libraryAttachment.ts'
import { detailsCommandOf, documentCommandOf, tokenCommandOf } from '../writeCommands.ts'

/**
 * What a canvas actor runs a write with (`CanvasActor.run` and `dryRun`,
 * .context/reference/actor-writes.md): how this server stores frames, its work budget,
 * the fonts of the library the canvas designs with, the canvas's pages and the streams open
 * into its frames (each without its base), which the actor does not keep. Its tokens and themes the actor keeps itself.
 */
export function dryRunSettingsFor(canvas: Canvas): DryRunSettings {
  return { ...browserEditSettingsFor(canvas), streams: openStreams(canvas.id) }
}

/** What a browser's edit runs with in a canvas actor whose writer is the actor
 *  (`CanvasActor.configure`, server/canvas/actor/actorEditSettings.ts): the same, without the streams, which
 *  in that mode are the actor's own (and are not worked out for it). */
export function browserEditSettingsFor(canvas: Canvas): DryRunSettings {
  return {
    leanFrames: env.DOOP_LEAN_FRAME_STORAGE,
    /* always so; still sent, since an actor on older code refuses settings without it */
    compactFrames: true,
    parseMb: env.DOOP_WORK_BUDGET_PARSE_MB,
    parseMs: env.DOOP_WORK_BUDGET_MS,
    fonts: fontsForCanvas(canvas),
    pages: canvasPages(canvas).map((page) => page.id),
    ...componentsPageOf(canvas),
  }
}

/** The canvas's Components page, where a component's new main goes, when it has one. */
function componentsPageOf(canvas: Canvas): { componentsPage?: string } {
  const page = canvasPages(canvas).find((candidate) => candidate.name === COMPONENTS_PAGE)
  return page ? { componentsPage: page.id } : {}
}

/** the library commands whose writes mint under `ids` (a copy's mains, its Components page) */
const MINTING_LIBRARY_TYPES = new Set<CanvasWrite['type']>(['import-component', 'sync-component'])

const COMPONENT_TYPES = new Set<CanvasWrite['type']>([
  'create-component',
  'create-components',
  'update-component',
  'delete-component',
  'restore-component',
  'restore-component-version',
  'insert-instance',
  'change-instances',
])

/**
 * A library command as the actor takes it, with what it reads of the libraries and other
 * canvases attached (`libraryDryRunCommand`), and the command to run locally with the ids it
 * mints: a copy's components, mains and Components page, as many as it copies, and the seed.
 * Undefined when the server refuses it before writing anything (`ComponentError`).
 */
export function libraryDry(
  canvasId: string,
  command: LibraryWrite,
  seed: string,
): { command: CanvasWrite; dry: DryRunCommand } | undefined {
  let built: ReturnType<typeof libraryDryRunCommand>
  try {
    built = libraryDryRunCommand(canvasId, command)
  } catch (error) {
    if (error instanceof Error && error.name === 'ComponentError') return undefined
    throw error
  }
  /* the rest mint nothing under ids: what they draw comes from the run's seed (its settings) */
  if (!MINTING_LIBRARY_TYPES.has(command.type)) return { command, dry: built as unknown as DryRunCommand }
  const given = (command as { ids?: CommandIds }).ids
  const count = Math.max(1, built.library?.source?.components.length ?? 0)
  const ids = {
    components: given?.components ?? Array.from({ length: count }, newComponentId),
    frames: given?.frames ?? Array.from({ length: count }, () => nanoid(10)),
    page: given?.page ?? `page-${nanoid(10)}`,
    seed: given?.seed ?? seed,
  }
  return { command: { ...command, ids } as CanvasWrite, dry: { ...built, ids } as unknown as DryRunCommand }
}

/** The command with the ids its write mints put in, where it has none: a new frame's id, and a
 *  component command's components, frames, Components page and seed. */
export function withMintedIds(command: CanvasWrite, seed: string): CanvasWrite {
  if (command.type === 'create-frame') {
    if (command.input.id) return command
    return { ...command, input: { ...command.input, id: nanoid(10) } }
  }
  if (!COMPONENT_TYPES.has(command.type)) return command
  const given = (command as { ids?: CommandIds }).ids
  const count = command.type === 'create-components' ? command.entries.length : 1
  const ids = {
    components: given?.components ?? Array.from({ length: count }, newComponentId),
    frames: given?.frames ?? Array.from({ length: count }, () => nanoid(10)),
    page: given?.page ?? `page-${nanoid(10)}`,
    seed: given?.seed ?? seed,
  }
  return { ...command, ids } as CanvasWrite
}

/** The command as the actor's dry run takes it (actors/actor.ts `DryRunCommand`), with what only
 *  the server knows filled in; undefined for one it cannot be given. */
export function dryRunOf(command: CanvasWrite, before: Before): DryRunCommand | undefined {
  const by = 'actor' in command ? command.actor.name : undefined
  switch (command.type) {
    case 'create-frame':
    case 'write-frame':
    case 'edit-frame-html':
    case 'edit-element':
      return documentCommandOf(command)
    case 'move-frames':
    case 'frame-meta':
    case 'restack-frames':
    case 'set-approval':
    case 'agent-approval':
    case 'delete-frame':
    case 'stamp-element-id':
    case 'stamp-element-ids':
      return detailsCommandOf(command, before)
    case 'create-tokens':
    case 'set-tokens':
    case 'set-token-themes':
      return tokenCommandOf(command)
    case 'restore-version': {
      if (!before.version) return undefined
      const { html, width, height } = before.version
      return { type: 'restore-version', frameId: command.frameId, version: { html, width, height }, by: by! }
    }
    case 'append-frame-html':
      return {
        type: 'append-frame-html',
        frameId: command.frameId,
        chunk: command.chunk,
        actor: { name: command.actor.name, kind: command.actor.kind, color: command.actor.color },
        ...(command.start !== undefined ? { start: command.start } : {}),
        ...(command.done !== undefined ? { done: command.done } : {}),
        ...(command.ifUpdatedAt !== undefined ? { ifUpdatedAt: command.ifUpdatedAt } : {}),
        ...(command.inline ? { inline: command.inline } : {}),
      }
    case 'settle-stream':
    case 'close-stream':
      return {
        type: command.type,
        frameId: command.frameId,
        lastActivity: command.lastActivity,
      }
    default: {
      if (!COMPONENT_TYPES.has(command.type)) return undefined
      /* field for field, less what only the server's entry reads (`view`, `frames`), written by name */
      const {
        actor,
        view: _view,
        ...rest
      } = command as CanvasWrite & {
        actor: { name: string; kind?: string }
        view?: boolean
      }
      /* an agent's templates and override markup are refused for a <doop-use> left open */
      return { ...rest, by: actor.name, ...(actor.kind === 'agent' ? { agent: true } : {}) } as DryRunCommand
    }
  }
}
