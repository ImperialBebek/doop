import type { ExpandedHtml } from './frameHtml.ts'
import { indexOfAscii } from './asciiSearch.ts'
import { HostFault, USE_TAG, isDeleted, isHollow, renderRevOf, type ComponentDef } from './components.ts'
import {
  contextOfDefs,
  expandUses,
  lostUsePlaceholder,
  placeholdUses,
  prepareInstances,
  type EngineContext,
} from './componentEngine.ts'
import { idsMadeUp, withoutIdStream } from './elementId.ts'
import type { ReferenceSpan } from './frameMap.ts'
import { ParseBudgetError, type ParseBudget, type ParseLimits } from './parseBudget.ts'
import { DOOP_ATTR } from './doopAttrs.ts'

/**
 * A frame read from storage: at rest → rendered (server/canvas/frames/frameRest.ts has the whole
 * account of the two forms, and makes the references). Kept apart from the storing side
 * because it needs nothing of the server: the definitions it is handed and the engine. A
 * canvas actor can run it on the frames it holds.
 */

/** The most HTML one answer of a canvas actor's `renderedFrames` carries (actors/actor.ts), in
 *  characters: under the 4M characters a read of a canvas actor is kept to
 *  (server/canvas/actor/actorFrames.ts), with room for the frames' other fields. One frame larger than
 *  this is still answered, alone. */
export const RENDERED_ANSWER_CHARS = 3_500_000

/* the two attributes as `markRoot` writes them, side by side */
export const INSTANCE_MARK = new RegExp(`\\s${DOOP_ATTR.instance}="([^"]+)" ${DOOP_ATTR.rev}="(\\d+)"`, 'g')

/** Does this document hold a written-out instance marked older than its component's markup? */
function holdsInstancesBehind(html: string, defs: readonly ComponentDef[], lookup?: ReadOptions['lookup']): boolean {
  if ((!defs.length && !lookup) || !html.includes(DOOP_ATTR.instance)) return false
  for (const match of html.matchAll(INSTANCE_MARK)) {
    lookup?.(match[1]!)
    const def = defs.find((candidate) => candidate.id === match[1])
    if (def && !isDeleted(def) && !isHollow(def) && Number(match[2]) < renderRevOf(def)) return true
  }
  return false
}

/** A hollow definition as its newest kept revision that still has markup: what its
 *  references render from until its main is written again. */
function fromKeptRevision(def: ComponentDef): ComponentDef | undefined {
  const kept = [...def.history].reverse().find((entry) => entry.template.trim())
  if (!kept) return undefined
  const { renderRev: _renderRev, ...rest } = def
  return {
    ...rest,
    template: kept.template,
    props: kept.props,
    rev: kept.rev,
    ...(kept.renderRev !== undefined ? { renderRev: kept.renderRev } : {}),
  }
}

export interface WakeReport {
  /** references kept as placeholders: nothing to render them from */
  lost: number
  /** hollow definitions rendered from a kept revision */
  revived: string[]
  /** instances stored written out on an older revision were brought up to date: what the
   *  row holds is behind what was read from it */
  upgraded?: boolean
  /** why instances stored written out on an older revision were left on it: bringing them
   *  up to date threw, and the frame was read with them as they were stored */
  leftBehind?: string
}

/** Something a read of stored HTML has to say about the frame it read. */
export type WakeNotice =
  /** a hollow definition was rendered from a kept revision */
  | { kind: 'revived'; id: string; name: string; rev: number }
  /** a reference could not be rendered and stays in the frame as a placeholder */
  | { kind: 'lost'; id: string; name: string; why: string }
  /** instances stored on an older revision could not be brought up to date */
  | { kind: 'left-behind'; error: unknown }
  /** rendering the frame threw */
  | { kind: 'failed'; error: unknown }
  /** the frame is read with every reference as a placeholder */
  | { kind: 'placeheld' }
  /** placeholders threw too: the frame is read as stored */
  | { kind: 'unreadable'; error: unknown }

/** Where a read's notices go. The server logs each one (`logWake`, the default); a canvas
 *  actor, which reads the same stored frame again and again and writes nothing back, says
 *  each thing once while it is awake. `where` names the frame. */
