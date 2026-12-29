import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ComponentCommand, ComponentOutcome } from '../shared/componentCommands.ts'
import type { ComponentDef } from '../shared/components.ts'
import { commitActorPropertyEdit } from '../actors/actorPropertyEdit.ts'
import { preparePropertyEdit } from '../shared/componentPropertyCommand.ts'
import { restingHtml as sourceOf } from '../shared/frameRest.ts'
import type { SourceHtml } from '../shared/frameHtml.ts'
import type { CustomFont } from '../shared/fonts.ts'
import type { Actor, Frame } from '../shared/types.ts'
import { frameRowOf, insertFrameRow, type SqlDatabase } from '../actors/actor-db/rows.ts'
import { ActorUsage } from '../actors/actorUsage.ts'
import { ActorComponentStore } from '../actors/actorComponentStore.ts'
import { ActorDefinitions } from '../actors/actorDefinitions.ts'
import { actorDatabase, sqliteUnavailable } from './actorSqlite.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
/* the random bytes and the settings are the test's: they reach no worker */
vi.mock('../server/canvas/frames/frameThread.ts', async (original) =>
  (await import('./support/frameJobsHere.ts')).frameJobsHere(await original()),
)
const FONTS = vi.hoisted((): CustomFont[] => [])
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => FONTS }))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { createComponentFromHtml } = await import('../server/canvas/frames/frameComponents.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { runCanvasWrite } = await import('../server/canvas/canvasWrites.ts')
const { instancesIn } = await import('../server/canvas/components/componentActions.ts')
const { restingHtml } = await import('../server/canvas/frames/frameRest.ts')
const { dryRunSettingsFor } = await import('../server/canvas/actor/actorDryRun.ts')
const { normalizeFrameFields } = await import('../shared/frameFields.ts')
const { canvasPages } = await import('../shared/pages.ts')
const { ComponentError, checkComponentCommand, runComponentCommand } = await import('../shared/componentCommands.ts')
const { InvalidCommandError } = await import('../shared/frameCommands.ts')
const { checkDryRun } = await import('../actors/actorCommandStore.ts')

/* The component commands of the canvas write entry, run twice from the same state: by the
   server's local host (its actions over shared/componentCommands.ts, as every component write
   runs today) and by a canvas actor's dry run (the same commands over
   actors/actorComponentStore.ts, on a SQLite with the actor's schema holding what the server would
   have saved there), rolled back as `CanvasActor.dryRun` rolls it back. Both must save the same
   definitions with the same revisions, write the same frames (fields, the HTML memory holds and
   the form it is stored in), say the same about them, add the same page, answer the same and
   refuse alike; and the dry run must leave the actor's rows and the definitions it holds as they
   were. No canvas here takes a component up from a library: the commands say so
   (`libraryChecked`), but for the one that asks what the actor answers without it.
   tests/actorPreparedWrite.test.ts runs a component dry run inside a real actor. */

if (sqliteUnavailable) console.warn(`[skipped] ${sqliteUnavailable}`)

const human: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }

const canvas = store.createCanvas('component command parity', 'ada')
const defs = (canvasId = canvas.id) => store.getComponents(canvasId)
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

let clock = 1_960_000_000_000

function fieldsOf(frame: Frame) {
  const { html: _html, rendered: _rendered, ...fields } = frame
  return normalizeFrameFields(fields)
}

interface Run {
  /** what the dry run came to, or the refusal it threw */
  actor: ComponentOutcome | InstanceType<typeof ComponentError>
  store: ActorComponentStore
  server: unknown
  /** each frame's row as the dry run left it, before the rollback */
  rows: Map<string, { html: string; updatedAt: number }>
  /** the server's frames before the command, by version, and its pages */
  versions: Map<string, number>
  pagesBefore: string[]
}

/**
 * The same command on both hosts, at the same moment and with the same ids: the actor's dry run
 * on the canvas as it is now (and what it wrote to the rows before it is rolled back), then the
 * server's write. Both are given one seed, which the server's entry would otherwise mint, so the
 * element ids and part keys they mint are the same ones, compared as they are.
 */
async function bothHosts(
  given: ComponentCommand,
  forServerGiven: Extract<Parameters<typeof runCanvasWrite>[1], { type: ComponentCommand['type'] }>,
  canvasId = canvas.id,
): Promise<Run> {
  await propagation.whenIdle()
  clock += 1000
  const seed = `seed-${clock}`
  const command = { ...given, ids: { ...given.ids, seed } }
  const forServer = { ...forServerGiven, ids: { ...('ids' in forServerGiven ? forServerGiven.ids : {}), seed } }
  vi.spyOn(Date, 'now').mockReturnValue(clock)
  const db = mirrored(canvasId)
  const definitions = new ActorDefinitions(db)
  const held = definitions.read()
  const before = dump(db)
  const versions = new Map(store.getCanvas(canvasId)!.frames.map((frame) => [frame.id, frame.updatedAt]))
  const pagesBefore = canvasPages(store.getCanvas(canvasId)!).map((page) => page.id)

  db.exec('BEGIN')
  const actorStore = new ActorComponentStore(db, canvasId, dryRunSettingsFor(store.getCanvas(canvasId)!), command, {
    definitions,
  })
  let actor: Run['actor']
  try {
    actor = runComponentCommand(actorStore, command)
  } catch (error) {
    if (!(error instanceof ComponentError)) throw error
    actor = error
  }
  const rows = new Map(
    db
      .exec<{ id: string; html: string; updatedAt: number }>('SELECT id, html, updatedAt FROM frames')
      .map((row) => [row.id, row]),
  )
  db.exec('ROLLBACK')
  /* a dry run: the rows are as they were, and so are the definitions the actor holds */
  expect(dump(db)).toEqual(before)
  const after = definitions.read()
  expect(after.length).toBe(held.length)
  after.forEach((def, at) => expect(def).toBe(held[at]))

  const server = await runCanvasWrite(canvasId, forServer as typeof forServerGiven).catch((error: unknown) => error)
  vi.restoreAllMocks()
  return { actor, store: actorStore, server, rows, versions, pagesBefore }
}

