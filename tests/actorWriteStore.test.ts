import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import type { Actor } from '../shared/types.ts'
import { StorageError, type SqlDatabase } from '../actors/actor-db/rows.ts'
import { ActorDefinitions, RENDERED_FRAMES_CHARS } from '../actors/actorDefinitions.ts'
import { ActorWriteStore, UnrenderableFrameError } from '../actors/actorWriteStore.ts'
import { actorDatabase, sqliteUnavailable, watched } from './actorSqlite.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))
/* the real module, with the one function a store reads a frame through counted */
vi.mock('../shared/frameWake.ts', async (original) => {
  const real = await original<typeof import('../shared/frameWake.ts')>()
  return { ...real, readStored: vi.fn(real.readStored) }
})

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { blankComponent, prepareFrameHtml } = await import('../server/canvas/components/components.ts')
const { storedHtml } = await import('../server/canvas/frames/frameCompose.ts')
const { restingHtml, wakingHtml } = await import('../server/canvas/frames/frameRest.ts')
const { prepareFrameDocument, rederiveFromMains } = await import('../shared/framePipeline.ts')
const { readStored } = await import('../shared/frameWake.ts')
/** How many frames a store rendered while `work` ran. */
const renders = (work: () => void): number => {
  const before = vi.mocked(readStored).mock.calls.length
  work()
  return vi.mocked(readStored).mock.calls.length - before
}

/* The pass that prepares a frame write (shared/framePipeline.ts) runs against whatever
   keeps the canvas. Here the same writes go through it twice: over the server's store, as
   every write does today, and over a canvas actor's store (actors/actorWriteStore.ts) on a
   SQLite with the actor's own schema, holding what the server would have saved there. Both
   must leave the same document, the same stored form, the same issues and the same
   definitions. (The actor's database is `this.db`; this one is Node's, behind the same
   `exec`. tests/actorPreparedWrite.test.ts runs the store inside a real actor.) */

if (sqliteUnavailable) console.warn(`[skipped] ${sqliteUnavailable}`)

const SETTINGS = { leanFrames: true, compactFrames: true }
const human: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }

const canvas = store.createCanvas('write parity', 'ada')
const defs = () => store.getComponents(canvas.id)
const html = (frameId: string) => store.getFrame(frameId)!.html
const frame = (name: string) => actions.createFrame(canvas.id, { name, html: '' }, human)!.id

/** The canvas as its actor would hold it now: definitions and their revisions as rows,
 *  every frame at rest. */
function mirrored(): SqlDatabase {
  const db = actorDatabase()
  for (const def of defs()) {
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
  for (const held of store.getCanvas(canvas.id)!.frames) {
    db.exec(
      'INSERT INTO frames (id, canvasId, name, x, y, width, height, html, createdAt, updatedAt, updatedBy) VALUES (?, ?, ?, 0, 0, 100, 100, ?, 1, 1, ?)',
      held.id,
      canvas.id,
      held.name,
      restingHtml(html(held.id), defs()),
      'Ada',
    )
  }
  return db
}

let clock = 1_800_000_000_000

/** The ids a write mints (part keys, element ids) come from `crypto.getRandomValues`: the
 *  same bytes for the write prepared here and the one prepared there. */
function sameRandomBytes() {
  let seed = clock % 2147483647
  vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
    const bytes = array as unknown as Uint8Array
    for (let at = 0; at < bytes.length; at++) bytes[at] = (seed = (seed * 48271) % 2147483647) & 0xff
    return array
  })
}

/**
 * One write of a frame, prepared over the actor's store and over the server's from the
 * same state at the same moment, held against each other, and then landed on the server so
 * the next write starts from it. Answers the server's result.
 */
function write(frameId: string, incoming: string) {
  vi.spyOn(Date, 'now').mockReturnValue((clock += 1000))
  const db = mirrored()
  const actorStore = new ActorWriteStore(db, canvas.id, SETTINGS)
  const prior = html(frameId)
  /* what the actor holds at rest reads back as the document the server holds */
  expect(actorStore.readHtml(frameId)).toBe(prior)
  expect(actorStore.frameHtml(frameId)).toBe(prior)
  sameRandomBytes()
  const inActor = prepareFrameDocument(actorStore, frameId, incoming, 'Ada', prior)
  const stored = restingHtml(inActor.html, actorStore.components())

  sameRandomBytes()
  const onServer = prepareFrameHtml(canvas, frameId, incoming, 'Ada', prior)
  /* the document the server's write keeps in memory (lean storage's stripping applied, as
     its write applies it) and the form its row is stored in */
  const kept = storedHtml(canvas.id, onServer.html)
  expect(inActor.html).toBe(kept)
  expect(stored).toBe(restingHtml(kept, defs()))
  expect(inActor.issues).toEqual(onServer.issues)
  const ids = (list: readonly ComponentDef[]) => list.map((def) => def.id)
  expect(ids(inActor.changed)).toEqual(ids(onServer.changed))
  expect(ids(inActor.moved)).toEqual(ids(onServer.moved))
  expect(ids(actorStore.saved)).toEqual(ids([...onServer.changed, ...onServer.moved]))
  /* the definitions it holds now, and the ones a fresh read of its SQLite gives */
  expect(byId(actorStore.components())).toEqual(byId(defs()))
  expect(byId(new ActorWriteStore(db, canvas.id, SETTINGS).components())).toEqual(byId(defs()))
  /* and what it would store wakes to the document */
  expect(wakingHtml(stored, defs(), 'test')).toBe(kept)

  vi.restoreAllMocks()
  /* the prepared document, so landing it mints nothing again and opens no second revision */
  actions.updateFrame(frameId, { html: onServer.html }, human)
  /* which, the definitions being saved already, would not tell the other frames either */
  if (onServer.changed.length) actions.queuePropagation(canvas.id, onServer.changed, human, frameId)
  /* what the server holds for the frame after its own write is what the actor prepared */
  expect(html(frameId)).toBe(inActor.html)
  return onServer
}