export type WakeNotify = (where: string, notice: WakeNotice) => void

export const logWake: WakeNotify = (where, notice) => {
  switch (notice.kind) {
    case 'revived':
      return console.error(
        `[frames] ${where}: component “${notice.name}” (${notice.id}) has lost its markup; its stored references are rendered from kept revision ${notice.rev}`,
      )
    case 'lost':
      return console.error(
        `[frames] ${where}: a stored reference to component “${notice.name}” (${notice.id}) could not be rendered (${notice.why}). It is kept in the frame as a placeholder and stored again as it was; repairing the definition restores it.`,
      )
    case 'left-behind':
      return console.error(`[frames] ${where}: instances stored on an older revision were left there`, notice.error)
    case 'failed':
      return console.error(`[frames] ${where}: reading it failed`, notice.error)
    case 'placeheld':
      return console.error(
        `[frames] ${where}: could not be rendered; its component references are shown as placeholders`,
      )
    case 'unreadable':
      return console.error(`[frames] ${where}: placeholders failed too; read as stored`, notice.error)
  }
}

/** The context stored HTML is read back with: nothing is dropped (`EngineContext.lost`). */
function wakingContext(
  defs: readonly ComponentDef[],
  where: string,
  report: WakeReport,
  notify: WakeNotify,
  lookup?: ReadOptions['lookup'],
): EngineContext {
  const base = contextOfDefs(() => defs)
  const revived = new Map<string, ComponentDef | undefined>()
  return {
    issues: base.issues,
    atRev(id, rev) {
      lookup?.(id)
      return base.atRev(id, rev)
    },
    find(ref) {
      lookup?.(ref)
      const def = base.find(ref)
      if (!def || !isHollow(def)) return def
      if (!revived.has(def.id)) {
        const kept = fromKeptRevision(def)
        revived.set(def.id, kept)
        if (kept) {
          report.revived.push(def.id)
          notify(where, { kind: 'revived', id: def.id, name: def.name, rev: kept.rev })
        }
      }
      return revived.get(def.id) ?? def
    },
    lost(use, ref, why) {
      lookup?.(ref)
      report.lost++
      const def = base.find(ref)
      notify(where, { kind: 'lost', id: ref, name: def?.name ?? ref, why })
      return lostUsePlaceholder(use, def?.name ?? ref)
    },
  }
}

/** The same context, noting the definitions it finds. */
function tracing(ctx: EngineContext, { used }: WakeTrace): EngineContext {
  return {
    ...ctx,
    find(ref) {
      const def = ctx.find(ref)
      if (def) used.add(def)
      return def
    },
  }
}

/** How a read takes its ids. `ownIds`: whatever the read mints is drawn from the id stream of
 *  the command it runs in (shared/elementId.ts `withIdStream`), as the command's own. Only a
 *  restore's read of its version is that, on both hosts. Every other read (a page taken into
 *  memory, a frame a canvas actor looks at while a command runs) draws nothing from it: the
 *  server reads its frames before any command, so a host drawing there would mint every id
 *  after it apart from the other. */
export type ReadIds = { ownIds?: boolean }

/** What a rendering was made of, noted while it is made, for a map of it (shared/frameLift.ts
 *  `tracedMap`): where each reference stands in the stored text and what it rendered in the
 *  result, and every definition looked up on the way. */
export interface WakeTrace {
  spans: ReferenceSpan[]
  used: Set<ComponentDef>
  /** an id was made up for an instance stored without one: rendered again, it gets another */
  madeUp?: boolean
}

/** `work`, drawing from the open id stream only when asked to (`ReadIds`). */
function readingIds<T>({ ownIds }: ReadIds, work: () => T): T {
  return ownIds ? work() : withoutIdStream(work)
}

/**
 * The rendered HTML for a frame read from storage, on a canvas with these components:
 * references written out at their components' current markup, and instances that were
 * stored written out brought up to it. `where` names the frame in what is reported. HTML
 * that holds neither comes back as it is, unparsed. It draws nothing from an open id stream
 * unless `ids.ownIds` says to (`ReadIds`).
 */
