import type { CommandIds } from '../../../shared/componentCommands.ts'
import { isDeleted, type ComponentDef, type LibraryComponent } from '../../../shared/components.ts'
import { tokensUsedBy, type DesignToken } from '../../../shared/designTokens.ts'
import {
  carriedFor,
  reachableFrom,
  snapshotKey,
  type LibraryAttachment,
  type LibraryCommand,
  type SnapshotKey,
} from '../../../shared/libraryCommands.ts'
import type { LibraryWrite } from '../canvasWrites.ts'
import {
  ComponentError,
  findComponent,
  importedCss,
  librarySnapshotFor,
  waitingLibraryUpdates,
} from './componentActions.ts'
import { libraryOrigin, librariesForCanvas, originOf, snapshotClosure } from './componentLibrary.ts'
import { contextFor, resolveInLibraries } from './components.ts'
import { store } from '../store.ts'

/**
 * What a canvas actor cannot know about the workspace libraries, resolved by the server and
 * attached to a command (.context/plans/actor-owns-writes.md, section 4: "server resolves,
 * actor applies"). The actor, meeting a name its canvas lacks, answers `needs` and commits
 * nothing; the server resolves those names here as its own writes do (the canvas's libraries,
 * which go by its workspace and plan, `libraryBlock`; a name more than one publishes is an
 * issue) and sends the command again with the publications attached. The library commands
 * (`LibraryWrite`) are built here with what they read of other canvases attached.
 *
 * Everything is read from the server's memory as its own write would read it at that moment:
 * published snapshots never change, so what is attached is what the canvas takes whenever the
 * command lands. The rules that apply them are shared/libraryCommands.ts, which the server's own
 * writes run too.
 */

/** Gathers the snapshots, deletions and tokens an attachment carries, each once. */
class Gathered {
  private readonly snapshots = new Map<string, LibraryComponent>()
  private readonly deleted: NonNullable<LibraryAttachment['deleted']> = []
  /* token names per library canvas: the library's own list is filtered by them, in its order */
  private readonly tokenNames = new Map<string, Set<string>>()

  /** A closure (the component itself last) as keys, its snapshots, deletions and tokens kept. */
  closure(closure: readonly LibraryComponent[]): SnapshotKey[] {
    return closure.map((snapshot) => {
      const key = snapshotKey(snapshot)
      if (!this.snapshots.has(key)) {
        this.snapshots.set(key, snapshot)
        const origin = libraryOrigin(snapshot)
        if (isDeleted(origin))
          this.deleted.push({
            canvasId: snapshot.canvasId,
            id: snapshot.id,
            ...(origin?.deletedAt === undefined ? {} : { deletedAt: origin.deletedAt }),
            ...(origin?.deletedBy === undefined ? {} : { deletedBy: origin.deletedBy }),
          })
        this.tokensOf(snapshot.canvasId, `${snapshot.template}\n${snapshot.css}`)
      }
      return { canvasId: snapshot.canvasId, id: snapshot.id }
    })
  }

  /** The tokens of `canvasId` this text names (aliases followed), to be attached. */
  tokensOf(canvasId: string, text: string) {
    const used = tokensUsedBy(text, store.tokensIfLoaded(canvasId) ?? [])
    if (!used.length) return
    const names = this.tokenNames.get(canvasId) ?? new Set<string>()
    for (const token of used) names.add(token.name)
    this.tokenNames.set(canvasId, names)
  }

  attachment(rest: LibraryAttachment): LibraryAttachment {
    const tokens = [...this.tokenNames].map(([canvasId, names]) => ({
      canvasId,
      tokens: (store.tokensIfLoaded(canvasId) ?? []).filter((token: DesignToken) => names.has(token.name)),
    }))
    return {
      ...(this.snapshots.size ? { snapshots: [...this.snapshots.values()] } : {}),
      ...rest,
      ...(this.deleted.length ? { deleted: this.deleted } : {}),
      ...(tokens.length ? { tokens } : {}),
    }
  }
}

/**
 * What the canvas's workspace libraries publish under these names (a dry run's `needs`), by the
 * resolver the server's own writes use (`resolveInLibraries`): the publication each resolves to
 * with its closure and the tokens it names, the issue a name more than one library publishes
 * is, or, for a name no library the canvas may use publishes (none, a canvas outside a
 * workspace or on a lapsed plan), the name alone, which the actor then takes as unknown.
 */
export function libraryAttachmentFor(canvasId: string, names: readonly string[]): LibraryAttachment {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return {}
  const gathered = new Gathered()
  const resolved = [...new Set(names)].map((ref) => {
    const resolution = resolveInLibraries(canvas, ref)
    if (!resolution) return { ref }
    if ('issue' in resolution) return { ref, issue: resolution.issue }
    return { ref, closure: gathered.closure(resolution.closure) }
  })
  return gathered.attachment(resolved.length ? { names: resolved } : {})
}

/** A command an actor answered `needs` for, sent again with what those names resolve to, and
 *  what the names it was sent with before resolve to (an adopted template can name one more). */
export function withLibraryAttached<Command extends object>(
  canvasId: string,
  command: Command & { library?: LibraryAttachment },
  needs: readonly string[],
): Command & { library: LibraryAttachment } {
  const asked = (command.library?.names ?? []).map((entry) => entry.ref)
  return { ...command, library: libraryAttachmentFor(canvasId, [...asked, ...needs]) }
}

/** How many times a command is sent again for names it needs before its last answer stands:
 *  each round resolves the names an adopted template named, and a closure seldom nests deeper. */
const MAX_LIBRARY_ROUNDS = 4

/** A dry run's answer, as far as `needs` goes. */
type MaybeNeeds = { ok: boolean; refusal?: { kind: string; names?: string[] } }