/** Definitions in one order on both sides: memory lists them as they were made, the actor
 *  by when, and two made in one millisecond have no order between them. */
const byId = (list: readonly ComponentDef[]) => [...list].sort((a, b) => (a.id < b.id ? -1 : 1))

const blank = (name: string) => {
  const def = blankComponent({ name, by: 'Ada' })
  store.saveComponent(canvas.id, def)
  return def.id
}
const page = (body: string, css = '') =>
  `<!doctype html><html><head><style>${css}</style></head><body>${body}</body></html>`
const badgeMain = (id: string, label = 'badge-label') =>
  `<span class="badge" data-doop-component="${id}"><i class="badge-dot"></i><b class="${label}" data-doop-prop="label">New</b></span>`

describe.skipIf(!!sqliteUnavailable)('a frame write prepared over a canvas actor’s store and over the server’s', () => {
  let mains: string
  let screen: string
  let badge: string
  let card: string

  beforeAll(() => {
    mains = frame('Components')
    screen = frame('Screen')
    badge = blank('Badge')
    card = blank('Card')
  })
  afterEach(() => vi.restoreAllMocks())

  it('folds a new main into its component', () => {
    const result = write(mains, page(badgeMain(badge), '.badge { padding: 4px } .badge-dot { width: 6px }'))
    expect(result.changed.map((def) => def.id)).toEqual([badge])
    expect(defs().find((def) => def.id === badge)).toMatchObject({ rev: 1, mainFrameId: mains, history: [] })
    expect(defs().find((def) => def.id === badge)!.css).toContain('padding')
  })

  it('makes a changed main a new revision and keeps the one before', () => {
    write(mains, page(badgeMain(badge, 'badge-label strong'), '.badge { padding: 6px }'))
    const def = defs().find((candidate) => candidate.id === badge)!
    expect(def.rev).toBe(2)
    expect(def.history.map((entry) => entry.rev)).toEqual([1])
  })

  it('writes nested references out, a main that nests one included', () => {
    const cardMain = `<article class="card" data-doop-component="${card}"><h3 data-doop-prop="title">Title</h3><div data-doop-slot="body"><p>Body</p></div><doop-use component="Badge" label="Open"></doop-use></article>`
    write(
      mains,
      page(
        `${badgeMain(badge, 'badge-label strong')}${cardMain}`,
        '.badge { padding: 6px } .card { border: 1px solid }',
      ),
    )
    const result = write(
      screen,
      page(
        '<main><doop-use component="Card" title="One"><p>Slot copy</p><doop-use component="Badge" label="In the slot"></doop-use></doop-use><doop-use component="Badge" label="Alone"></doop-use></main>',
      ),
    )
    expect(result.issues).toEqual([])
    expect(result.html).not.toContain('<doop-use')
    expect(result.html).toContain('In the slot')
  })

  it('merges a save made against an older main through the kept revision', async () => {
    await propagation.whenIdle()
    const stale = html(screen).replace('>Alone<', '>Edited by a client<')
    expect(stale).not.toBe(html(screen))
    /* the main changes under the client holding that document */
    write(
      mains,
      page(
        `${badgeMain(badge, 'badge-label strong wide')}${html(mains).slice(html(mains).indexOf('<article'), html(mains).indexOf('</article>') + 10)}`,
        '.badge { padding: 6px } .card { border: 1px solid }',
      ),
    )
    await propagation.whenIdle()
    const result = write(screen, stale)
    /* the client's edit is kept, on the main as it now is */
    expect(result.html).toContain('Edited by a client')
    expect(result.html).toContain('badge-label strong wide')
    expect(result.html).not.toContain('class="badge-label strong"')
  })

  it('takes a copy of a main that lives in another frame for an instance', () => {
    const other = frame('Elsewhere')
    const result = write(other, page(`<main>${badgeMain(badge, 'badge-label strong wide')}</main>`))
    expect(result.changed).toEqual([])
    expect(result.html).toContain(`data-doop-instance="${badge}"`)
    expect(result.html).not.toContain('data-doop-component=')
    expect(defs().find((def) => def.id === badge)!.mainFrameId).toBe(mains)
  })

  it('reports a component the canvas does not have the same way', () => {
    const result = write(
      frame('Unknown'),
      page('<main><doop-use component="Nowhere" label="x"></doop-use><p>Kept</p></main>'),
    )
    expect(result.issues.map((issue) => issue.code)).toEqual(['unknown_component'])
  })

  it('lets go of a main a frame no longer holds', () => {
    const result = write(mains, page(badgeMain(badge, 'badge-label strong wide'), '.badge { padding: 6px }'))
    expect(result.moved.map((def) => def.id)).toEqual([card])
    expect(defs().find((def) => def.id === card)!.mainFrameId).toBeNull()
  })

  it('finds a main that stands inside what a stored reference carries, as the server does', () => {
    const panel = blank('Panel')
    const chip = blank('Chip')
    const panelMain = `<section class="panel" data-doop-component="${panel}"><div class="panel-inner"><p>Static</p></div></section>`
    write(mains, html(mains).replace('</body>', `${panelMain}</body>`))
    const holder = frame('Holder')
    write(holder, page('<main><doop-use component="Panel"></doop-use></main>'))
    /* a client rewrites what the instance holds, and what it puts there is Chip's main */
    const chipMain = `<i class="chip" data-doop-component="${chip}">c</i>`
    const rewritten = html(holder).replace(/<p[^>]*>Static<\/p>/, chipMain)
    expect(rewritten).not.toBe(html(holder))
    write(holder, rewritten)
    expect(defs().find((def) => def.id === chip)!.mainFrameId).toBe(holder)

    /* at rest the instance is a reference and the main is inside its overrides: the marker
       is there only as JSON inside an attribute, its quotes escaped twice over */
    const atRest = restingHtml(html(holder), defs())
    expect(atRest).toContain('<doop-use')
    expect(atRest).not.toContain(`data-doop-component="${chip}"`)
    expect(atRest).toContain(`data-doop-component=\\&quot;${chip}\\&quot;`)
    expect(html(holder)).toContain(`data-doop-component="${chip}"`)
    expect(new ActorWriteStore(mirrored(), canvas.id, SETTINGS).frameHoldsMain(holder, chip)).toBe(true)
    expect(new ActorWriteStore(mirrored(), canvas.id, SETTINGS).frameHoldsMain(holder, badge)).toBe(false)

    /* so a copy of that main pasted into another frame is an instance on both sides */
    const result = write(frame('Pasted'), page(`<main>${chipMain}</main>`))
    expect(result.changed).toEqual([])
    expect(result.html).toContain(`data-doop-instance="${chip}"`)
    expect(defs().find((def) => def.id === chip)!.mainFrameId).toBe(holder)
  })

  it('does not find a main in the slot of a reference that does not render, as the server does not', () => {
    const tag = blank('Tag')
    const tagMain = `<i class="tag" data-doop-component="${tag}">t</i>`
    const lost = frame('Lost')
    /* stored: a reference to a component the canvas does not have, with Tag's main in its slot */
    const stored = `<main><doop-use component="cgone00000" id="abc123">${tagMain}</doop-use></main>`
    /* the server holds that frame as it reads it: the reference a placeholder */
    actions.updateFrame(lost, { html: wakingHtml(stored, defs(), 'test') }, human)
    store.saveComponent(canvas.id, { ...defs().find((def) => def.id === tag)!, mainFrameId: lost })
    expect(html(lost)).toContain('data-doop-lost-use')
    expect(html(lost)).not.toContain(`data-doop-component="${tag}"`)
    /* while what is stored has the main's marker as written, in the reference's slot */
    expect(restingHtml(html(lost), defs())).toContain(`data-doop-component="${tag}"`)
    expect(new ActorWriteStore(mirrored(), canvas.id, SETTINGS).frameHoldsMain(lost, tag)).toBe(false)

    /* so Tag's main is nowhere to be found, and one written to another frame is the main */
    const result = write(frame('Claims'), page(`<main>${tagMain}</main>`))
    expect(result.changed.map((def) => def.id)).toEqual([tag])
    expect(result.html).toContain(`data-doop-component="${tag}"`)
  })

  it('finds a main in a frame that also holds a reference it cannot render, as the server does', () => {
    const solo = blank('Solo')
    const soloMain = `<i class="solo" data-doop-component="${solo}">s</i>`
    const home = frame('Home')
    write(home, page(`<main>${soloMain}</main>`))
    expect(defs().find((def) => def.id === solo)!.mainFrameId).toBe(home)
    /* the server holds the frame as it reads it: the main, and a placeholder for the lost reference */
    const placeholder = wakingHtml('<doop-use component="cgone00000" id="abc999"></doop-use>', defs(), 'test')
    actions.updateFrame(home, { html: html(home).replace('</main>', `${placeholder}</main>`) }, human)
    expect(html(home)).toContain('data-doop-lost-use')
    expect(defs().find((def) => def.id === solo)!.mainFrameId).toBe(home)
    expect(restingHtml(html(home), defs())).toContain('<doop-use component="cgone00000"')
    /* a copy of the main pasted elsewhere is an instance on both sides: the frame is looked
       into as it is shown, and one reference that cannot render does not stop that */
    const result = write(frame('Copy'), page(`<main>${soloMain}</main>`))
    expect(result.changed).toEqual([])
    expect(result.html).toContain(`data-doop-instance="${solo}"`)
    expect(defs().find((def) => def.id === solo)!.mainFrameId).toBe(home)
  })
})