export function wakingHtml(
  stored: string,
  defs: readonly ComponentDef[],
  where: string,
  report: WakeReport = { lost: 0, revived: [] },
  notify: WakeNotify = logWake,
  options: ReadIds & WakeOptions = {},
): ExpandedHtml {
  return readingIds(options, () => wake(stored, defs, where, report, notify, options)) as ExpandedHtml
}

interface WakeOptions extends Pick<ReadOptions, 'trace' | 'lookup'> {
  maxExpansionChars?: number
}

function wake(
  stored: string,
  defs: readonly ComponentDef[],
  where: string,
  report: WakeReport,
  notify: WakeNotify,
  { maxExpansionChars: maxChars, trace, lookup }: WakeOptions = {},
) {
  const references = holdsReferences(stored)
  if (!references && !holdsInstancesBehind(stored, defs, lookup)) return stored
  const waking = wakingContext(defs, where, report, notify, lookup)
  const ctx = trace ? tracing(waking, trace) : waking
  const onUse: Parameters<typeof expandUses>[4] = trace && {
    onUse: ({ start, end }, view) => trace.spans.push({ start, end, viewStart: view.start, viewEnd: view.end }),
  }
  const before = idsMadeUp()
  /* not `final`: a reference a stream left half written stays as text, as it was in memory */
  const expanded = references ? expandUses(stored, ctx, [], 0, { maxChars, ...onUse }) : stored
  if (trace) trace.madeUp = idsMadeUp() !== before
  if (!holdsInstancesBehind(expanded, defs, lookup)) return expanded
  try {
    const current = prepareInstances(expanded, ctx, { keepUnknown: true })
    report.upgraded = current !== expanded
    return current
  } catch (error) {
    if (error instanceof HostFault) throw error
    /* over its budget, or markup the engine cannot walk: the instances stay on the revision
       they were stored at, as a frame the propagation queue skipped did, until its next write */
    report.leftBehind = error instanceof Error ? error.message : String(error)
    notify(where, { kind: 'left-behind', error })
    return expanded
  }
}

/** Stored HTML with every reference kept as a placeholder, nothing rendered: what a frame
 *  is read as when rendering it failed, so its page still opens and nothing is lost (the
 *  next save stores the references again). */
export function placeheldHtml(stored: string, where: string, notify: WakeNotify = logWake): string {
  notify(where, { kind: 'placeheld' })
  return placeholdUses(stored)
}

function holdsReferences(stored: string): boolean {
  return indexOfAscii(stored, `<${USE_TAG}`) !== -1 || stored.includes(DOOP_ATTR.lostUse)
}

/** Does reading this stored HTML look at its components' earlier revisions? An instance
 *  stored written out behind its component is read against the revision it is marked with,
 *  and a reference to a definition that lost its markup renders from its newest kept one. */
export function readsKeptRevisions(stored: string, defs: readonly ComponentDef[]): boolean {
  return holdsInstancesBehind(stored, defs) || (holdsReferences(stored) && defs.some(isHollow))
}

/** Is there anything for `wakingHtml` to do? A string scan: most frames need nothing. */
export function needsWaking(stored: string, defs: readonly ComponentDef[]): boolean {
  return holdsReferences(stored) || holdsInstancesBehind(stored, defs)
}

/** One stored frame read where there is no store around it. */
export interface StoredRead {
  html: string
  /** A local page read must persist written-out instances brought up to date. */
  upgraded?: true
  /** why the frame could not be rendered in full: `html` is then the frame with its
   *  references as placeholders (as stored, should that fail too), or, when only bringing
   *  written-out instances up to date failed, the frame with those left as they were stored */
  failure?: string
  /** the failure was the parse budget stopping the read: one with more room would not fail.
   *  Any other failure is the frame's and the definitions', and is the same every time */
  overBudget?: true
  /** how many references it kept as placeholders, when any: nothing here renders them */
  lost?: number
}