/** The two hosts did the same: the same definitions saved, the same frames written (and only
 *  those), stored the same, the same said of them, the same page added. */
function expectSameWrites(run: Run, canvasId = canvas.id) {
  expect(run.actor).not.toBeInstanceOf(Error)
  expect(run.server).not.toBeInstanceOf(Error)
  /* the definitions it would save, as the server holds them now, revisions and all */
  const ids = run.store.saved.map((def) => def.id)
  expect(plain(run.store.saved)).toEqual(plain(defs(canvasId).filter((def) => ids.includes(def.id))))
  /* the frames it would write are those the server wrote (made, or moved past their version) */
  const changed = store
    .getCanvas(canvasId)!
    .frames.filter((frame) => run.versions.get(frame.id) !== frame.updatedAt)
    .map((frame) => frame.id)
  const wrote = [...run.store.wroteFrames.values()]
  expect(
    wrote
      .filter(({ frame }) => run.versions.get(frame.id) !== frame.updatedAt)
      .map(({ frame }) => frame.id)
      .sort(),
  ).toEqual(changed.sort())
  for (const { frame: fields, html, stored } of wrote) {
    const frame = frameOf(fields.id)
    expect(fields).toEqual(fieldsOf(frame))
    if (html === undefined) continue
    expect(html).toBe(frame.html)
    expect(stored).toBe(restingHtml(frame.html, defs(canvasId)))
    expect(run.rows.get(fields.id)).toMatchObject({ html: stored, updatedAt: frame.updatedAt })
    /* what the write had to say; a frame only stored again was not written, and says nothing new */
    if (run.versions.get(fields.id) !== fields.updatedAt)
      expect(plain(run.store.issuesOf(fields.id))).toEqual(plain(actions.peekComponentIssues(fields.id)))
  }
  /* a page it adds is the server's new page */
  const pages = canvasPages(store.getCanvas(canvasId)!).map((page) => page.id)
  expect(run.store.addedPages).toEqual(pages.filter((id) => !run.pagesBefore.includes(id)))
}

const page = (body: string, css = '') =>
  `<!doctype html><html><head><style>${css}</style></head><body>${body}</body></html>`
const BADGE =
  '<span class="badge"><i class="badge-dot"></i><b class="badge-label" data-doop-prop="label">New</b></span>'
const CARD = '<article class="card"><h3 class="card-title">Plans</h3><p class="card-copy">Pick one</p></article>'
const TILE = '<div class="tile"><h4 class="tile-head">Alpha</h4><p class="tile-body">First of three</p></div>'