/**
 * Run a command through a canvas actor (`run`, or `dryRun` in tests), resolving what it needs: while it answers `needs`, the names are resolved here and the
 * command sent again with them attached, at most `MAX_LIBRARY_ROUNDS` times; its last answer is
 * answered.
 */
export async function runResolvingLibraries<Command extends object, Answer extends MaybeNeeds>(
  canvasId: string,
  command: Command & { library?: LibraryAttachment },
  run: (command: Command & { library?: LibraryAttachment }) => Promise<Answer>,
  rounds = MAX_LIBRARY_ROUNDS,
): Promise<Answer> {
  let current = command
  let answer = await run(current)
  for (let round = 0; round < rounds; round++) {
    const names = !answer.ok && answer.refusal?.kind === 'needs' ? answer.refusal.names : undefined
    if (!names?.length) return answer
    current = withLibraryAttached(canvasId, current, names)
    answer = await run(current)
  }
  return answer
}

/**
 * A library command of the canvas write entry as a canvas actor takes it
 * (shared/libraryCommands.ts `LibraryCommand`), with what it reads beyond the canvas attached:
 * the publication a library import takes up, each linked definition's latest publication for a
 * pull, the definitions of a canvas a copy comes from (read only where the caller may read it,
 * as `readable` says), and the library tokens they name. Throws the server's own refusal
 * (`ComponentError`) where the server refuses before anything is written: no such canvas, no
 * plan for libraries, a library that does not publish the name, a component the source canvas
 * does not have.
 */
export function libraryDryRunCommand(canvasId: string, command: LibraryWrite, ids?: CommandIds): LibraryCommand {
  const by = command.actor.name
  const canvas = store.getCanvas(canvasId)
  /* as the local host: a pull into a canvas that is gone is nothing to pull */
  if (!canvas && command.type === 'pull-library')
    return { type: command.type, from: command.library, fromName: '', by, ...(ids ? { ids } : {}), library: {} }
  if (!canvas) throw new ComponentError('canvas not found')
  const gathered = new Gathered()
  const idsOf = ids ? { ids } : {}
  switch (command.type) {
    case 'import-component': {
      if (librariesForCanvas(canvas).some((library) => library.canvasId === command.from)) {
        const snapshot = librarySnapshotFor(canvas, command.from, command.component)
        const closure = gathered.closure(snapshotClosure(snapshot))
        const library = gathered.attachment({ names: [{ ref: command.component, closure }] })
        return { type: command.type, from: command.from, component: command.component, by, ...idsOf, library }
      }
      const origin = findComponent(command.from, command.component)
      if (!origin) throw new ComponentError(`no component “${command.component}” on canvas ${command.from}`)
      const library = { source: copySourceOf(canvasId, command.from, origin) }
      return { type: command.type, from: command.from, component: command.component, by, ...idsOf, library }
    }
    case 'sync-component': {
      const def = contextFor(canvasId).find(command.component)
      const rest: LibraryAttachment = {}
      if (def?.source?.library) {
        const origin = originOf(canvas, def)
        rest.origins = [{ component: def.id, closure: origin ? gathered.closure(snapshotClosure(origin)) : null }]
      } else if (def?.source && command.readable.includes(def.source.canvasId)) {
        const origin = findComponent(def.source.canvasId, def.source.componentId)
        rest.source = origin
          ? copySourceOf(canvasId, def.source.canvasId, origin)
          : { canvasId: def.source.canvasId, components: [] }
      }
      return { type: command.type, component: command.component, by, ...idsOf, library: gathered.attachment(rest) }
    }
    case 'sync-library-updates': {
      const origins = originsOf(canvas.id, waitingLibraryUpdates(canvas), gathered)
      return { type: command.type, by, ...idsOf, library: gathered.attachment({ origins }) }
    }
    case 'pull-library': {
      const library = store.getCanvas(command.library)
      /* as the local host: a library gone is nothing to pull */
      if (!library) return { type: command.type, from: command.library, fromName: '', by, ...idsOf, library: {} }
      const waiting = waitingLibraryUpdates(canvas).filter((def) => def.source?.canvasId === library.id)
      const origins = originsOf(canvas.id, waiting, gathered)
      return {
        type: command.type,
        from: library.id,
        fromName: library.name,
        by,
        ...idsOf,
        library: gathered.attachment({ origins }),
      }
    }
    case 'carry-library-tokens': {
      for (const def of carriedFor(store.getComponents(canvasId), command.components))
        if (def.source) gathered.tokensOf(def.source.canvasId, `${def.template}\n${def.css}`)
      return { type: command.type, components: [...command.components], by, library: gathered.attachment({}) }
    }
  }
}

/** Each linked definition's latest publication, as its library serves the canvas now. */
function originsOf(canvasId: string, defs: readonly ComponentDef[], gathered: Gathered) {
  const canvas = store.getCanvas(canvasId)!
  return defs.map((def) => {
    const origin = originOf(canvas, def)
    return { component: def.id, closure: origin ? gathered.closure(snapshotClosure(origin)) : null }
  })
}

/** The definitions of `sourceId` a copy of `origin` reads (it and everything it is built from,
 *  deleted ones too), in the source canvas's order, each stylesheet as `targetId` takes it. */
function copySourceOf(targetId: string, sourceId: string, origin: ComponentDef) {
  const source = contextFor(sourceId)
  const reached = new Set(reachableFrom(origin, (ref) => source.find(ref)).map((def) => def.id))
  const components = store
    .getComponents(sourceId)
    .filter((def) => reached.has(def.id))
    .map((def) => ({ ...def, rawCss: importedCss(targetId, sourceId, def), history: [] }))
  return { canvasId: sourceId, components }
}