export interface ReadOptions {
  /** run the read as one piece of work on this budget (within `limits`, or the budget's
   *  own); without one it is part of whatever work its caller is doing, on that work's budget */
  budget?: ParseBudget
  limits?: ParseLimits
  /** where what the read has to say goes; logged, without one */
  notify?: WakeNotify
  /**
   * For a write. Two things a reader is answered that a strict read throws instead: the
   * parse budget stopping the read (`ParseBudgetError`), where a reader gets placeholders
   * or instances left as they were stored; and a frame that cannot even be read as
   * placeholders (`UnreadableFrameError`), where a reader gets the stored text as it is,
   * its references unrendered. `true` for the frame a write is compared with or derives
   * from, which nothing may stand in for; `'budget'` throws for the budget alone, for a
   * frame a write only looks into, read otherwise as anyone is shown it.
   */
  strict?: boolean | 'budget'
  /** a restore's read of its version: what it mints is the command's own (`ReadIds`) */
  ownIds?: boolean
  /** noted as the frame renders; without meaning when the read says it `failed` or lost any */
  trace?: WakeTrace
  /** Every component reference consulted during expansion or revision checks,
   * including unresolved references. A worker uses these to validate its result. */
  lookup?: (ref: string) => void
}

/** Rendering a stored frame threw, and reading it with its references as placeholders threw
 *  too: there is nothing to show for it but the stored text. */
export class UnreadableFrameError extends Error {
  constructor(where: string, cause: unknown) {
    super(`${where} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    this.name = 'UnreadableFrameError'
  }
}

/**
 * A stored frame's HTML rendered, by the steps the server's `store.wakeHtml` takes, for a
 * reader with no store and no operations around it: a canvas actor, showing a frame to
 * someone or preparing a write to it. When rendering throws, or goes over the parse budget,
 * the frame is read with its references as placeholders, and as stored when that throws
 * too. What it does not answer for: a `HostFault` (the storage behind the definitions
 * failed), which is no failure of the frame's and is always thrown, and, for a `strict`
 * read, the budget and a frame left with nothing but its stored text. The engine must be
 * parsing through the budget's parsers (`setEngineParsers`) for a budget to count anything.
 */
export function readStored(
  stored: string,
  defs: readonly ComponentDef[],
  where: string,
  { budget, limits, notify = logWake, strict = false, ownIds, trace, lookup }: ReadOptions = {},
): StoredRead {
  // When tracking lookups, let wake check instance markers so it sees even
  // the ones that are already current.
  if (!lookup && !needsWaking(stored, defs)) return { html: stored }
  const run = <T>(work: () => T): T => readingIds({ ownIds }, () => (budget ? budget.run(work, limits) : work()))
  const refuses = (error: unknown) => error instanceof HostFault || (!!strict && error instanceof ParseBudgetError)
  /* the engine leaves instances it could not bring up to date as they were, and says why:
     when that was the budget, a strict read is stopped by it all the same */
  let overBudget: unknown
  const noting: WakeNotify = (place, notice) => {
    if (notice.kind === 'left-behind' && notice.error instanceof ParseBudgetError) overBudget = notice.error
    notify(place, notice)
  }
  const report: WakeReport = { lost: 0, revived: [] }
  try {
    const html = run(() => wake(stored, defs, where, report, noting, { trace, lookup }))
    if (strict && overBudget) throw overBudget
    return {
      html,
      ...(report.upgraded ? { upgraded: true } : {}),
      ...(report.leftBehind === undefined ? {} : { failure: report.leftBehind }),
      ...(overBudget ? { overBudget: true } : {}),
      ...(report.lost ? { lost: report.lost } : {}),
    }
  } catch (error) {
    if (refuses(error)) throw error
    notify(where, { kind: 'failed', error })
    const failure = error instanceof Error ? error.message : String(error)
    const stopped = error instanceof ParseBudgetError ? ({ overBudget: true } as const) : {}
    try {
      return { html: run(() => placeheldHtml(stored, where, notify)), failure, ...stopped }
    } catch (again) {
      if (refuses(again)) throw again
      notify(where, { kind: 'unreadable', error: again })
      if (strict === true) throw new UnreadableFrameError(where, again)
      return { html: stored, failure, ...stopped }
    }
  }
}
