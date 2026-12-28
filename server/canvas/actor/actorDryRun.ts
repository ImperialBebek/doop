import { isSignOff, type FrameStatus } from '../../../shared/frameStatuses.ts'
import { nanoid } from 'nanoid'
import type { CommandIds } from '../../../shared/componentCommands.ts'
import { canvasPages, COMPONENTS_PAGE } from '../../../shared/pages.ts'
import type { Canvas } from '../../../shared/types.ts'
import type { DryRunCommand, DryRunSettings } from '../../../actors/actor.ts'
import { openStreams } from '../actions.ts'
import type { CanvasWrite, LibraryWrite } from '../canvasWrites.ts'
import { newComponentId } from '../components/components.ts'
import { env } from '../../env.ts'
import { fontsForCanvas } from '../../assets/fonts.ts'
import { libraryDryRunCommand } from '../components/libraryAttachment.ts'

/**
 * What a canvas actor runs a write with (`CanvasActor.run` and `dryRun`,
 * .context/plans/actor-owns-writes.md): how this server stores frames, its work budget,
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

/** What only the server knows, handed to the actor with the command. */
export type Known = {
  statuses?: FrameStatus[]
  target?: FrameStatus
  streaming?: boolean
  version?: { html: string; width: number; height: number } | null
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
export function dryRunOf(command: CanvasWrite, before: Known): DryRunCommand | undefined {
  const by = 'actor' in command ? command.actor.name : undefined
  switch (command.type) {
    case 'create-frame': {
      const { id, ...input } = command.input
      if (!id) return undefined
      return {
        type: 'create-frame',
        frameId: id,
        input,
        by: by!,
        ...(command.inline ? { inline: command.inline } : {}),
        ...(command.browser ? { keepInline: true } : {}),
      }
    }
    case 'write-frame':
      return {
        type: 'write-frame',
        frameId: command.frameId,
        patch: command.patch,
        by: by!,
        ...(command.replace ? { replace: true } : {}),
        ...(command.ifUpdatedAt !== undefined ? { ifUpdatedAt: command.ifUpdatedAt } : {}),
        ...(command.inline ? { inline: command.inline } : {}),
        ...(command.browser ? { keepInline: true } : {}),
      }
    case 'edit-frame-html':
      return { ...pick(command, ['type', 'frameId', 'find', 'replace', 'inline']), by: by! } as DryRunCommand
    case 'edit-element':
      return { ...pick(command, ['type', 'frameId', 'element', 'html', 'was']), by: by! } as DryRunCommand
    case 'frame-meta':
      return { type: 'frame-meta', frameId: command.frameId, patch: command.patch, by: by! }
    case 'restack-frames':
      return { type: 'restack-frames', frames: command.frames, by: by! }
    case 'set-approval':
      return {
        type: 'set-approval',
        frameId: command.frameId,
        ready: before.target ? isSignOff(before.target.category) : 'ready' in command && command.ready,
        ...(before.target ? { targetId: before.target.id, statuses: before.statuses } : {}),
        user: command.user,
        by: command.user.name,
        ...(command.ifUpdatedAt !== undefined ? { ifUpdatedAt: command.ifUpdatedAt } : {}),
      }
    case 'agent-approval':
      return {
        ...pick(command, ['type', 'frameId', 'status', 'user']),
        ...(before.target
          ? {
              targetId: before.target.id,
              statuses: before.statuses,
              status: isSignOff(before.target.category) ? 'ready_for_dev' : 'draft',
            }
          : {}),
        by: by!,
        streaming: !!before.streaming,
      } as DryRunCommand
    case 'delete-frame':
      return {
        type: 'delete-frame',
        frameId: command.frameId,
        by: by!,
        ...(command.ifUpdatedAt !== undefined ? { ifUpdatedAt: command.ifUpdatedAt } : {}),
      }
    case 'restore-version':
      if (!before.version) return undefined
      return { type: 'restore-version', frameId: command.frameId, version: before.version, by: by! }
    case 'stamp-element-id':
      return {
        type: 'stamp-element-id',
        frameId: command.frameId,
        selector: command.selector,
        by: command.by,
        ...(command.like !== undefined ? { like: command.like } : {}),
        streaming: !!before.streaming,
        elementId: command.elementId,
        ...(command.ifUpdatedAt !== undefined ? { ifUpdatedAt: command.ifUpdatedAt } : {}),
      }
    case 'stamp-element-ids':
      return {
        ...pick(command, ['type', 'frameId', 'selectors', 'ids']),
        streaming: !!before.streaming,
      } as DryRunCommand
    case 'create-tokens':
      return { type: 'create-tokens', tokens: command.tokens as unknown[], by: by! }
    case 'set-tokens':
      return {
        type: 'set-tokens',
        edits: command.edits as Extract<DryRunCommand, { type: 'set-tokens' }>['edits'],
        by: by!,
      }
    case 'set-token-themes':
      return {
        type: 'set-token-themes',
        themes: command.themes,
        ...(command.renames ? { renames: command.renames } : {}),
        by: by!,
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

function pick<T extends object, K extends keyof T>(value: T, keys: K[]): Pick<T, K> {
  const out = {} as Pick<T, K>
  for (const key of keys) if (value[key] !== undefined) out[key] = value[key]
  return out
}
