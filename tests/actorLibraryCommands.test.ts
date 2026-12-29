import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentCommand } from '../shared/componentCommands.ts'
import type { ComponentDef } from '../shared/components.ts'
import type { DesignToken } from '../shared/designTokens.ts'
import type { FrameHtmlCommand } from '../shared/frameCommands.ts'
import {
  LibraryAdoptError,
  adoptionOf,
  checkLibraryCommand,
  runLibraryCommand,
  type LibraryCommand,
  type LibraryOutcome,
} from '../shared/libraryCommands.ts'
import type { Actor, Frame } from '../shared/types.ts'
import { frameRowOf, insertFrameRow, type SqlDatabase } from '../actors/actor-db/rows.ts'
import { ActorCommandStore, type LibraryFields } from '../actors/actorCommandStore.ts'
import { ActorComponentStore } from '../actors/actorComponentStore.ts'
import { ActorDefinitions } from '../actors/actorDefinitions.ts'
import { ActorStreamStore } from '../actors/actorStreamStore.ts'
import { runStreamCommand } from '../shared/streamCommands.ts'
import { carryLibraryTokensIn } from '../actors/actorLibraryTokens.ts'
import type { RestyledFrame } from '../actors/actorTokenStore.ts'
import { actorDatabase, sqliteUnavailable } from './actorSqlite.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
/* the random bytes are the test's (`sameRandomBytes`): they reach no worker */
vi.mock('../server/canvas/frames/frameThread.ts', async (original) =>
  (await import('./support/frameJobsHere.ts')).frameJobsHere(await original()),
)
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))
/* a workspace is its id here, on a plan with a library unless a test lapses it (`onPlan`) */
const plan = vi.hoisted(() => ({ active: true }))
vi.mock('../server/workspaces/workspaceBilling.ts', () => ({ workspaceActive: async () => plan.active }))
vi.mock('../server/workspaces/workspaces.ts', async (original) => ({
  ...(await original<typeof import('../server/workspaces/workspaces.ts')>()),
  getWorkspace: (id: string) => ({ id, name: 'Team' }),
  mayPublishLibrary: async () => true,
}))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { createComponentFromHtml, updateComponent } = await import('../server/canvas/frames/frameComponents.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { runCanvasWrite, wireCanvasWrites } = await import('../server/canvas/canvasWrites.ts')
const { deleteComponent, publishToLibrary } = await import('../server/canvas/components/componentActions.ts')
const { unpublishLibrary } = await import('../server/canvas/components/componentLibrary.ts')
const { workspacesInUse } = await import('../server/canvas/heldWorkspaces.ts')
const { forgetPeopleAccess } = await import('../server/workspaces/accessReads.ts')
const { libraryAttachmentFor, libraryDryRunCommand, runResolvingLibraries, withLibraryAttached } =
  await import('../server/canvas/components/libraryAttachment.ts')
const { restingHtml } = await import('../server/canvas/frames/frameRest.ts')
const { dryRunSettingsFor } = await import('../server/canvas/actor/actorDryRun.ts')
const { normalizeFrameFields } = await import('../shared/frameFields.ts')
const { runFrameCommand } = await import('../shared/frameCommands.ts')
const { ComponentError, runComponentCommand } = await import('../shared/componentCommands.ts')
const { InvalidCommandError } = await import('../shared/frameCommands.ts')
const { checkDryRun } = await import('../actors/actorCommandStore.ts')
const { withIdStream } = await import('../shared/elementId.ts')
const { communityPicker } = await import('../server/canvas/components/communityComponents.ts')
const { MAX_COMPONENTS } = await import('../shared/components.ts')

/* What a canvas takes from its workspace library, run twice from the same state: by the
   server's local host (its own writes, which resolve the library themselves) and by a canvas
   actor's dry run (shared/libraryCommands.ts over actors/actorCommandStore.ts and
   actors/actorComponentStore.ts, on a SQLite with the actor's schema holding what the server would
   have saved there), rolled back as `CanvasActor.dryRun` rolls it back. The actor cannot read
   the libraries: it answers the names it lacks (`needs`), the server attaches what they resolve
   to (server/canvas/components/libraryAttachment.ts) and the actor applies it. Both must save the same
   definitions, linked the same way, create the same tokens, write the same frames and say the
   same about them; and the dry run must leave the actor's rows and the definitions it holds as
   they were. tests/actorPreparedWrite.test.ts runs the round trip inside a real actor. */

if (sqliteUnavailable) console.warn(`[skipped] ${sqliteUnavailable}`)

const OWNER = 'owner-1'
const human: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }

const BUTTON = { name: 'Button', html: '<button class="btn">Go</button>', css: '.btn { color: var(--brand-strong) }' }
const CARD = {
  name: 'Card',
  html: '<article class="card"><h3 class="card-title">Plans</h3><doop-use component="Button"></doop-use></article>',
  css: '.card { padding: var(--space) }',
}
const page = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`

let workspaces = 0
let workspaceId: string
let libraryId: string
let consumerId: string

async function workspaceCanvas(name: string) {
  const canvas = store.createCanvas(name, OWNER)
  await store.setWorkspace(canvas.id, workspaceId)
  return canvas.id
}

/** The workspace's plan starts or lapses, and its canvas is opened again. */
async function onPlan(active: boolean) {
  plan.active = active
  forgetPeopleAccess()
  await workspacesInUse.load(consumerId)
}

const defs = (canvasId: string) => store.getComponents(canvasId)
const frameOf = (id: string) => store.getFrame(id)!

/** The canvas as its actor would hold it now. */
function mirrored(canvasId: string): SqlDatabase {
  const db = actorDatabase()
  for (const def of defs(canvasId)) {
    const { history, ...definition } = def
    db.exec(
      'INSERT INTO components (id, rev, updatedAt, def) VALUES (?, ?, ?, ?)',
      def.id,
      def.rev,
      def.updatedAt,
      JSON.stringify(definition),
    )
    for (const snapshot of history)
      db.exec(
        'INSERT INTO component_revisions (componentId, rev, snapshot) VALUES (?, ?, ?)',
        def.id,
        snapshot.rev,
        JSON.stringify(snapshot),
      )
  }
  for (const token of store.getTokens(canvasId))
    db.exec(
      'INSERT INTO design_tokens (name, "order", updatedAt, token) VALUES (?, ?, ?, ?)',
      token.name,
      token.order,
      token.updatedAt,
      JSON.stringify(token),
    )
  for (const frame of store.getCanvas(canvasId)!.frames) {
    const { html, rendered: _rendered, ...fields } = frame
    insertFrameRow(db, { ...frameRowOf(fields), html: restingHtml(html, defs(canvasId)) })
  }
  return db
}

const TABLES = ['frames', 'components', 'component_revisions', 'design_tokens', 'canvas_settings']
const dump = (db: SqlDatabase) =>
  Object.fromEntries(TABLES.map((table) => [table, db.exec(`SELECT * FROM ${table} ORDER BY rowid`)]))

/** JSON as it round-trips: an unset field (undefined) and a missing one are the same. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

let clock = 1_970_000_000_000

/** Element ids and part keys a write mints come from `crypto.getRandomValues`: the same bytes
 *  for the write run here and the one run there. */
function sameRandomBytes() {
  let seed = clock % 2147483647
  vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
    const bytes = array as unknown as Uint8Array
    for (let at = 0; at < bytes.length; at++) bytes[at] = (seed = (seed * 48271) % 2147483647) & 0xff
    return array
  })
}

function fieldsOf(frame: Omit<Frame, 'html'> & { html?: string }) {
  const { html: _html, rendered: _rendered, ...fields } = frame
  return normalizeFrameFields(fields)
}

/** The server's postCommit work (the carry of an adopted component's tokens) has run. */
async function settled() {
  await propagation.whenIdle()
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** What a dry run left in the rows before it was rolled back, and what it came to. */
interface ActorRun {
  saved: ComponentDef[]
  tokens: DesignToken[]
  frames: Map<string, { html: string; updatedAt: number }>
  needs: string[]
  adopted: string[]
  carried: string[]
}

/** Run `work` on the canvas as its actor holds it now, inside a transaction rolled back after:
 *  the rows and the definitions the actor holds must be as they were. */
function dryRun<T>(canvasId: string, work: (db: SqlDatabase, definitions: ActorDefinitions) => T) {
  const db = mirrored(canvasId)
  const definitions = new ActorDefinitions(db)
  const held = definitions.read()
  const before = dump(db)
  db.exec('BEGIN')
  const result = work(db, definitions)
  const tokens = db
    .exec<{ token: string }>('SELECT token FROM design_tokens ORDER BY "order"')
    .map((row) => JSON.parse(row.token) as DesignToken)
  const frames = new Map(
    db
      .exec<{ id: string; html: string; updatedAt: number }>('SELECT id, html, updatedAt FROM frames')
      .map((row) => [row.id, row]),
  )
  db.exec('ROLLBACK')
  expect(dump(db)).toEqual(before)
  const after = definitions.read()
  expect(after.length).toBe(held.length)
  after.forEach((def, at) => expect(def).toBe(held[at]))
  return { result, tokens, frames }
}

/** A frame HTML command as the actor's dry run runs it (actors/actor.ts): the command, then the
 *  tokens of what its writes took up, in the same transaction. */
function frameInActor(canvasId: string, command: FrameHtmlCommand & LibraryFields) {
  let store!: ActorCommandStore
  let carried: string[] = []
  let restyled: RestyledFrame[] = []
  const settings = dryRunSettingsFor(storeCanvas(canvasId))
  /* the actor's clock is the one it is given, whatever the platform's says */
  const now = actorClock()
  const run = dryRun(canvasId, (db, definitions) => {
    store = new ActorCommandStore(db, canvasId, settings, { definitions }, command, now)
    const outcome = runFrameCommand(store, command, now)
    if (!store.needs.size && outcome.ok)
      ({ created: carried, restyled } = carryLibraryTokensIn(
        db,
        canvasId,
        settings,
        command.by,
        {},
        store.supplies().tokens,
        store.adoptedInWrites,
        store.library,
        now,
      ))
    return outcome
  })
  const actor: ActorRun = {
    saved: store.saved,
    tokens: run.tokens,
    frames: run.frames,
    needs: [...store.needs],
    adopted: store.adoptedInWrites.map((def) => def.id),
    carried,
  }
  return { outcome: run.result, actor, restyled }
}

/** The clock both hosts are given: the server's through `Date.now` (mocked by `at`), the
 *  actor's as its stores' clock. */
const actorClock = () => () => clock

/** A component or library command as the actor's dry run runs it (actors/actor.ts `dryComponentRun`). */
function componentInActor(canvasId: string, command: (ComponentCommand & LibraryFields) | LibraryCommand) {
  let store!: ActorComponentStore
  const settings = dryRunSettingsFor(storeCanvas(canvasId))
  const run = dryRun(canvasId, (db, definitions) => {
    store = new ActorComponentStore(db, canvasId, settings, command, { definitions }, actorClock())
    let outcome: LibraryOutcome | ReturnType<typeof runComponentCommand> | InstanceType<typeof ComponentError>
    try {
      if ('library' in command && isLibrary(command)) {
        outcome = withIdStream(store.ids.seed, () => runLibraryCommand(store, command, store.library!))
        if (outcome.type === 'carry-library-tokens') store.carryLibraryTokens(outcome.adopted)
      } else outcome = runComponentCommand(store, command as ComponentCommand)
      store.carryPending()
    } catch (error) {
      if (!(error instanceof ComponentError)) throw error
      outcome = error
    }
    return outcome
  })
  const actor: ActorRun = {
    saved: store.saved,
    tokens: run.tokens,
    frames: run.frames,
    needs: [...store.needs],
    adopted: store.adopted.map((def) => def.id),
    carried: [...store.carried],
  }
  return { outcome: run.result, actor, store }
}

const isLibrary = (command: { type: string }): command is LibraryCommand =>
  ['import-component', 'sync-component', 'sync-library-updates', 'pull-library', 'carry-library-tokens'].includes(
    command.type,
  )

const storeCanvas = (canvasId: string) => store.getCanvas(canvasId)!

/** The same moment on both hosts: the clock and the random bytes the next write draws. */
function at() {
  clock += 1000
  vi.spyOn(Date, 'now').mockReturnValue(clock)
  sameRandomBytes()
}

/** The server holds what the actor would have committed: the definitions it saved (linked the
 *  same way), every token the canvas now has, and each frame it wrote. */
function expectSameState(canvasId: string, actor: ActorRun, wrote: string[] = []) {
  const byId = (a: ComponentDef, b: ComponentDef) => a.id.localeCompare(b.id)
  const ids = actor.saved.map((def) => def.id)
  expect(plain([...actor.saved].sort(byId))).toEqual(
    plain(
      defs(canvasId)
        .filter((def) => ids.includes(def.id))
        .sort(byId),
    ),
  )
  expect(plain(actor.tokens)).toEqual(plain(store.getTokens(canvasId)))
  for (const id of wrote) {
    const frame = frameOf(id)
    expect(actor.frames.get(id)).toMatchObject({
      html: restingHtml(frame.html, defs(canvasId)),
      updatedAt: frame.updatedAt,
    })
  }
}

beforeAll(() => wireCanvasWrites())

beforeEach(async () => {
  for (const canvas of [...store.canvases.values()]) {
    unpublishLibrary(canvas.id)
    store.canvases.delete(canvas.id)
  }
  plan.active = true
  workspaceId = `ws-${++workspaces}`
  /* a library whose Card nests its Button; the Button's color is an alias of its brand */
  libraryId = await workspaceCanvas('Design system')
  actions.createTokens(
    libraryId,
    [
      { name: '--brand', type: 'color', value: '#0177d3' },
      { name: '--brand-strong', type: 'color', value: 'var(--brand)' },
      { name: '--space', type: 'spacing', value: '12px' },
      { name: '--unused', type: 'spacing', value: '3px' },
    ],
    human,
  )
  await createComponentFromHtml(libraryId, BUTTON, human)
  await createComponentFromHtml(libraryId, CARD, human)
  await publishToLibrary(libraryId, undefined, human, OWNER)
  consumerId = await workspaceCanvas('Landing')
})

afterEach(() => {
  vi.restoreAllMocks()
  plan.active = true
})

describe('the server’s attachment for what an actor needs', () => {
  it('resolves a name to its publication and closure, with the tokens they name and no others', () => {
    const attachment = libraryAttachmentFor(consumerId, ['card', 'Nowhere'])
    expect(attachment.names).toEqual([
      {
        ref: 'card',
        closure: [
          { canvasId: libraryId, id: defs(libraryId).find((def) => def.name === 'Button')!.id },
          { canvasId: libraryId, id: defs(libraryId).find((def) => def.name === 'Card')!.id },
        ],
      },
      /* asked, and published by none: unknown, never asked again */
      { ref: 'Nowhere' },
    ])
    expect(attachment.snapshots?.map((snapshot) => snapshot.name)).toEqual(['Button', 'Card'])
    /* the alias and what it reads, in the library's order; nothing the closure does not name */
    expect(attachment.tokens).toEqual([
      { canvasId: libraryId, tokens: store.getTokens(libraryId).filter((token) => token.name !== '--unused') },
    ])
    expect(attachment.deleted).toBeUndefined()
  })

  it('says a name more than one library publishes is ambiguous, as a frame write is told', async () => {
    const other = await workspaceCanvas('Marketing kit')
    await createComponentFromHtml(other, { name: 'Card', html: '<div class="other">x</div>' }, human)
    await publishToLibrary(other, undefined, human, OWNER)
    const [entry] = libraryAttachmentFor(consumerId, ['Card']).names ?? []
    expect(entry?.issue).toMatchObject({ code: 'library_ambiguous' })
    expect(entry?.issue?.message).toContain('Marketing kit')
  })

  it('resolves nothing for a canvas whose plan has no libraries, or outside a workspace', async () => {
    await onPlan(false)
    expect(libraryAttachmentFor(consumerId, ['Card'])).toEqual({ names: [{ ref: 'Card' }] })
    await onPlan(true)
    const personal = store.createCanvas('Mine', OWNER).id
    expect(libraryAttachmentFor(personal, ['Card'])).toEqual({ names: [{ ref: 'Card' }] })
  })

  it('marks a published component its library has since deleted', () => {
    const button = defs(libraryId).find((def) => def.name === 'Button')!
    deleteComponent(libraryId, button.id, human)
    const attachment = libraryAttachmentFor(consumerId, ['Card'])
    expect(attachment.deleted).toEqual([
      expect.objectContaining({ canvasId: libraryId, id: button.id, deletedBy: human.name }),
    ])
  })

  it('refuses before anything is sent where the server refuses: a library that does not publish the name', async () => {
    /* opened first, as the entry point does: it has no row */
    await store.open('no-such-canvas')
    expect(() =>
      libraryDryRunCommand(consumerId, { type: 'import-component', from: libraryId, component: 'Nope', actor: human }),
    ).toThrow(/does not publish “Nope” — it publishes: Button, Card/)
    /* a library that is gone is nothing to pull, as the local host answers it */
    expect(
      libraryDryRunCommand(consumerId, { type: 'pull-library', library: 'no-such-canvas', actor: human }),
    ).toMatchObject({ type: 'pull-library', from: 'no-such-canvas', library: {} })
  })
})

describe.skipIf(!!sqliteUnavailable)('a write taking components up, by the server and as an actor’s dry run', () => {
  it('needs the names it lacks, then applies what the server attaches as the server adopts them', async () => {
    const screen = actions.createFrame(consumerId, { name: 'Screen', html: page('<main></main>') }, human)!.id
    await settled()
    const html = page('<main><doop-use component="Card"></doop-use></main>')
    const command: FrameHtmlCommand = { type: 'write-frame', frameId: screen, patch: { html }, by: human.name }

    at()
    /* the actor cannot read the libraries: nothing it wrote stands */
    expect(frameInActor(consumerId, command).actor.needs).toEqual(['Card'])

    /* the server resolves them and sends the command again */
    const resent = withLibraryAttached(consumerId, command, ['Card'])
    at()
    const { outcome, actor } = frameInActor(consumerId, resent)
    expect(actor.needs).toEqual([])
    sameRandomBytes()
    await runCanvasWrite(consumerId, { type: 'write-frame', frameId: screen, patch: { html }, actor: human })
    await settled()
    vi.restoreAllMocks()

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const frame = frameOf(screen)
    expect(outcome.frame.html).toBe(frame.html)
    expect(fieldsOf(outcome.frame)).toEqual(fieldsOf(frame))
    expect(outcome.issues).toEqual(actions.peekComponentIssues(screen))
    expect(defs(consumerId).map((def) => def.name)).toEqual(['Button', 'Card'])
    expect(defs(consumerId).every((def) => def.source?.library && def.source.canvasId === libraryId)).toBe(true)
    expect(actor.adopted).toEqual(defs(consumerId).map((def) => def.id))
    /* the tokens they name came along, in one transaction with them, as the server's carry made them */
    expect([...actor.carried].sort()).toEqual(['--brand', '--brand-strong', '--space'])
    expectSameState(consumerId, actor, [screen])
  })

  it('leaves a name the canvas has to the canvas, needing nothing', async () => {
    await createComponentFromHtml(consumerId, { name: 'Card', html: '<div class="mine">Mine</div>' }, human)
    const screen = actions.createFrame(consumerId, { name: 'Screen', html: page('<main></main>') }, human)!.id
    await settled()
    const html = page('<main><doop-use component="card"></doop-use></main>')
    at()
    const { outcome, actor } = frameInActor(consumerId, {
      type: 'write-frame',
      frameId: screen,
      patch: { html },
      by: human.name,
    })
    sameRandomBytes()
    await runCanvasWrite(consumerId, { type: 'write-frame', frameId: screen, patch: { html }, actor: human })
    await settled()
    vi.restoreAllMocks()
    expect(actor.needs).toEqual([])
    expect(actor.adopted).toEqual([])
    expect(outcome.ok && outcome.frame.html).toBe(frameOf(screen).html)
    expect(frameOf(screen).html).toContain('Mine')
    expect(defs(consumerId).map((def) => def.name)).toEqual(['Card'])
    expectSameState(consumerId, actor, [screen])
  })

  it('says what the server says of a name two libraries publish, and of one no library may serve', async () => {
    const other = await workspaceCanvas('Marketing kit')
    await createComponentFromHtml(other, { name: 'Card', html: '<div class="other">x</div>' }, human)
    await publishToLibrary(other, undefined, human, OWNER)
    const screen = actions.createFrame(consumerId, { name: 'Screen', html: page('<main></main>') }, human)!.id
    await settled()
    const html = page('<main><doop-use component="Card"></doop-use></main>')
    const command: FrameHtmlCommand = { type: 'write-frame', frameId: screen, patch: { html }, by: human.name }

    const compare = async () => {
      at()
      const { outcome, actor } = frameInActor(consumerId, withLibraryAttached(consumerId, command, ['Card']))
      sameRandomBytes()
      await runCanvasWrite(consumerId, { type: 'write-frame', frameId: screen, patch: { html }, actor: human })
      await settled()
      vi.restoreAllMocks()
      expect(outcome.ok && outcome.issues).toEqual(actions.peekComponentIssues(screen))
      expect(outcome.ok && outcome.frame.html).toBe(frameOf(screen).html)
      expect(actor.adopted).toEqual([])
      expectSameState(consumerId, actor, [screen])
      return outcome.ok ? outcome.issues.map((issue) => issue.code) : []
    }
    expect(await compare()).toContain('library_ambiguous')
    /* the workspace's plan lapsed: the server resolves nothing, and the name is unknown */
    await onPlan(false)
    expect(await compare()).toEqual(['unknown_component'])
  })

  it('refuses inside the transaction to hold more than a canvas may', async () => {
    const full = await workspaceCanvas('Full')
    for (let n = 0; n < MAX_COMPONENTS - 1; n++)
      store.saveComponent(full, {
        id: `cfull${String(n).padStart(5, '0')}`,
        name: `Filler ${n}`,
        description: '',
        template: '<i></i>',
        css: '',
        rawCss: '',
        head: [],
        props: [],
        slots: [],
        rev: 1,
        mainFrameId: null,
        history: [],
        createdAt: 1,
        updatedAt: 1,
        updatedBy: 'Ada',
      })
    const screen = actions.createFrame(full, { name: 'Screen', html: page('<main></main>') }, human)!.id
    await settled()
    const html = page('<main><doop-use component="Card"></doop-use></main>')
    at()
    const { outcome, actor } = frameInActor(
      full,
      withLibraryAttached(full, { type: 'write-frame', frameId: screen, patch: { html }, by: human.name }, ['Card']),
    )
    sameRandomBytes()
    await runCanvasWrite(full, { type: 'write-frame', frameId: screen, patch: { html }, actor: human })
    await settled()
    vi.restoreAllMocks()
    expect(outcome.ok && outcome.issues).toEqual(actions.peekComponentIssues(screen))
    expect(outcome.ok && outcome.issues[0]?.message).toContain(`at most ${MAX_COMPONENTS}`)
    expect(actor.saved).toEqual([])
    expect(defs(full)).toHaveLength(MAX_COMPONENTS - 1)
  })

  it('takes a component up through a component command too, and carries its tokens once it has run', async () => {
    await settled()
    const from = {
      kind: 'html' as const,
      name: 'Promo',
      html: '<section class="promo"><doop-use component="Card"></doop-use></section>',
    }
    const ids = { components: ['cpromo0001'], frames: ['promomain1'], page: 'page-components' }
    const command = { type: 'create-component' as const, from, by: human.name, ids: { ...ids, seed: `s-${clock}` } }
    at()
    const unresolved = componentInActor(consumerId, command)
    expect(unresolved.actor.needs).toEqual(['Card'])

    at()
    const {
      outcome,
      actor,
      store: actorStore,
    } = componentInActor(consumerId, withLibraryAttached(consumerId, command, unresolved.actor.needs))
    await runCanvasWrite(consumerId, { type: 'create-component', from, actor: human, ids: command.ids })
    await settled()
    vi.restoreAllMocks()
    expect(outcome).toMatchObject({ type: 'create-component', created: { component: { id: 'cpromo0001' } } })
    expect(
      defs(consumerId)
        .map((def) => def.name)
        .sort(),
    ).toEqual(['Button', 'Card', 'Promo'])
    expect(actor.adopted.sort()).toEqual(
      defs(consumerId)
        .filter((def) => def.source?.library)
        .map((def) => def.id)
        .sort(),
    )
    expect([...actor.carried].sort()).toEqual(['--brand', '--brand-strong', '--space'])
    for (const { frame, html } of actorStore.wroteFrames.values())
      if (html !== undefined) expect(html).toBe(frameOf(frame.id).html)
    expectSameState(consumerId, actor, ['promomain1'])
  })
})

describe.skipIf(!!sqliteUnavailable)('a stream chunk taking components up, as an actor’s dry run', () => {
  it('needs the names it lacks, then takes them up as the server’s chunk does', async () => {
    const agent: Actor = { name: 'Doop', kind: 'agent', color: '#000' }
    const frameId = actions.createFrame(consumerId, { name: 'Streamed', html: '' }, human)!.id
    await settled()
    const chunk = '<!doctype html><html><head></head><body><main><doop-use component="Card"></doop-use></main>'
    const command = { type: 'append-frame-html' as const, frameId, chunk, actor: agent, start: true }
    const settings = dryRunSettingsFor(storeCanvas(consumerId))
    const run = (fields: LibraryFields) => {
      let streamStore!: ActorStreamStore
      const { result } = dryRun(consumerId, (db, definitions) => {
        streamStore = new ActorStreamStore(db, consumerId, settings, { definitions }, fields)
        return runStreamCommand(streamStore, { ...command, stream: null })
      })
      return { outcome: result, streamStore }
    }
    at()
    expect([...run({}).streamStore.needs]).toEqual(['Card'])
    at()
    const { outcome, streamStore } = run({ library: libraryAttachmentFor(consumerId, ['Card']) })
    sameRandomBytes()
    await runCanvasWrite(consumerId, command)
    await settled()
    vi.restoreAllMocks()
    expect(outcome.ok && outcome.frame?.html).toBe(frameOf(frameId).html)
    expect(outcome.ok && outcome.adopted.map((def) => def.id).sort()).toEqual(
      defs(consumerId)
        .map((def) => def.id)
        .sort(),
    )
    expect(streamStore.adoptedInWrites.map((def) => def.name).sort()).toEqual(['Button', 'Card'])
  })
})

/** A library command on both hosts: the actor's dry run with what the server attaches, then the
 *  server's write through its entry. */
async function libraryBothHosts(
  canvasId: string,
  forServer: Parameters<typeof runCanvasWrite>[1] & { type: LibraryCommand['type'] },
  ids?: { frames?: string[]; page?: string },
  /** the platform's clock is off while the actor runs: what it stamps must come from the clock
   *  it is given (a copy's mains are written by the frame pipeline, which is out of this) */
  { skewActor = false }: { skewActor?: boolean } = {},
) {
  await settled()
  clock += 1000
  const seed = `seed-${clock}`
  vi.spyOn(Date, 'now').mockReturnValue(clock)
  const command = libraryDryRunCommand(canvasId, forServer as never, { ...ids, seed })
  /* a command as the actor checks it where it arrives */
  checkLibraryCommand(command)
  checkDryRun(command, dryRunSettingsFor(storeCanvas(canvasId)))
  if (skewActor) vi.spyOn(Date, 'now').mockReturnValue(clock + 123_456)
  const run = componentInActor(canvasId, command)
  vi.spyOn(Date, 'now').mockReturnValue(clock)
  const server = await runCanvasWrite(canvasId, { ...forServer, ids: { ...ids, seed } } as never).catch(
    (error: unknown) => error,
  )
  await settled()
  vi.restoreAllMocks()
  return { ...run, server, command }
}

describe.skipIf(!!sqliteUnavailable)('the library commands, by the server and as an actor’s dry run', () => {
  it('flags parents whose local child no longer accepts a prop, including through another parent', () => {
    const button = defs(libraryId).find((def) => def.name === 'Button')!
    const card = defs(libraryId).find((def) => def.name === 'Card')!
    const source = {
      ...storeCanvas(libraryId),
      components: [
        button,
        { ...card, template: '<div><doop-use component="Button" tone="blue"></doop-use></div>' },
        { ...card, id: 'footer', name: 'Footer', template: '<div><doop-use component="Card"></doop-use></div>' },
      ],
    }
    const local = {
      ...button,
      id: 'mine',
      name: 'Buy now',
      communityOrigin: { canvasId: libraryId, componentId: button.id },
    }
    const pick = (props: ComponentDef['props']) =>
      communityPicker(source, { ...storeCanvas(consumerId), components: [{ ...local, props }] })
    for (const picker of [pick([]), pick([{ name: 'tone', type: 'enum', options: ['red'] }])]) {
      for (const id of [card.id, 'footer'])
        expect(picker.components.find((entry) => entry.id === id)).toMatchObject({
          dependencies: null,
          conflict: 'Buy now',
        })
      expect(() => picker.copy(['footer'], picker.version)).toThrow(/no longer available/)
    }
    expect(
      pick([{ name: 'tone', type: 'enum', options: ['blue'] }]).components.find((entry) => entry.id === 'footer')
        ?.dependencies,
    ).toEqual([card.id])
  })

  it('checks capacity for new components only and stops at a local copy', () => {
    const source = storeCanvas(libraryId)
    const button = defs(libraryId).find((def) => def.name === 'Button')!
    const card = defs(libraryId).find((def) => def.name === 'Card')!
    const components = Array.from({ length: MAX_COMPONENTS - 1 }, (_, i) => ({
      ...button,
      id: `local-${i}`,
      name: `Local ${i}`,
    }))
    const target = { ...storeCanvas(consumerId), components }
    const full = communityPicker(source, target)
    expect(() => full.copy([card.id], full.version)).toThrow(/room for 1/)
    const changed = {
      ...source,
      components: [card, { ...button, template: '<button><doop-use component="missing"></doop-use></button>' }],
    }
    const unavailable = communityPicker(changed, target)
    expect(unavailable.components.find((def) => def.id === card.id)?.dependencies).toBeNull()
    components[0]!.communityOrigin = { canvasId: libraryId, componentId: button.id }
    const reuse = communityPicker(changed, target)
    const { entries } = reuse.copy([card.id], reuse.version)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.html).toContain('local-0')
  })

  it('creates local Community mains with scoped tokens and rolls a failed selection back on both hosts', async () => {
    await settled()
    const source = storeCanvas(libraryId)
    const target = storeCanvas(consumerId)
    const btn = source.components!.find((def) => def.name === 'Button')!
    const themed = {
      ...source,
      tokens: source.tokens!.map((token) =>
        token.name === '--brand' ? { ...token, themes: { dark: '#efefef' } } : token,
      ),
      components: source.components!.map((def) =>
        def === btn ? { ...def, template: def.template.replace('<button', '<button data-doop-theme="dark"') } : def,
      ),
    }
    const picker = communityPicker(themed, target)
    const card = picker.components.find((def) => def.name === 'Card')!
    const copy = picker.copy([card.id], picker.version)
    const ids = { ...copy.ids, frames: ['buttonmain', 'cardmain01'], page: 'page-components', seed: 'community' }
    const command = { ...copy, ids, by: human.name }
    const broken = { ...command, entries: [copy.entries[0]!, { ...copy.entries[1]!, name: '' }] }
    const failed = componentInActor(consumerId, broken)
    expect(failed.outcome).toBeInstanceOf(ComponentError)
    expect(failed.actor.saved).toHaveLength(0)
    await expect(runCanvasWrite(consumerId, { ...broken, actor: human })).rejects.toThrow()
    expect(defs(consumerId)).toHaveLength(0)
    expect(target.frames).toHaveLength(0)
    const run = componentInActor(consumerId, command)
    expect(run.outcome).toMatchObject({ type: 'create-components', entries: [{ ok: true }, { ok: true }] })
    expect(run.actor.needs).toEqual([])
    await runCanvasWrite(consumerId, { ...copy, ids, actor: human })
    for (const saved of [run.actor.saved, defs(consumerId)]) {
      const button = saved.find((def) => def.name === 'Button')!
      expect(button.communityOrigin?.canvasId).toBe(libraryId)
      expect(button.template).not.toContain('--brand:')
      expect(button.css).toContain('#0177d3')
      expect(button.css).toContain('#efefef')
      expect(button.css).toContain('[data-doop-theme="dark"]')
      expect(button.css).not.toContain('--unused')
      expect(saved.find((def) => def.name === 'Card')?.template).toContain(button.id)
    }
    await expect(runCanvasWrite(consumerId, { ...copy, actor: human })).rejects.toThrow(/changed/)
    expect(defs(consumerId)).toHaveLength(2)
  })

  const editions = { n: 0 }
  /** The library moves its Card on (now naming --space twice) and publishes again. */
  async function publishNewCard() {
    const text = `Plans ${++editions.n}`
    await updateComponent(libraryId, 'Card', { find: '>Plans', replace: `>${text}` }, human)
    await publishToLibrary(libraryId, undefined, human, OWNER)
    return text
  }

  it('imports a library component with what it is built from, linked, with its tokens', async () => {
    const run = await libraryBothHosts(
      consumerId,
      { type: 'import-component', from: libraryId, component: 'Card', actor: human },
      undefined,
      { skewActor: true },
    )
    /* stamped by the clock both hosts were given, not the platform's */
    expect(run.actor.saved.map((def) => def.createdAt)).toEqual([clock, clock])
    expect(
      run.actor.tokens
        .filter((token) => token.updatedAt === clock)
        .map((token) => token.name)
        .sort(),
    ).toEqual(['--brand', '--brand-strong', '--space'])
    expect(run.outcome).toMatchObject({ type: 'import-component', component: { name: 'Card' } })
    expect((run.server as { component: ComponentDef }).component.id).toBe(
      (run.outcome as { component: ComponentDef }).component.id,
    )
    expect(run.actor.adopted).toEqual(defs(consumerId).map((def) => def.id))
    expect([...run.actor.carried].sort()).toEqual(['--brand', '--brand-strong', '--space'])
    expectSameState(consumerId, run.actor)
  })

  it('copies a component from a canvas that is not a library, mains and all, under the ids it is given', async () => {
    const scratch = store.createCanvas('Scratch', OWNER).id
    await createComponentFromHtml(scratch, { name: 'Dot', html: '<i class="dot"></i>', css: '.dot{width:4px}' }, human)
    await createComponentFromHtml(
      scratch,
      { name: 'Pill', html: '<span class="pill"><doop-use component="Dot"></doop-use>Hi</span>' },
      human,
    )
    const run = await libraryBothHosts(
      consumerId,
      { type: 'import-component', from: scratch, component: 'Pill', actor: human },
      { frames: ['dotmain001', 'pillmain01'], page: 'page-components' },
    )
    expect(run.command.library.source?.components.map((def) => def.name)).toEqual(['Dot', 'Pill'])
    expect(run.outcome).toMatchObject({ type: 'import-component', component: { name: 'Pill' } })
    expect(defs(consumerId).map((def) => def.mainFrameId)).toEqual(['dotmain001', 'pillmain01'])
    expect(run.store.addedPages).toEqual(['page-components'])
    expectSameState(consumerId, run.actor, ['dotmain001', 'pillmain01'])
    for (const { frame, html } of run.store.wroteFrames.values())
      if (html !== undefined) expect(html).toBe(frameOf(frame.id).html)

    /* the copy pulls its source as it is now, only for a caller who may read it */
    await updateComponent(scratch, 'Dot', { css: '.dot{width:6px}' }, human)
    const refused = await libraryBothHosts(consumerId, {
      type: 'sync-component',
      component: 'Dot',
      readable: [],
      actor: human,
    })
    expect(refused.outcome).toBeInstanceOf(ComponentError)
    expect((refused.outcome as Error).message).toBe((refused.server as Error).message)
    const synced = await libraryBothHosts(consumerId, {
      type: 'sync-component',
      component: 'Dot',
      readable: [scratch],
      actor: human,
    })
    expect(synced.outcome).toMatchObject({ type: 'sync-component', updated: true })
    expectSameState(consumerId, synced.actor, ['dotmain001'])
  })

  it('pulls one update, every waiting update, and a library’s publication, as the server does', async () => {
    await runCanvasWrite(consumerId, { type: 'import-component', from: libraryId, component: 'Card', actor: human })
    const screen = actions.createFrame(
      consumerId,
      { name: 'Screen', html: page('<main><doop-use component="Card"></doop-use></main>') },
      human,
    )!.id
    await settled()

    await publishNewCard()
    const synced = await libraryBothHosts(consumerId, {
      type: 'sync-component',
      component: 'Card',
      readable: [],
      actor: human,
    })
    expect(synced.outcome).toMatchObject({ type: 'sync-component', updated: true })
    expect(synced.store.queued.size).toBe(1)
    expectSameState(consumerId, synced.actor)

    await publishNewCard()
    const all = await libraryBothHosts(consumerId, { type: 'sync-library-updates', readable: [], actor: human })
    expect(all.outcome).toMatchObject({ type: 'sync-library-updates', waiting: 1 })
    expect((all.server as { waiting: number }).waiting).toBe(1)
    expectSameState(consumerId, all.actor)

    const text = await publishNewCard()
    const pulled = await libraryBothHosts(consumerId, { type: 'pull-library', library: libraryId, actor: human })
    const update = (pulled.server as { update: { updated: string[]; frames_changed: number } }).update
    expect(pulled.outcome).toMatchObject({ type: 'pull-library', updated: update.updated })
    expect((pulled.outcome as { frames: Map<string, boolean> }).frames.size).toBe(update.frames_changed)
    expect(update.frames_changed).toBe(1)
    expect(defs(consumerId).find((def) => def.name === 'Card')!.template).toContain(text)
    expectSameState(consumerId, pulled.actor)
    void screen
  })

  it('takes up what an update is newly built from, and refuses one a full canvas has no room for', async () => {
    await runCanvasWrite(consumerId, { type: 'import-component', from: libraryId, component: 'Card', actor: human })
    const full = await workspaceCanvas('Full')
    await runCanvasWrite(full, { type: 'import-component', from: libraryId, component: 'Card', actor: human })
    const button = defs(full).find((def) => def.name === 'Button')!
    for (let n = defs(full).length; n < MAX_COMPONENTS; n++)
      store.saveComponent(full, {
        ...button,
        id: `cfill${String(n).padStart(5, '0')}`,
        name: `Filler ${n}`,
        source: undefined,
      })
    await settled()
    /* the library's Card now nests a Badge of its own */
    await createComponentFromHtml(libraryId, { name: 'Badge', html: '<b class="badge">New</b>' }, human)
    await updateComponent(
      libraryId,
      'Card',
      { find: '</article>', replace: '<doop-use component="Badge"></doop-use></article>' },
      human,
    )
    await publishToLibrary(libraryId, undefined, human, OWNER)
    const badge = defs(libraryId).find((def) => def.name === 'Badge')!

    const grown = await libraryBothHosts(consumerId, { type: 'pull-library', library: libraryId, actor: human })
    expect(grown.outcome).toMatchObject({ type: 'pull-library', updated: ['Card'] })
    expect((grown.server as { update: { updated: string[] } }).update.updated).toEqual(['Card'])
    expect(grown.actor.adopted).toEqual([badge.id])
    expect(defs(consumerId).find((def) => def.id === badge.id)?.source).toMatchObject({ library: true })
    expectSameState(consumerId, grown.actor)

    /* a full canvas: the update needs one more component, and nothing is changed */
    const refused = await libraryBothHosts(full, { type: 'pull-library', library: libraryId, actor: human })
    const refusal = (refused.server as { refusal?: string }).refusal
    expect(refusal).toContain(`at most ${MAX_COMPONENTS}`)
    expect(refused.outcome).toMatchObject({ type: 'pull-library', updated: [], refusal })
    expect(refused.actor.saved).toEqual([])
    const single = await libraryBothHosts(full, {
      type: 'sync-component',
      component: 'Card',
      readable: [],
      actor: human,
    })
    expect((single.outcome as Error).message).toBe((single.server as Error).message)
  })

  it('carries the library tokens linked components name, and only the missing ones', async () => {
    await runCanvasWrite(consumerId, { type: 'import-component', from: libraryId, component: 'Card', actor: human })
    await settled()
    /* the canvas lost two of the tokens since */
    actions.setTokens(
      consumerId,
      [
        { name: '--space', delete: true },
        { name: '--brand-strong', delete: true },
      ],
      human,
    )
    const ids = defs(consumerId).map((def) => def.id)
    const run = await libraryBothHosts(
      consumerId,
      { type: 'carry-library-tokens', components: ids, actor: human },
      undefined,
      { skewActor: true },
    )
    expect(run.outcome).toMatchObject({ type: 'carry-library-tokens' })
    expect(run.actor.carried.sort()).toEqual(['--brand-strong', '--space'])
    expectSameState(consumerId, run.actor)
  })
})

describe('the adoption rule (shared/libraryCommands.ts)', () => {
  it('refuses an id that is the canvas’s own, and more components than a canvas holds', () => {
    const snapshot = {
      canvasId: 'lib',
      id: 'cshared001',
      name: 'Card',
      description: '',
      template: '<i></i>',
      css: '',
      rawCss: '',
      head: [],
      props: [],
      slots: [],
      rev: 3,
      publishedAt: 1,
      publishedBy: 'Ada',
    }
    const own = { ...snapshot, mainFrameId: null, history: [], createdAt: 1, updatedAt: 1, updatedBy: 'Ada' }
    expect(() => adoptionOf([own], [snapshot], 'Ada', () => undefined, 7)).toThrow(LibraryAdoptError)
    const many = Array.from({ length: MAX_COMPONENTS }, (_, n) => ({ ...own, id: `c${n}`, name: `n${n}` }))
    expect(() => adoptionOf(many, [snapshot], 'Ada', () => undefined, 7)).toThrow(/at most/)
    /* a free name, linked to its publication, deleted where its library deleted it */
    const [linked] = adoptionOf(
      [{ ...own, id: 'cother0001' }],
      [snapshot],
      'Ada',
      () => ({ status: 'deleted', deletedAt: 5, deletedBy: 'Bo' }),
      7,
    )
    expect(linked).toMatchObject({
      name: 'Card (library)',
      rev: 3,
      createdAt: 7,
      updatedAt: 7,
      status: 'deleted',
      deletedAt: 5,
      source: { canvasId: 'lib', componentId: 'cshared001', rev: 3, library: true },
    })
  })

  it('checks an attached library where it arrives', () => {
    expect(() => checkLibraryCommand({ type: 'sync-component', component: 'Card', by: 'Ada' })).toThrow(
      InvalidCommandError,
    )
    expect(() =>
      checkLibraryCommand({ type: 'pull-library', from: 'lib', fromName: 'L', by: 'Ada', library: { names: 'x' } }),
    ).toThrow(/library.names is not a list/)
    expect(() =>
      checkLibraryCommand({
        type: 'import-component',
        from: 'lib',
        component: 'Card',
        by: 'Ada',
        library: { snapshots: [{ id: 'x' }] },
      }),
    ).toThrow(/snapshots\[0\]/)
    expect(() =>
      checkLibraryCommand({
        type: 'import-component',
        from: 'lib',
        component: 'Card',
        by: 'Ada',
        library: { names: [{ ref: 'Card', closure: [{ canvasId: 'lib', id: 'cmissing01' }] }] },
      }),
    ).toThrow(/not attached/)
  })
})

describe.skipIf(!!sqliteUnavailable)('library names resolved in rounds, restyles and the edges', () => {
  afterEach(() => unstubAllEnvs())

  it('asks again for a name only an adopted template names, which another library publishes', async () => {
    /* the library's Promo nests a Badge it took from another library, which has since stopped
       publishing it: the Promo's closure no longer reaches it. A third library publishes a Badge
       under the same id (a copy of the first), which the canvas's own writes take up by that id */
    const first = await workspaceCanvas('Badges')
    const badge = (await createComponentFromHtml(first, { name: 'Badge', html: '<b class="badge">New</b>' }, human))
      .component
    await publishToLibrary(first, undefined, human, OWNER)
    await runCanvasWrite(libraryId, { type: 'import-component', from: first, component: 'Badge', actor: human })
    await createComponentFromHtml(
      libraryId,
      { name: 'Promo', html: '<div class="promo"><doop-use component="Badge"></doop-use></div>' },
      human,
    )
    await publishToLibrary(libraryId, undefined, human, OWNER)
    unpublishLibrary(first)
    const kit = await workspaceCanvas('Badges copy')
    await createComponentFromHtml(kit, { name: 'Badge', html: '<b class="badge">Copy</b>' }, human, {
      components: [badge.id],
    })
    await publishToLibrary(kit, undefined, human, OWNER)
    expect(libraryAttachmentFor(consumerId, ['Promo']).names?.[0]?.closure).toHaveLength(1)

    const screen = actions.createFrame(consumerId, { name: 'Screen', html: page('<main></main>') }, human)!.id
    await settled()
    const html = page('<main><doop-use component="Promo"></doop-use></main>')
    const command: FrameHtmlCommand = { type: 'write-frame', frameId: screen, patch: { html }, by: human.name }
    at()
    const asked: string[][] = []
    let last: ReturnType<typeof frameInActor> | undefined
    const answer = await runResolvingLibraries(consumerId, command, async (sent) => {
      sameRandomBytes()
      last = frameInActor(consumerId, sent)
      asked.push(last.actor.needs)
      return last.actor.needs.length ? { ok: false, refusal: { kind: 'needs', names: last.actor.needs } } : { ok: true }
    })
    /* Promo first, then the Badge its template names, then nothing */
    expect(asked).toEqual([['Promo'], [badge.id], []])
    expect(answer.ok).toBe(true)
    sameRandomBytes()
    await runCanvasWrite(consumerId, { type: 'write-frame', frameId: screen, patch: { html }, actor: human })
    await settled()
    vi.restoreAllMocks()
    const { outcome, actor } = last!
    expect(outcome.ok && outcome.frame.html).toBe(frameOf(screen).html)
    expect(outcome.ok && outcome.issues).toEqual(actions.peekComponentIssues(screen))
    expect(
      defs(consumerId)
        .map((def) => def.name)
        .sort(),
    ).toEqual(['Badge', 'Promo'])
    expect(defs(consumerId).find((def) => def.name === 'Badge')!.source?.canvasId).toBe(kit)
    expect(actor.adopted.sort()).toEqual(
      defs(consumerId)
        .map((def) => def.id)
        .sort(),
    )
    expectSameState(consumerId, actor, [screen])
  })

  it('answers the frames the carry restyles, the written frame as the carry leaves it (lean storage off)', async () => {
    stubEnv('DOOP_LEAN_FRAME_STORAGE', 'false')
    actions.createTokens(consumerId, [{ name: '--gap', type: 'spacing', value: '8px' }], human)
    const other = actions.createFrame(
      consumerId,
      { name: 'Other', html: page('<main style="gap: var(--gap); color: var(--brand)"></main>') },
      human,
    )!.id
    const screen = actions.createFrame(consumerId, { name: 'Screen', html: page('<main></main>') }, human)!.id
    await settled()
    const html = page('<main style="padding: var(--gap)"><doop-use component="Card"></doop-use></main>')
    const command: FrameHtmlCommand = { type: 'write-frame', frameId: screen, patch: { html }, by: human.name }
    at()
    const { outcome, actor, restyled } = frameInActor(consumerId, withLibraryAttached(consumerId, command, ['Card']))
    sameRandomBytes()
    await runCanvasWrite(consumerId, { type: 'write-frame', frameId: screen, patch: { html }, actor: human })
    await settled()
    vi.restoreAllMocks()
    expect(outcome.ok).toBe(true)
    /* the new tokens restyled the frame written and the one already naming --brand */
    expect(restyled.map(({ frame }) => frame.id).sort()).toEqual([other, screen].sort())
    for (const entry of restyled) {
      const frame = frameOf(entry.frame.id)
      expect(entry.html).toBe(frame.html)
      expect(fieldsOf({ ...entry.frame, html: '' } as Frame)).toEqual(fieldsOf(frame))
    }
    expect(frameOf(screen).html).toContain('--brand')
    expectSameState(consumerId, actor, [screen, other])
  })

  it('answers a pull of a library that is gone as the local host does', async () => {
    await store.open('gone-canvas')
    const run = await libraryBothHosts(consumerId, { type: 'pull-library', library: 'gone-canvas', actor: human })
    expect(run.server).toEqual({ update: undefined, refusal: undefined })
    expect(run.outcome).toMatchObject({ type: 'pull-library', updated: [] })
    expect((run.outcome as { refusal?: string }).refusal).toBeUndefined()
  })

  it('checks a library command’s ids as a component command’s', () => {
    for (const ids of [{ seed: 3 }, { frames: ['ok', ''] }, 'x'])
      expect(() =>
        checkLibraryCommand({ type: 'sync-component', component: 'Card', by: 'Ada', library: {}, ids }),
      ).toThrow(InvalidCommandError)
  })
})
