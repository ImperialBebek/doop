import { actors } from './actorClient.ts'
import type {
  ActorComponent,
  ActorRevision,
  ActorSeed,
  ActorToken,
  CanvasContent,
  RevisionEntry,
} from '../../../actors/actor.ts'
import { MAX_COMPONENT_HISTORY, type ComponentDef, type ComponentSnapshot } from '../../../shared/components.ts'
import type { DesignToken } from '../../../shared/designTokens.ts'
import type { Canvas } from '../../../shared/types.ts'
import type { LoadedContent } from '../canvasContent.ts'
import { chunksBySize } from '../../lib/chunks.ts'

/**
 * What the frames of a canvas on an actor are rendered from, kept in that actor alone: the
 * canvas's components, their earlier revisions, its design tokens and its token themes
 * (actors/actor.ts `content`). Postgres holds a row per component without its content, for the lists that
 * ask about many canvases (server/canvas/actor/actorComponentRows.ts); the rest is read from the actor the
 * first time something needs the canvas (`loadActorContent`, through `store.loadContent`).
 */

/** A canvas's components, tokens and themes, read whole from its actor for the store to take
 *  into memory: the index first, then the components and their revisions a bounded few at a
 *  time, sized by the lengths the index gives. Rejects when the actor does not answer or does
 *  not hold something its own index lists: a canvas is never taken for one with fewer
 *  components than it has. */
export async function loadActorContent(canvasId: string): Promise<LoadedContent> {
  const actor = actors.CanvasActor.get(canvasId)
  const index = (await actor.content()) as CanvasContent
  const kept = await readComponents(canvasId, index)
  const revisions: ActorRevision[] = []
  for (const batch of readBatches(index.revisions)) {
    const keys = batch.map(({ componentId, rev }: RevisionEntry) => ({ componentId, rev }))
    revisions.push(...((await actor.revisionsOf(keys)) as ActorRevision[]))
  }
  if (revisions.length !== index.revisions.length)
    throw new Error(`canvas ${canvasId}'s actor answered ${revisions.length} of ${index.revisions.length} revisions`)
  const histories = new Map<string, ComponentSnapshot[]>()
  for (const revision of revisions) {
    const snapshot = revision.snapshot as unknown as ComponentSnapshot
    const history = histories.get(revision.componentId)
    if (history) history.push(snapshot)
    else histories.set(revision.componentId, [snapshot])
  }
  const components = kept.map((def): ComponentDef => {
    /* oldest first, the newest few, as memory keeps them */
    const history = (histories.get(def.id) ?? []).sort((a, b) => a.rev - b.rev).slice(-MAX_COMPONENT_HISTORY)
    return { ...def, history }
  })
  /* by name, as a canvas read from the database lists them */
  components.sort(byName)
  const themes = index.settings[THEMES_KEY]
  return {
    components,
    /* the index lists them in order already */
    tokens: index.tokens.map((row) => row.token as unknown as DesignToken),
    themes: Array.isArray(themes) ? themes.filter((theme): theme is string => typeof theme === 'string') : undefined,
  }
}

/** The components the actor's index lists, without their earlier revisions. */
async function readComponents(canvasId: string, index: CanvasContent): Promise<ComponentDef[]> {
  const actor = actors.CanvasActor.get(canvasId)
  const kept: ActorComponent[] = []
  for (const batch of readBatches(index.components)) {
    kept.push(...((await actor.componentsOf(batch.map((entry) => entry.id))) as ActorComponent[]))
  }
  if (kept.length !== index.components.length)
    throw new Error(`canvas ${canvasId}'s actor answered ${kept.length} of ${index.components.length} components`)
  return kept.map((row) => ({ ...(row.def as unknown as Omit<ComponentDef, 'history'>), history: [] }))
}

/** A canvas's components alone, for what is listed of them (server/canvas/actor/actorComponentRows.ts). */
export async function readActorComponents(canvasId: string): Promise<ComponentDef[]> {
  return readComponents(canvasId, (await actors.CanvasActor.get(canvasId).content()) as CanvasContent)
}

const THEMES_KEY = 'tokenThemes'
/** JSON in one read, by the sizes the index gives (bytes, never below the characters) */
const BATCH_LENGTH = 4_000_000

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

/** A definition as the actor keeps it, beside its revisions (`actorRevisions`). */
function actorComponent(def: ComponentDef): ActorComponent {
  return { id: def.id, rev: def.rev, updatedAt: def.updatedAt, def: definitionOf(def) }
}

function actorRevisions(componentId: string, history: readonly ComponentSnapshot[]): ActorRevision[] {
  return history.map((entry) => ({ componentId, rev: entry.rev, snapshot: { ...entry } }))
}

function actorToken(token: DesignToken): ActorToken {
  return { name: token.name, order: token.order, updatedAt: token.updatedAt, token: { ...token } }
}

/** A copied canvas's components, tokens and themes, as its empty actor is filled with them
 *  (`CanvasActor.seed`, server/canvas/actor/actorFrames.ts `seedActorCanvas`). */
export function seedContent(canvas: Canvas): Omit<ActorSeed, 'frames'> {
  const themes = canvas.tokenThemes
  return {
    components: (canvas.components ?? []).map(actorComponent),
    revisions: (canvas.components ?? []).flatMap((def) => actorRevisions(def.id, def.history)),
    tokens: (canvas.tokens ?? []).map(actorToken),
    settings: themes?.length ? { [THEMES_KEY]: [...themes] } : {},
  }
}

/** A definition as the actor keeps it: without its earlier revisions, which are rows of their own. */
function definitionOf(def: ComponentDef): Omit<ComponentDef, 'history'> {
  const { history: _history, ...definition } = def
  return definition
}

/** What the index lists, in reads small enough for one answer each. */
const readBatches = <Entry extends { length: number }>(entries: readonly Entry[]) =>
  chunksBySize(entries, (entry) => entry.length, BATCH_LENGTH)