describe.skipIf(!!sqliteUnavailable)('a canvas actor’s write store', () => {
  const definition = (history: number): ComponentDef => ({
    ...blankComponent({ id: 'cabcdefghi', name: 'Kept', by: 'Ada' }),
    template: '<b>now</b>',
    rev: history + 1,
    history: Array.from({ length: history }, (_, at) => ({
      rev: at + 1,
      template: `<b>${at + 1}</b>`,
      rawCss: '',
      head: [],
      props: [],
      savedAt: at,
      savedBy: 'Ada',
    })),
  })

  it('keeps a definition and its newest revisions as rows, and reads them back', () => {
    const db = actorDatabase()
    const first = new ActorWriteStore(db, 'canvas', SETTINGS)
    expect(first.components()).toEqual([])
    const def = definition(20)
    first.saveComponent(def)
    expect(first.saved).toEqual([def])
    /* saved again with one more earlier state: the oldest kept revision goes */
    const next = { ...def, rev: 22, history: [...def.history.slice(1), { ...def.history[19]!, rev: 21 }] }
    first.saveComponent(next)
    expect(first.saved).toEqual([next])
    expect(first.components()).toEqual([next])
    expect(db.exec<{ rev: number }>('SELECT rev FROM component_revisions ORDER BY rev').map((row) => row.rev)).toEqual(
      Array.from({ length: 20 }, (_, at) => at + 2),
    )
    expect(new ActorWriteStore(db, 'canvas', SETTINGS).components()).toEqual([next])
  })

  it('writes only the revision a save adds, and prunes only then', () => {
    const { db, asked, count } = watched(actorDatabase())
    const store = new ActorWriteStore(db, 'canvas', SETTINGS)
    const def = definition(20)
    store.saveComponent(def)
    const added = () => count('insert into "component_revisions"')
    const pruned = () => count('delete from "component_revisions"')
    expect([added(), pruned()]).toEqual([1, 1])
    /* saved again as it is (a main coming back unchanged): no revision is written again */
    store.saveComponent({ ...def, updatedAt: def.updatedAt + 1 })
    expect([added(), pruned()]).toEqual([1, 1])
    /* one more earlier state: that one row, and the oldest goes */
    const next = { ...def, rev: 22, history: [...def.history.slice(1), { ...def.history[19]!, rev: 21 }] }
    store.saveComponent(next)
    expect([added(), pruned()]).toEqual([2, 2])
    const insert = asked.filter((sql) => sql.includes('insert into "component_revisions"')).at(-1)!
    expect(insert.match(/\(\?, \?, \?\)/g)).toHaveLength(1)
    expect(db.exec<{ rev: number }>('SELECT rev FROM component_revisions ORDER BY rev').map((row) => row.rev)).toEqual(
      Array.from({ length: 20 }, (_, at) => at + 2),
    )
  })

  it('renders a frame again only when a definition it was rendered from is saved', () => {
    const base = actorDatabase()
    const first = new ActorWriteStore(base, 'canvas', SETTINGS)
    first.saveComponent(definition(2))
    first.saveComponent({ ...definition(0), id: 'cother0000', name: 'Other' })
    const behind = '<b data-doop-instance="cabcdefghi" data-doop-rev="1" data-doop-id="abc123">1</b>'
    frameRow(base, 'styled', `<main><style data-doop-component-css="cabcdefghi">b{}</style>${behind}</main>`)
    const store = new ActorWriteStore(base, 'canvas', SETTINGS)
    /* a component's stylesheet block is no main's marker */
    expect(store.frameHoldsMain('styled', 'cabcdefghi')).toBe(false)

    const shown = store.readHtml('styled')!
    expect(shown).toContain('>now<')
    /* a definition the frame was not rendered from changes nothing it shows */
    store.saveComponent({
      ...store.components().find((def) => def.id === 'cother0000')!,
      template: '<i>other</i>',
      rev: 2,
    })
    expect(store.readHtml('styled')).toBe(shown)
    /* the one it was rendered from does */
    const used = store.components().find((def) => def.id === 'cabcdefghi')!
    store.saveComponent({ ...used, template: '<b>newer</b>', rev: used.rev + 1, history: [...used.history] })
    expect(store.readHtml('styled')).toContain('>newer<')
  })

  it('says no without rendering only a frame that does not name the component, and asks the rendered frame otherwise', () => {
    const base = actorDatabase()
    new ActorWriteStore(base, 'canvas', SETTINGS).saveComponent(definition(1))
    const use = '<doop-use component="cabcdefghi" id="abc123"></doop-use>'
    frameRow(base, 'without', '<main><b data-doop-component="cother0000">x</b><p>plain</p></main>')
    frameRow(base, 'named', `<main>${use}<b data-doop-component="cother0000">x</b></main>`)
    frameRow(base, 'plain', `<main>${use}<b data-doop-component="cabcdefghi">now</b></main>`)
    frameRow(
      base,
      'entity',
      `<main><doop-use component="cabcdefghi" id="abc124" title="&lt;b data-doop-component=&quot;cabcdefghi&quot;&gt;"></doop-use></main>`,
    )
    frameRow(
      base,
      'json',
      `<main><doop-use component="cabcdefghi" id="abc125" overrides="{&quot;x&quot;:&quot;&lt;b data-doop-component=\\&quot;cabcdefghi\\&quot;&gt;&quot;}"></doop-use></main>`,
    )
    const store = new ActorWriteStore(base, 'canvas', SETTINGS)
    expect(renders(() => expect(store.frameHoldsMain('without', 'cabcdefghi')).toBe(false))).toBe(0)
    /* the id is there for another reason: that costs the render, and the rendered frame says no */
    expect(renders(() => expect(store.frameHoldsMain('named', 'cabcdefghi')).toBe(false))).toBe(1)
    /* a marker, however it is escaped, carries the id: rendered, and the rendered frame answers */
    expect(renders(() => expect(store.frameHoldsMain('plain', 'cabcdefghi')).toBe(true))).toBe(1)
    expect(renders(() => store.frameHoldsMain('entity', 'cabcdefghi'))).toBe(1)
    expect(renders(() => store.frameHoldsMain('json', 'cabcdefghi'))).toBe(1)
    /* and each once a write */
    expect(renders(() => store.frameHoldsMain('plain', 'cabcdefghi'))).toBe(0)
    expect(renders(() => store.frameHoldsMain('named', 'cabcdefghi'))).toBe(0)
  })

  it('keeps what a write rendered of another frame for the writes after it, while frame and definitions stand', () => {
    const db = actorDatabase()
    new ActorWriteStore(db, 'canvas', SETTINGS).saveComponent(definition(1))
    frameRow(
      db,
      'mains',
      '<main><b data-doop-component="cabcdefghi">now</b><doop-use component="cabcdefghi" id="abc123"></doop-use></main>',
    )
    /* kept with the actor's definitions, which every write is handed */
    const definitions = new ActorDefinitions(db)
    const asking = () =>
      new ActorWriteStore(db, 'canvas', SETTINGS, { definitions }).frameHoldsMain('mains', 'cabcdefghi')
    expect(renders(() => expect(asking()).toBe(true))).toBe(1)
    expect(renders(() => expect(asking()).toBe(true))).toBe(0)
    /* the frame's row moved */
    db.exec('UPDATE frames SET updatedAt = updatedAt + 1 WHERE id = ?', 'mains')
    expect(renders(() => asking())).toBe(1)
    expect(renders(() => asking())).toBe(0)
    /* a definition moved */
    db.exec('UPDATE components SET updatedAt = updatedAt + 1 WHERE id = ?', 'cabcdefghi')
    expect(renders(() => asking())).toBe(1)
    expect(renders(() => asking())).toBe(0)
    /* whoever writes a frame says so */
    definitions.forgetFrames()
    expect(renders(() => asking())).toBe(1)
    /* a write that has saved a definition renders from its own */
    const writing = new ActorWriteStore(db, 'canvas', SETTINGS, { definitions })
    writing.saveComponent({ ...writing.components()[0]!, template: '<b>newer</b>', rev: 2, history: [] })
    expect(renders(() => expect(writing.frameHoldsMain('mains', 'cabcdefghi')).toBe(true))).toBe(1)
  })

  it('reads a frame once a write whatever came of it, and keeps no failed read for the next write', () => {
    const db = actorDatabase()
    /* a definition the engine trips on: the actor keeps what it is handed */
    const broken = { ...definition(0), props: null } as unknown as ComponentDef
    const { history: _history, ...row } = broken
    db.exec(
      'INSERT INTO components (id, rev, updatedAt, def) VALUES (?, ?, ?, ?)',
      broken.id,
      broken.rev,
      broken.updatedAt,
      JSON.stringify(row),
    )
    frameRow(
      db,
      'frame',
      '<main><doop-use component="cabcdefghi" id="abc123"></doop-use><b data-doop-component="cabcdefghi">x</b></main>',
    )
    const definitions = new ActorDefinitions(db)
    const store = new ActorWriteStore(db, 'canvas', SETTINGS, { definitions })
    /* read as placeholders, never as the stored references. Looked into (on the budget such
       frames have) and read as the write's own (on the write's) are two reads, each worked
       out once */
    expect(renders(() => expect(store.frameHoldsMain('frame', 'cabcdefghi')).toBe(true))).toBe(1)
    expect(renders(() => expect(store.frameHoldsMain('frame', 'cabcdefghi')).toBe(true))).toBe(0)
    expect(renders(() => expect(store.readHtml('frame')).toContain('data-doop-lost-use'))).toBe(1)
    expect(renders(() => expect(store.readHtml('frame')).not.toContain('<doop-use'))).toBe(0)
    /* and so is a refusal: the same one, again */
    const refusal = () => {
      try {
        store.frameHtml('frame')
      } catch (error) {
        return error
      }
    }
    expect(renders(() => expect(refusal()).toBeInstanceOf(UnrenderableFrameError))).toBe(0)
    /* the next write does not take it over: a read that failed is made again */
    const next = new ActorWriteStore(db, 'canvas', SETTINGS, { definitions })
    expect(renders(() => next.frameHoldsMain('frame', 'cabcdefghi'))).toBe(1)
  })

  it('tells the next write what the first was told of a frame with a lost reference, and keeps no frame that needed no rendering', () => {
    const db = actorDatabase()
    new ActorWriteStore(db, 'canvas', SETTINGS).saveComponent(definition(1))
    /* the component's main beside a reference to a component the canvas does not have */
    frameRow(
      db,
      'mains',
      '<main><b data-doop-component="cabcdefghi">now</b><doop-use component="cgone00000" id="abc123"></doop-use></main>',
    )
    frameRow(db, 'plain', '<main><b data-doop-component="cabcdefghi">now</b></main>')
    const definitions = new ActorDefinitions(db)
    const refusal = (store: ActorWriteStore) => {
      try {
        store.frameHtml('mains')
      } catch (error) {
        return error
      }
    }
    const first = new ActorWriteStore(db, 'canvas', SETTINGS, { definitions })
    /* looked into as anyone is shown it: the main is there, beside a placeholder */
    expect(renders(() => expect(first.frameHoldsMain('mains', 'cabcdefghi')).toBe(true))).toBe(1)
    const refused = refusal(first)
    expect(refused).toBeInstanceOf(UnrenderableFrameError)
    /* the next write is answered from what was kept, and refuses exactly as the first did */
    const second = new ActorWriteStore(db, 'canvas', SETTINGS, { definitions })
    expect(renders(() => expect(second.frameHoldsMain('mains', 'cabcdefghi')).toBe(true))).toBe(0)
    expect(definitions.renderedFrame('mains', 1)).toMatchObject({ lost: 1 })
    const again = refusal(second)
    expect(again).toBeInstanceOf(UnrenderableFrameError)
    expect((again as Error).message).toBe((refused as Error).message)
    /* a frame with nothing to render is its stored text: answered at once, and not kept */
    expect(renders(() => expect(second.frameHoldsMain('plain', 'cabcdefghi')).toBe(true))).toBe(0)
    expect(definitions.renderedFrame('plain', 1)).toBeUndefined()
  })

  it('fails the write when the storage fails in the middle of a render, and shows no placeholder for it', () => {
    const base = actorDatabase()
    new ActorWriteStore(base, 'canvas', SETTINGS).saveComponent(definition(2))
    frameRow(
      base,
      'behind',
      '<main><b data-doop-instance="cabcdefghi" data-doop-rev="1" data-doop-id="abc123">1</b></main>',
    )
    /* the definitions read; a definition's earlier states, asked for mid-render, do not */
    const { db } = watched(base, (sql) => sql.includes('from "component_revisions"'))
    const store = new ActorWriteStore(db, 'canvas', SETTINGS)
    expect(() => store.readHtml('behind')).toThrow(StorageError)
    expect(() => store.frameHtml('behind')).toThrow(StorageError)
    /* the frame names the component, so asking where its main is renders it too */
    expect(() => store.frameHoldsMain('behind', 'cabcdefghi')).toThrow(StorageError)
    /* a fault of the storage is no outcome of the frame's: it is not kept for the write */
    expect(renders(() => expect(() => store.readHtml('behind')).toThrow(StorageError))).toBe(1)
  })

  it('answers no HTML for a frame the canvas does not have', () => {
    const store = new ActorWriteStore(actorDatabase(), 'canvas', SETTINGS)
    expect(store.frameHtml('nowhere')).toBeUndefined()
    expect(store.readHtml('nowhere')).toBeUndefined()
    expect(store.frameHoldsMain('nowhere', 'cabcdefghi')).toBe(false)
  })

  const frameRow = (db: SqlDatabase, id: string, markup: string) =>
    db.exec(
      'INSERT INTO frames (id, canvasId, name, x, y, width, height, html, createdAt, updatedAt, updatedBy) VALUES (?, ?, ?, 0, 0, 100, 100, ?, 1, 1, ?)',
      id,
      'canvas',
      id,
      markup,
      'Ada',
    )

  it('says where a main is from the frame as a reader is shown it, read and rendered once a write', () => {
    const base = actorDatabase()
    new ActorWriteStore(base, 'canvas', SETTINGS).saveComponent(definition(2))
    frameRow(
      base,
      'mains',
      '<main><b data-doop-component="cabcdefghi">now</b><doop-use component="cabcdefghi" id="abc123"></doop-use></main>',
    )
    const { db, count } = watched(base)
    const store = new ActorWriteStore(db, 'canvas', SETTINGS)
    for (let asked = 0; asked < 5; asked++) {
      expect(store.frameHoldsMain('mains', 'cabcdefghi')).toBe(true)
      expect(store.frameHoldsMain('mains', 'cother0000')).toBe(false)
    }
    expect(count('from "frames"')).toBe(1)
    /* no definition's earlier states were read for it, and the frame is rendered once for both */
    expect(count('"component_revisions"')).toBe(0)
    const rendered = store.frameHtml('mains')
    expect(rendered).not.toContain('<doop-use')
    expect(store.frameHtml('mains')).toBe(rendered)
    expect(count('from "frames"')).toBe(1)
  })

  it('refuses to derive anything from a frame it cannot render whole', () => {
    const db = actorDatabase()
    new ActorWriteStore(db, 'canvas', SETTINGS).saveComponent(definition(1))
    /* a main beside a reference to a component the canvas does not have */
    const stored =
      '<main><b data-doop-component="cabcdefghi">now</b><doop-use component="cgone00000" id="abc123"></doop-use></main>'
    frameRow(db, 'mains', stored)
    const store = new ActorWriteStore(db, 'canvas', SETTINGS)
    expect(() => store.frameHtml('mains')).toThrow(UnrenderableFrameError)
    expect(() => rederiveFromMains(store, 'mains', new Set(['cabcdefghi']), 'Ada')).toThrow(/cannot be rendered whole/)
    expect(store.saved).toEqual([])
    /* a reader is still shown it, the reference as a placeholder, and the main is found */
    expect(store.readHtml('mains')).toContain('data-doop-lost-use')
    expect(store.frameHoldsMain('mains', 'cabcdefghi')).toBe(true)
  })
})