describe.skipIf(!!sqliteUnavailable)('a component command run by the server and as a canvas actor’s dry run', () => {
  let screen: string
  let badge: ComponentDef
  const instanceIds = (componentId?: string) =>
    instancesIn(frameOf(screen))
      .filter((instance) => !componentId || instance.component_id === componentId)
      .map((instance) => instance.instance_id)

  beforeAll(async () => {
    actions.createTokens(canvas.id, [{ name: '--space', type: 'spacing', value: '12px' }], human)
    badge = (
      await createComponentFromHtml(
        canvas.id,
        {
          name: 'Badge',
          html: BADGE,
          css: '.badge { padding: var(--space) }',
          props: [{ name: 'tone', type: 'enum', options: ['info', 'warn'] }],
        },
        human,
      )
    ).component
    screen = actions.createFrame(
      canvas.id,
      {
        name: 'Screen',
        html: page(
          `<main><doop-use component="Badge" label="One"></doop-use><doop-use component="Badge" label="Two"></doop-use>${CARD}<section>${TILE}${TILE.replace('Alpha', 'Beta')}</section></main>`,
        ),
      },
      human,
    )!.id
    await propagation.whenIdle()
  })
  afterEach(() => vi.restoreAllMocks())

  it('reads only changed rows, keeps rolled back counts private and rebuilds after a revision gap', () => {
    const db = mirrored(canvas.id)
    const index = new ActorUsage()
    let revision = 3
    const open = (usage = index) =>
      new ActorComponentStore(db, canvas.id, dryRunSettingsFor(canvas), { by: 'Ada' }, { usage: usage.at(revision) })
    const query = (expected: number, read: string[] | 'all') => {
      const host = open()
      const scans = vi.spyOn(host, 'storedText')
      const answer = host.usage(badge.id)
      expect(answer).toEqual(open(new ActorUsage()).usage(badge.id))
      expect(answer.frames.find((frame) => frame.id === screen)?.instances ?? 0).toBe(expected)
      expect(scans.mock.calls.map(([id]) => id)).toEqual(read === 'all' ? host.frameIds() : read)
    }
    const write = (host: ActorComponentStore, body: string) => {
      const html = page(body)
      host.updateFrame(host.frame(screen)!, { html, stored: html })
    }
    const commit = (body: string) => {
      write(open(), body)
      index.committed({ revision: ++revision, frames: [{ id: screen, change: 'updated', htmlChanged: true }] })
    }
    query(2, 'all')
    query(2, [])
    const trial = open()
    expect(() =>
      trial.unit(() => {
        write(trial, '<p>Detached</p>')
        expect(trial.usage(badge.id).frames.some((f) => f.id === screen)).toBe(false)
        throw new Error('rollback')
      }),
    ).toThrow('rollback')
    query(2, [])
    // Every edit below reuses the exact same frame timestamp.
    const use = '<doop-use component="badge"></doop-use>'
    commit(use)
    query(1, [screen])
    commit(`<doop-use component="Other" overrides='{"icon":{"swap":"${badge.id}"}}'></doop-use>`)
    query(1, [screen])
    commit('<doop-use component="Other"></doop-use>')
    query(0, [screen])
    commit(use + `<span data-doop-instance="${badge.id}"></span>`)
    query(2, [screen])
    commit('<p>Detached</p>')
    query(0, [screen])
    write(open(), use)
    revision += 2
    query(1, 'all')
    query(1, [])
  })

  it('resolves cached names against current definitions and keeps duplicate markers independent', () => {
    const index = new ActorUsage()
    const read = vi.fn(
      () =>
        `<span data-doop-instance="${badge.id}"></span><doop-use component="Next"></doop-use><doop-use component="Next"></doop-use>`,
    )
    const lookup = (def: ComponentDef) => index.counts(['f'], [def], badge.id, new Set(), read).get('f')
    expect(lookup(badge)).toBe(1)
    expect(lookup({ ...badge, name: 'Next' })).toBe(3)
    expect(lookup(badge)).toBe(1)
    expect(read).toHaveBeenCalledTimes(1)
    index.committed({ revision: 1, frames: [{ id: 'f', change: 'updated', htmlChanged: false }] })
    expect(lookup(badge)).toBe(1)
    expect(read).toHaveBeenCalledTimes(1)
    index.committed({ revision: 2, frames: [{ id: 'f', change: 'deleted', htmlChanged: false }] })
    read.mockReturnValue('<p>New row</p>')
    expect(lookup(badge)).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('rechecks nesting on warm rows even when the same frame also uses the child directly', () => {
    const index = new ActorUsage()
    const read = vi.fn(() => '<doop-use component="Card"></doop-use><doop-use component="Badge"></doop-use>')
    const count = (template: string) =>
      index
        .counts(['f'], [badge, { ...badge, id: 'ccard', name: 'Card', template }], badge.id, new Set(), read)
        .get('f')
    expect(count('<div>Plain</div>')).toBe(1)
    expect(count('<div><doop-use component="Badge"></doop-use></div>')).toBeNull()
    expect(count('<div>Plain again</div>')).toBe(1)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('prepares the same property edit and refusals from the server and actor snapshots without writing', () => {
    const db = mirrored(canvas.id)
    const before = dump(db)
    const frame = frameOf(screen)
    const [row] = db.exec<{ html: SourceHtml; updatedAt: number }>(
      'SELECT html, updatedAt FROM frames WHERE id = ?',
      screen,
    )
    const ids = { canvasId: canvas.id, frameId: screen }
    const server = { ...ids, source: sourceOf(frame.html, defs()), version: frame.updatedAt, components: defs() }
    const actor = { ...ids, source: row!.html, version: row!.updatedAt, components: new ActorDefinitions(db).read() }
    const edit = {
      ...ids,
      type: 'set-component-property',
      requestId: 'test',
      baseVersion: server.version,
      componentId: badge.id,
      revision: badge.rev,
      instanceId: instanceIds(badge.id)[0],
      property: 'label',
      expected: { kind: 'literal', value: 'One' },
      expectedValue: 'One',
      next: { kind: 'literal', value: 'Subscribe' },
    }
    for (const input of [
      edit,
      { ...edit, expectedValue: 'Old' },
      { ...edit, baseVersion: 0 },
      { ...edit, binding: 'forged' },
    ]) {
      expect(preparePropertyEdit(actor, input)).toEqual(preparePropertyEdit(server, input))
    }
    expect(preparePropertyEdit(actor, edit)).toMatchObject({
      kind: 'ready',
      source: server.source.replace('label="One"', 'label="Subscribe"'),
    })
    expect(dump(db)).toEqual(before)
    expect(sourceOf(frameOf(screen).html, defs())).toBe(server.source)
  })

  it('rolls back a failed property write, then recognizes a retry through a fresh actor adapter', async () => {
    const db = mirrored(canvas.id)
    const host = () => ({
      ...db,
      async transaction<T>(work: () => Promise<T>) {
        db.exec('BEGIN')
        try {
          const answer = await work()
          db.exec('COMMIT')
          return answer
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      },
    })
    const version = frameOf(screen).updatedAt
    const edit = {
      type: 'set-component-property',
      requestId: 'actor:' + Date.now() + ':my-edit',
      canvasId: canvas.id,
      frameId: screen,
      baseVersion: version,
      componentId: badge.id,
      revision: badge.rev,
      instanceId: instanceIds(badge.id)[0],
      property: 'label',
      expected: { kind: 'literal', value: 'One' },
      expectedValue: 'One',
      next: { kind: 'literal', value: 'Subscribe' },
    }
    db.exec('UPDATE frames SET html = ? || html, updatedAt = ? WHERE id = ?', '<!-- newer -->', version + 1, screen)
    let writes = 0
    const save = (input = edit) =>
      commitActorPropertyEdit(host(), canvas.id, 'ada', input, async (patch) => {
        writes++
        expect(patch.baseVersion).toBe(version + 1)
        expect(patch.source).toContain('<!-- newer -->')
        db.exec('UPDATE frames SET html = ?, updatedAt = ? WHERE id = ?', patch.source, version + 2, screen)
        return version + 2
      })
    const before = dump(db)
    db.exec(
      "CREATE TRIGGER reject_receipt BEFORE INSERT ON property_edits BEGIN SELECT RAISE(ABORT, 'disk failure'); END",
    )
    await expect(save()).rejects.toThrow('disk failure')
    expect(dump(db)).toEqual(before)
    expect(db.exec('SELECT * FROM property_edits')).toEqual([])
    db.exec('DROP TRIGGER reject_receipt')
    expect(await save()).toEqual({ kind: 'committed', version: version + 2, changed: true })
    db.exec('UPDATE frames SET updatedAt = ? WHERE id = ?', version + 3, screen)
    expect(await save()).toEqual({ kind: 'repeated', version: version + 2, changed: true })
    expect(await save({ ...edit, next: { kind: 'literal', value: 'other' } })).toMatchObject({ kind: 'conflict' })
    expect(await save({ ...edit, requestId: edit.requestId + '-other' })).toMatchObject({ kind: 'conflict' })
    expect(writes).toBe(2)
    expect(db.exec('SELECT * FROM property_edits')).toHaveLength(1)
  })

  it('makes a component from markup on a canvas with no Components page, under the ids it is given', async () => {
    const bare = store.createCanvas('no components yet', 'ada')
    const ids = { components: ['cfirst0001'], frames: ['mainframe1'], page: 'page-components' }
    const from = { kind: 'html' as const, name: 'Chip', html: '<span class="chip">Hi</span>', css: '.chip{color:red}' }
    const run = await bothHosts(
      { type: 'create-component', from, by: human.name, ids, libraryChecked: true },
      { type: 'create-component', from, actor: human, ids },
      bare.id,
    )
    expectSameWrites(run, bare.id)
    expect(run.store.addedPages).toEqual(['page-components'])
    const made = defs(bare.id)[0]!
    expect(made).toMatchObject({ id: 'cfirst0001', mainFrameId: 'mainframe1' })
    expect(run.actor).toMatchObject({ type: 'create-component', created: { component: plain(made) } })
  })

  it('makes a component from markup, inferring its props and saying which CSS it did not keep', async () => {
    const ids = { components: ['ccard00001'], frames: ['cardmain01'] }
    const from = {
      kind: 'html' as const,
      name: 'Card',
      html: CARD,
      css: '.card { padding: var(--space) } .nothing-here { color: red }',
    }
    const run = await bothHosts(
      { type: 'create-component', from, by: human.name, ids, libraryChecked: true },
      { type: 'create-component', from, actor: human, ids },
    )
    expectSameWrites(run)
    const server = run.server as { component: ComponentDef; inferred: string[] }
    expect(run.actor).toMatchObject({ created: { component: plain(server.component), inferred: server.inferred } })
    expect(server.inferred.length).toBeGreaterThan(0)
    expect(run.store.issuesOf('cardmain01').map((issue) => issue.code)).toContain('css_not_kept')
  })

  it('refuses a name the canvas has, as the server does', async () => {
    const from = { kind: 'html' as const, name: 'badge', html: '<i>x</i>' }
    const run = await bothHosts(
      { type: 'create-component', from, by: human.name, libraryChecked: true },
      { type: 'create-component', from, actor: human },
    )
    expect(run.server).toBeInstanceOf(ComponentError)
    expect(run.actor).toBeInstanceOf(ComponentError)
    expect((run.actor as Error).message).toBe((run.server as Error).message)
  })

  it('makes a component from an element in a frame, and links no other element', async () => {
    const element = 'body:nth-of-type(1) > main:nth-of-type(1) > section:nth-of-type(1) > div:nth-of-type(1)'
    const ids = { components: ['ctile00001'] }
    const from = { kind: 'element' as const, name: 'Tile', frameId: screen, element }
    const run = await bothHosts(
      { type: 'create-component', from, by: human.name, ids, libraryChecked: true },
      { type: 'create-component', from, actor: human, ids },
    )
    expectSameWrites(run)
    expect(run.actor).toMatchObject({
      type: 'create-component',
      created: { component: plain((run.server as { component: ComponentDef }).component) },
    })
    expect(frameOf(screen).html).toContain('data-doop-component="ctile00001"')
    expect(frameOf(screen).html).not.toContain('data-doop-instance="ctile00001"')
  })

  it('mints the same ids from an element of a frame holding an instance of a component nesting another', async () => {
    /* the actor renders that frame from storage within the command, the nested instance with
       it; the server reads it from memory. A read must draw nothing from the command's id
       stream, or every part key and id the command mints after it moves along */
    const nesting = store.createCanvas('nesting', 'ada')
    await createComponentFromHtml(nesting.id, { name: 'Button', html: '<button class="btn">Go</button>' }, human)
    await createComponentFromHtml(
      nesting.id,
      { name: 'Card', html: '<article class="card"><h3>Plans</h3><doop-use component="Button"></doop-use></article>' },
      human,
    )
    const frameId = actions.createFrame(
      nesting.id,
      {
        name: 'Screen',
        html: page(
          '<main><doop-use component="Card"></doop-use><section class="row"><h2>Hi</h2><p>x</p></section></main>',
        ),
      },
      human,
    )!.id
    const ids = { components: ['crow000001'] }
    const from = { kind: 'element' as const, name: 'Row', frameId, element: 'body > main > section' }
    const run = await bothHosts(
      { type: 'create-component', from, by: human.name, ids, libraryChecked: true },
      { type: 'create-component', from, actor: human, ids },
      nesting.id,
    )
    expectSameWrites(run, nesting.id)
    expect(run.actor).toMatchObject({
      created: { component: plain((run.server as { component: ComponentDef }).component) },
    })
  })

  it('makes several components, each its own unit: one nesting nothing is refused and leaves nothing', async () => {
    const entries = [
      { name: 'Pill', html: '<span class="pill">On</span>' },
      { name: 'Broken', html: '<div class="broken"><doop-use component="Nowhere"></doop-use></div>' },
      { name: 'Row', html: '<div class="row"><doop-use component="Pill"></doop-use><b>x</b></div>' },
    ]
    const ids = {
      components: ['cpill00001', 'cbroken001', 'crow000001'],
      frames: ['pillmain01', 'brokenmain', 'rowmain001'],
    }
    const run = await bothHosts(
      { type: 'create-components', entries, by: human.name, ids, libraryChecked: true },
      { type: 'create-components', entries, actor: human, ids },
    )
    expectSameWrites(run)
    const server = run.server as { ok: boolean; name?: string; error?: string; component?: ComponentDef }[]
    expect(server.map((entry) => entry.ok)).toEqual([true, false, true])
    const actor = run.actor as Extract<ComponentOutcome, { type: 'create-components' }>
    expect(
      actor.entries.map((entry) =>
        entry.ok ? { ok: true, id: entry.component.id } : { ok: false, error: entry.error },
      ),
    ).toEqual(
      server.map((entry) => (entry.ok ? { ok: true, id: entry.component!.id } : { ok: false, error: entry.error })),
    )
    /* the refused entry's definition and main are not in the rows, as they are not on the server */
    expect(run.rows.has('brokenmain')).toBe(false)
    expect(store.getFrame('brokenmain')).toBeUndefined()
  })

  it('changes a component by find and replace, and answers the impact and how it reaches the instances', async () => {
    const input = { find: 'class="badge-dot"', replace: 'class="badge-dot round"' }
    const run = await bothHosts(
      { type: 'update-component', component: 'Badge', input, by: human.name, libraryChecked: true },
      { type: 'update-component', component: 'Badge', input, actor: human },
    )
    expectSameWrites(run)
    const server = run.server as { component: ComponentDef; impact: unknown; propagation: unknown }
    expect(run.actor).toMatchObject({
      type: 'update-component',
      result: { component: plain(server.component), impact: server.impact, propagation: server.propagation },
    })
    expect(server.component.rev).toBe(badge.rev + 1)
  })

  it('carries a binding a rewrite left out, and says so, as the server does', async () => {
    const input = {
      html: '<span class="badge"><i class="badge-dot"></i><b class="badge-label">New</b><em class="badge-new">!</em></span>',
    }
    const run = await bothHosts(
      { type: 'update-component', component: 'Badge', input, by: human.name, libraryChecked: true },
      { type: 'update-component', component: 'Badge', input, actor: human },
    )
    expectSameWrites(run)
    const server = run.server as { component: ComponentDef }
    expect(server.component.props.map((prop) => prop.name)).toContain('label')
    expect(run.store.issuesOf(badge.mainFrameId!).map((issue) => issue.code)).toContain('binding_carried')
  })

  it('changes props (a revision, then the main within it), renames it and its main frame', async () => {
    const input = {
      name: 'Badge pill',
      props: [{ name: 'tone', type: 'enum' as const, options: ['info', 'warn', 'error'] }],
      css: '.badge { padding: var(--space); border-radius: 99px } .badge .gone { color: red }',
    }
    const run = await bothHosts(
      { type: 'update-component', component: 'Badge', input, by: human.name, libraryChecked: true },
      { type: 'update-component', component: 'Badge', input, actor: human },
    )
    expectSameWrites(run)
    const server = run.server as { component: ComponentDef; impact: unknown; propagation: unknown }
    expect(run.actor).toMatchObject({
      result: { component: plain(server.component), impact: server.impact, propagation: server.propagation },
    })
    expect(frameOf(badge.mainFrameId!).name).toBe('Badge pill')
    expect(run.store.queued.has(badge.id)).toBe(true)
  })

  it('puts a component back to an earlier revision, as a new one', async () => {
    const rev = defs().find((def) => def.id === badge.id)!.history[0]!.rev
    const run = await bothHosts(
      { type: 'restore-component-version', component: badge.id, rev, by: human.name, libraryChecked: true },
      { type: 'restore-component-version', component: badge.id, rev, actor: human },
    )
    expectSameWrites(run)
    expect(run.actor).toMatchObject({
      type: 'update-component',
      result: { component: plain((run.server as { component: ComponentDef }).component) },
    })
  })

  it('rejects repeated targets before any write and accepts one combined entry on both writers', async () => {
    await propagation.whenIdle()
    const instanceId = instanceIds(badge.id)[0]!
    const before = frameOf(screen).html
    const run = (changes: { instanceId: string; props: Record<string, string> }[]) =>
      bothHosts(
        { type: 'change-instances', frameId: screen, changes, by: human.name, libraryChecked: true },
        { type: 'change-instances', frameId: screen, changes, actor: human },
      )
    const refused = await run([
      { instanceId, props: { label: 'Pin' } },
      { instanceId, props: { tone: 'warn' } },
    ])
    expect(refused.server).toBeInstanceOf(ComponentError)
    expect((refused.server as Error).message).toContain('one entry')
    expect((refused.actor as Error).message).toBe((refused.server as Error).message)
    expect(refused.store.wroteFrames.size).toBe(0)
    expect(frameOf(screen).html).toBe(before)
    expect(frameOf(screen).updatedAt).toBe(refused.versions.get(screen))

    const combined = await run([{ instanceId, props: { label: 'Pin', tone: 'warn' } }])
    expectSameWrites(combined)
    expect(instancesIn(frameOf(screen)).find((i) => i.instance_id === instanceId)?.props).toEqual({
      label: 'Pin',
      tone: 'warn',
    })
  })

  it('preserves explicit defaults until the legacy reset command on both writers', async () => {
    const local = store.createCanvas('default assignments', 'ada')
    const def = (
      await createComponentFromHtml(
        local.id,
        {
          name: 'PinBadge',
          html: BADGE,
          props: [{ name: 'tone', type: 'enum', options: ['info', 'warn'], default: 'info' }],
        },
        human,
      )
    ).component
    const frameId = actions.createFrame(
      local.id,
      { name: 'Pins', html: page('<doop-use component="PinBadge" id="pin123"></doop-use>') },
      human,
    )!.id
    const run = async (props: Record<string, string>) => {
      const changes = [{ instanceId: 'pin123', props }]
      const result = await bothHosts(
        { type: 'change-instances', frameId, changes, by: human.name, libraryChecked: true },
        { type: 'change-instances', frameId, changes, actor: human },
        local.id,
      )
      expectSameWrites(result, local.id)
      return result.rows.get(frameId)!.html
    }
    expect(await run({ label: 'New', tone: 'info' })).toContain('label="New" tone="info"')
    expect(await run({ tone: 'warn' })).toContain('label="New" tone="warn"')
    const updated = await bothHosts(
      {
        type: 'update-component',
        component: def.id,
        input: { html: BADGE.replace('New', 'Subscribe') },
        by: human.name,
        libraryChecked: true,
      },
      { type: 'update-component', component: def.id, input: { html: BADGE.replace('New', 'Subscribe') }, actor: human },
      local.id,
    )
    expectSameWrites(updated, local.id)
    await propagation.whenIdle()
    expect(frameOf(frameId).html).toContain('>New</b>')
    expect(await run({ label: '' })).not.toContain('label=')
    expect(frameOf(frameId).html).toContain('>Subscribe</b>')
  })

  it('places an instance, and changes instances in one write', async () => {
    const input = { frameId: screen, component: badge.id, props: { label: 'Three', tone: 'warn' } }
    const placed = await bothHosts(
      { type: 'insert-instance', input, by: human.name, libraryChecked: true },
      { type: 'insert-instance', input, actor: human },
    )
    expectSameWrites(placed)
    const instanceId = (placed.server as { instanceId: string }).instanceId
    expect(instanceId).toBeTruthy()
    expect(placed.actor).toMatchObject({ type: 'insert-instance', instanceId })

    const changes = [
      { instanceId, props: { label: 'Changed' } },
      { instanceId: instanceIds(badge.id)[0]!, detach: true },
      { instanceId: 'nosuchone' },
    ]
    const changed = await bothHosts(
      { type: 'change-instances', frameId: screen, changes, by: human.name, libraryChecked: true },
      { type: 'change-instances', frameId: screen, changes, actor: human },
    )
    expectSameWrites(changed)
    expect(changed.actor).toMatchObject({ type: 'change-instances', missing: ['nosuchone'] })
    expect((changed.server as { missing: string[] }).missing).toEqual(['nosuchone'])
  })

  it('refuses a value an enum prop does not have', async () => {
    const input = { frameId: screen, component: badge.id, props: { tone: 'loud' } }
    const placed = await bothHosts(
      { type: 'insert-instance', input, by: human.name, libraryChecked: true },
      { type: 'insert-instance', input, actor: human },
    )
    /* the server writes it and reports the prop when the frame is prepared; both alike */
    if (placed.server instanceof Error) {
      expect(placed.actor).toBeInstanceOf(ComponentError)
      expect((placed.actor as Error).message).toBe(placed.server.message)
    } else expectSameWrites(placed)
  })

  it('deletes a component, storing the frames using it again with its instances written out', async () => {
    const run = await bothHosts(
      { type: 'delete-component', component: badge.id, by: human.name, libraryChecked: true },
      { type: 'delete-component', component: badge.id, actor: human },
    )
    expectSameWrites(run)
    expect(run.actor).toMatchObject({ type: 'delete-component', result: run.server })
    /* no frame is written, but the screen's row is stored again: what the server's save keeps */
    const row = run.rows.get(screen)!
    expect(row.updatedAt).toBe(frameOf(screen).updatedAt)
    expect(row.html).toBe(restingHtml(frameOf(screen).html, defs()))
    expect(row.html).not.toContain(`component="${badge.id}"`)
  })

  it('stores again every frame a deleted component is in, one only in what an override puts there too', async () => {
    const own = store.createCanvas('put in', 'ada')
    const make = async (name: string, html: string) =>
      (await createComponentFromHtml(own.id, { name, html }, human)).component
    const star = await make('Star', '<b class="star">*</b>')
    await make('Panel', '<section class="panel"><div data-doop-slot="body">Empty</div></section>')
    await make('Shell', '<main class="shell"><h2>Title</h2><doop-use component="Panel"></doop-use></main>')
    const frameId = actions.createFrame(
      own.id,
      { name: 'Screen', html: page('<doop-use component="Shell" id="shell1"></doop-use>') },
      human,
    )!.id
    /* a Star in the slot of the Panel that Shell brings: in the frame's text it is only in Shell's overrides */
    const filled = frameOf(frameId).html.replace('Empty', '<doop-use component="Star"></doop-use>')
    actions.updateFrame(frameId, { html: filled }, human)
    expect(restingHtml(frameOf(frameId).html, defs(own.id))).not.toMatch(/<doop-use component="[^"]*"[^>]*><doop-use/)

    const run = await bothHosts(
      { type: 'delete-component', component: star.id, by: human.name, libraryChecked: true },
      { type: 'delete-component', component: star.id, actor: human },
      own.id,
    )
    expectSameWrites(run, own.id)
    expect(run.actor).toMatchObject({ result: run.server })
    expect(run.server).toMatchObject({ frames: 1 })
    expect([...run.store.wroteFrames.keys()]).toContain(frameId)
  })

  it('refuses to change an instance of a deleted component, and to delete it twice', async () => {
    const instanceId = instanceIds(badge.id)[0]!
    const changes = [{ instanceId, props: { label: 'x' } }]
    const changed = await bothHosts(
      { type: 'change-instances', frameId: screen, changes, by: human.name, libraryChecked: true },
      { type: 'change-instances', frameId: screen, changes, actor: human },
    )
    expect(changed.server).toBeInstanceOf(ComponentError)
    expect((changed.actor as Error).message).toBe((changed.server as Error).message)
    const again = await bothHosts(
      { type: 'delete-component', component: badge.id, by: human.name },
      { type: 'delete-component', component: badge.id, actor: human },
    )
    expect((again.actor as Error).message).toBe((again.server as Error).message)
  })

  it('restores a deleted component whose main is still on the canvas', async () => {
    const run = await bothHosts(
      { type: 'restore-component', component: badge.id, by: human.name, libraryChecked: true },
      { type: 'restore-component', component: badge.id, actor: human },
    )
    expectSameWrites(run)
    expect(run.actor).toMatchObject({ type: 'restore-component', result: { main: 'kept' } })
    expect((run.server as { main: string }).main).toBe('kept')
  })

  it('restores a deleted component whose main is gone, writing a new main under the id it is given', async () => {
    await runCanvasWrite(canvas.id, { type: 'delete-component', component: 'Pill', actor: human })
    const pill = defs().find((def) => def.id === 'cpill00001')!
    await runCanvasWrite(canvas.id, { type: 'delete-frame', frameId: pill.mainFrameId!, actor: human })
    const ids = { frames: ['pillagain1'] }
    const run = await bothHosts(
      { type: 'restore-component', component: 'cpill00001', by: human.name, ids, libraryChecked: true },
      { type: 'restore-component', component: 'cpill00001', actor: human, ids },
    )
    expectSameWrites(run)
    expect((run.server as { main: string }).main).toBe('written')
    expect(defs().find((def) => def.id === 'cpill00001')!.mainFrameId).toBe('pillagain1')
  })

  it('writes the same where frames are stored with their blocks', async () => {
    stubEnv('DOOP_LEAN_FRAME_STORAGE', 'false')
    try {
      const ids = { components: ['cflag00001'], frames: ['flagmain01'] }
      const from = {
        kind: 'html' as const,
        name: 'Flag',
        html: '<em class="flag">!</em>',
        css: '.flag { gap: var(--space) }',
      }
      const created = await bothHosts(
        { type: 'create-component', from, by: human.name, ids, libraryChecked: true },
        { type: 'create-component', from, actor: human, ids },
      )
      expectSameWrites(created)
      const input = { frameId: screen, component: 'Flag' }
      const placed = await bothHosts(
        { type: 'insert-instance', input, by: human.name, libraryChecked: true },
        { type: 'insert-instance', input, actor: human },
      )
      expectSameWrites(placed)
      expect(placed.rows.get(screen)!.html).toContain('<doop-use component="cflag00001"')
    } finally {
      unstubAllEnvs()
    }
  })

  it('counts usage from the text frames are stored in, rendering only a frame holding a component that nests it', async () => {
    const many = Array.from(
      { length: 30 },
      (_, n) =>
        actions.createFrame(
          canvas.id,
          { name: `Uses ${n}`, html: page(`<doop-use component="${badge.id}" label="n${n}"></doop-use>`) },
          human,
        )!.id,
    )
    await createComponentFromHtml(
      canvas.id,
      { name: 'Panel', html: `<div class="panel"><doop-use component="${badge.id}" label="In"></doop-use></div>` },
      human,
    )
    const panelled = actions.createFrame(
      canvas.id,
      { name: 'Panelled', html: page('<doop-use component="Panel"></doop-use>') },
      human,
    )!.id
    const input = { html: '<span class="badge">Only</span>' }
    const run = await bothHosts(
      { type: 'update-component', component: badge.id, input, by: human.name, libraryChecked: true },
      { type: 'update-component', component: badge.id, input, actor: human },
    )
    expectSameWrites(run)
    const impact = (run.server as { impact: { instances: number; frames: { id: string }[] } }).impact
    expect(run.actor).toMatchObject({ result: { impact } })
    expect(impact.frames.map((frame) => frame.id)).toEqual(expect.arrayContaining([...many, panelled]))
    expect(run.store.renderedForUsage).toEqual([panelled])
  })

  it('refuses ids a command is given that are taken already, on both hosts, and overwrites nothing', async () => {
    const from = { kind: 'html' as const, name: 'Twin', html: '<b class="twin">2</b>' }
    for (const ids of [{ components: [badge.id] }, { components: ['ctwin00001'], frames: [screen] }]) {
      const run = await bothHosts(
        { type: 'create-component', from, by: human.name, ids, libraryChecked: true },
        { type: 'create-component', from, actor: human, ids },
      )
      expect(run.server).toBeInstanceOf(ComponentError)
      expect(run.actor).toBeInstanceOf(ComponentError)
      expect((run.actor as Error).message).toBe((run.server as Error).message)
      expect((run.server as Error).message).toMatch(/already/)
    }
    expect(frameOf(screen).name).toBe('Screen')
    expect(defs().filter((def) => def.name === 'Twin')).toEqual([])
    /* the server's store never makes a frame over another's id */
    expect(store.createFrame(canvas.id, { id: screen, name: 'Over' }, 'Ada')).toBeUndefined()
  })

  it('refuses a malformed prop as a refusal of the command on both hosts', async () => {
    for (const props of [[{ name: 'size', options: 'sm' }], 'size', [{ type: 'text' }], ['size']]) {
      const from = { kind: 'html' as const, name: 'Sized', html: '<b class="sized">s</b>', props: props as never }
      const run = await bothHosts(
        { type: 'create-component', from, by: human.name, libraryChecked: true },
        { type: 'create-component', from, actor: human },
      )
      expect(run.server).toBeInstanceOf(ComponentError)
      expect(run.actor).toBeInstanceOf(ComponentError)
      expect((run.actor as Error).message).toBe((run.server as Error).message)
    }
  })

  it('refuses to restore a component whose main cannot be read on this canvas, and writes nothing', async () => {
    const card = defs().find((def) => def.id === 'ccard00001')!
    await runCanvasWrite(canvas.id, { type: 'delete-component', component: card.id, actor: human })
    const elsewhere = store.createCanvas('elsewhere', 'ada')
    const away = actions.createFrame(elsewhere.id, { name: 'Away', html: '' }, human)!.id
    store.getFrame(away)!.html = page(`<article data-doop-component="${card.id}">x</article>`)
    const deleted = defs().find((def) => def.id === card.id)!
    store.saveComponent(canvas.id, { ...deleted, mainFrameId: away })
    const before = store.getCanvas(canvas.id)!.frames.map((frame) => [frame.id, frame.updatedAt])
    await expect(
      runCanvasWrite(canvas.id, { type: 'restore-component', component: card.id, actor: human }),
    ).rejects.toThrow(/cannot be read on this canvas/)
    expect(defs().find((def) => def.id === card.id)!.status).toBe('deleted')
    expect(store.getCanvas(canvas.id)!.frames.map((frame) => [frame.id, frame.updatedAt])).toEqual(before)
    expect(frameOf(away).html).toContain('data-doop-component')
  })

  it('answers what it needs where a library may publish a name the canvas lacks', () => {
    const db = mirrored(canvas.id)
    const before = dump(db)
    const command: ComponentCommand = {
      type: 'create-component',
      from: {
        kind: 'html',
        name: 'Nest',
        html: '<div class="nest"><doop-use component="Library Button"></doop-use></div>',
      },
      by: human.name,
    }
    db.exec('BEGIN')
    const actorStore = new ActorComponentStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!), command)
    runComponentCommand(actorStore, command)
    db.exec('ROLLBACK')
    expect([...actorStore.needs]).toEqual(['Library Button'])
    expect(dump(db)).toEqual(before)
    /* told the libraries were looked at, the name is unknown and nothing is needed */
    db.exec('BEGIN')
    const checked = new ActorComponentStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!), {
      ...command,
      libraryChecked: true,
    })
    runComponentCommand(checked, { ...command, libraryChecked: true })
    db.exec('ROLLBACK')
    expect(checked.needs.size).toBe(0)
  })

  it.each([
    ['not an object', null],
    ['no writer', { type: 'delete-component', component: 'x' }],
    ['no component', { type: 'delete-component', by: 'Ada' }],
    ['a source of neither kind', { type: 'create-component', from: { kind: 'svg', name: 'x' }, by: 'Ada' }],
    ['markup without a name', { type: 'create-component', from: { kind: 'html', html: '<p></p>' }, by: 'Ada' }],
    ['entries that are not a list', { type: 'create-components', entries: {}, by: 'Ada' }],
    ['a rev that is not whole', { type: 'restore-component-version', component: 'x', rev: 1.5, by: 'Ada' }],
    ['changes that are not objects', { type: 'change-instances', frameId: 'f', changes: ['x'], by: 'Ada' }],
    ['ids that are not lists', { type: 'delete-component', component: 'x', by: 'Ada', ids: { components: 'c1' } }],
    ['an unknown type', { type: 'make-component', by: 'Ada' }],
  ])('refuses a command of the wrong shape before anything runs: %s', (_why, command) => {
    expect(() => checkComponentCommand(command)).toThrow(InvalidCommandError)
  })

  it('takes the Components page in the settings only when it is one of the pages', () => {
    const settings = dryRunSettingsFor(store.getCanvas(canvas.id)!)
    expect(settings.componentsPage).toBeDefined()
    const command = { type: 'delete-component', component: 'x', by: 'Ada' }
    expect(() => checkDryRun(command, settings)).not.toThrow()
    expect(() => checkDryRun(command, { ...settings, componentsPage: 'elsewhere' })).toThrow(InvalidCommandError)
  })
})