describe.skipIf(!!sqliteUnavailable)('a canvas actor’s definitions', () => {
  const row = (db: SqlDatabase, id: string, createdAt: number, revisions: number) => {
    const def = {
      ...blankComponent({ id, name: id, by: 'Ada' }),
      template: '<b>now</b>',
      rev: revisions + 1,
      createdAt,
    }
    const { history: _history, ...definition } = def
    db.exec(
      'INSERT INTO components (id, rev, updatedAt, def) VALUES (?, ?, ?, ?)',
      id,
      def.rev,
      def.updatedAt,
      JSON.stringify(definition),
    )
    for (let rev = 1; rev <= revisions; rev++)
      db.exec(
        'INSERT INTO component_revisions (componentId, rev, snapshot) VALUES (?, ?, ?)',
        id,
        rev,
        JSON.stringify({
          rev,
          template: `<b>${rev}</b>`,
          rawCss: '',
          head: [],
          props: [],
          savedAt: rev,
          savedBy: 'Ada',
        }),
      )
  }

  it('are the same objects from read to read, in the order they were made, their history read when asked for', () => {
    const base = actorDatabase()
    row(base, 'csecond000', 200, 25)
    row(base, 'cfirst0000', 100, 3)
    const asked: string[] = []
    const definitions = new ActorDefinitions({
      exec: (sql, ...bindings) => {
        asked.push(sql)
        return base.exec(sql, ...bindings)
      },
    })
    const first = definitions.read()
    expect(first.map((def) => def.id)).toEqual(['cfirst0000', 'csecond000'])
    const again = definitions.read()
    expect(again[0]).toBe(first[0])
    expect(again[1]).toBe(first[1])
    /* one read of whole definitions, and none of any revision yet */
    expect(asked.filter((sql) => sql.includes('"def" from "components"')).length).toBe(1)
    expect(asked.filter((sql) => sql.includes('component_revisions')).length).toBe(0)

    /* the newest twenty, oldest first, for the one component asked, once */
    expect(first[1]!.history.map((entry) => entry.rev)).toEqual(Array.from({ length: 20 }, (_, at) => at + 6))
    expect(first[1]!.history).toBe(first[1]!.history)
    expect(asked.filter((sql) => sql.includes('component_revisions')).length).toBe(1)

    /* a definition whose row changed is read again; the other is still the same object */
    base.exec('UPDATE components SET updatedAt = updatedAt + 1 WHERE id = ?', 'cfirst0000')
    const after = definitions.read()
    expect(after[0]).not.toBe(first[0])
    expect(after[1]).toBe(first[1])
    definitions.forget('csecond000')
    expect(definitions.read()[1]).not.toBe(first[1])
  })

  it('give two writes the definition objects the engine’s caches know', () => {
    const db = actorDatabase()
    row(db, 'cfirst0000', 100, 0)
    const definitions = new ActorDefinitions(db)
    const one = new ActorWriteStore(db, 'canvas', SETTINGS, { definitions })
    const two = new ActorWriteStore(db, 'canvas', SETTINGS, { definitions })
    expect(two.components()[0]).toBe(one.components()[0])
    /* and a write's saves stay its own until whoever commits it keeps them */
    one.saveComponent({ ...one.components()[0]!, history: [], rev: 2 })
    expect(two.components()[0]!.rev).toBe(1)
  })

  it('keep rendered frames up to a size, the least lately used going first, and none past a change', () => {
    const db = actorDatabase()
    row(db, 'cfirst0000', 100, 0)
    const definitions = new ActorDefinitions(db)
    definitions.read()
    const at = definitions.revision()
    /* three frames of which two fit */
    const third = Math.ceil(RENDERED_FRAMES_CHARS / 2.5)
    const html = (letter: string) => letter.repeat(third)
    const read = (letter: string) => ({ html: html(letter) })
    definitions.keepRenderedFrame('a', 1, read('a'), at)
    definitions.keepRenderedFrame('b', 1, read('b'), at)
    /* `a` is used, so `b` is the one that goes when `c` comes */
    expect(definitions.renderedFrame('a', 1)).toEqual(read('a'))
    definitions.keepRenderedFrame('c', 1, read('c'), at)
    expect(definitions.renderedFrame('b', 1)).toBeUndefined()
    expect(definitions.renderedFrame('a', 1)).toEqual(read('a'))
    expect(definitions.renderedFrame('c', 1)).toEqual(read('c'))
    /* a frame's row at another version is not the one kept, and one frame too large is not kept at all */
    expect(definitions.renderedFrame('a', 2)).toBeUndefined()
    definitions.keepRenderedFrame('huge', 1, { html: 'h'.repeat(RENDERED_FRAMES_CHARS + 1) }, at)
    expect(definitions.renderedFrame('huge', 1)).toBeUndefined()
    /* what a read said of the frame is kept with it; a read that failed is not kept */
    definitions.keepRenderedFrame('lossy', 1, { html: 'x', lost: 2 }, at)
    expect(definitions.renderedFrame('lossy', 1)).toEqual({ html: 'x', lost: 2 })
    definitions.keepRenderedFrame('failed', 1, { html: 'x', failure: 'boom' }, at)
    expect(definitions.renderedFrame('failed', 1)).toBeUndefined()
    /* rendered from definitions that have changed since: not kept; and a change drops every one */
    db.exec('UPDATE components SET updatedAt = updatedAt + 1 WHERE id = ?', 'cfirst0000')
    definitions.read()
    expect(definitions.renderedFrame('a', 1)).toBeUndefined()
    definitions.keepRenderedFrame('late', 1, { html: 'late' }, at)
    expect(definitions.renderedFrame('late', 1)).toBeUndefined()
    definitions.keepRenderedFrame('now', 1, { html: 'now' }, definitions.revision())
    expect(definitions.renderedFrame('now', 1)).toEqual({ html: 'now' })
  })

  it('keep what they hold through a write that is rolled back, and drop what a committed write wrote', () => {
    const db = actorDatabase()
    row(db, 'cfirst0000', 100, 0)
    row(db, 'csecond000', 200, 0)
    const definitions = new ActorDefinitions(db)
    const [first, second] = definitions.read()
    /* a definition saved again at the revision and the moment it had: its row's version says nothing */
    const changed = () => ({ ...first!, template: '<b>changed</b>' })

    db.exec('BEGIN')
    const undone = new ActorWriteStore(db, 'canvas', SETTINGS, { definitions })
    undone.saveComponent(changed())
    db.exec('ROLLBACK')
    expect(definitions.read()).toEqual([first, second])
    expect(definitions.read()[0]).toBe(first)
    expect(definitions.read()[0]!.template).toBe('<b>now</b>')

    db.exec('BEGIN')
    const landed = new ActorWriteStore(db, 'canvas', SETTINGS, { definitions })
    landed.saveComponent(changed())
    db.exec('COMMIT')
    landed.committed()
    const after = definitions.read()
    expect(after[0]).not.toBe(first)
    expect(after[0]!.template).toBe('<b>changed</b>')
    /* and only that one */
    expect(after[1]).toBe(second)
  })
})
