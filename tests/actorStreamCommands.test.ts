import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import type { CustomFont } from '../shared/fonts.ts'
import type { FrameCommandOutcome } from '../shared/frameCommands.ts'
import type { FrameFields } from '../shared/frameFields.ts'
import type { FrameMetaOutcome } from '../shared/frameMetaCommands.ts'
import type { StreamCommand, StreamCommandOutcome, StreamRecord } from '../shared/streamCommands.ts'
import type { Actor, Frame } from '../shared/types.ts'
import { frameRowOf, insertFrameRow, type SqlDatabase } from '../actors/actor-db/rows.ts'
import { ActorCommandStore } from '../actors/actorCommandStore.ts'
import { ActorComponentStore } from '../actors/actorComponentStore.ts'
import { ActorDefinitions } from '../actors/actorDefinitions.ts'
import { ActorStreamStore } from '../actors/actorStreamStore.ts'
import { ActorTokenStore } from '../actors/actorTokenStore.ts'
import { actorDatabase, sqliteUnavailable } from './actorSqlite.ts'
import { filedVersions } from './support/persistStandIn.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
/* the random bytes are the test's (`sameRandomBytes`): they reach no worker */
vi.mock('../server/canvas/frames/frameThread.ts', async (original) =>
  (await import('./support/frameJobsHere.ts')).frameJobsHere(await original()),
)
/* the canvas's font library: one family of its own */
const FONTS = vi.hoisted((): CustomFont[] => [
  {
    id: 'f1',
    family: 'Brand Sans',
    weight: '400',
    style: 'normal',
    format: 'woff2',
    url: '/a/brand-sans.woff2',
    fileName: 'brand-sans.woff2',
    size: 1000,
    createdAt: 1,
  },
])
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => FONTS }))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { createComponentFromHtml } = await import('../server/canvas/frames/frameComponents.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { FrameVersionConflict, runCanvasWrite } = await import('../server/canvas/canvasWrites.ts')
const { describeInlineData } = await import('../server/canvas/frames/inlineData.ts')
const { restingHtml } = await import('../server/canvas/frames/frameRest.ts')
const { browserEditSettingsFor, dryRunSettingsFor } = await import('../server/canvas/actor/actorDryRun.ts')
const { checkStreamCommand, runStreamCommand } = await import('../shared/streamCommands.ts')
const { InvalidCommandError } = await import('../shared/frameCommands.ts')
const { runTokenCommand } = await import('../shared/tokenCommands.ts')
const { runFrameCommand } = await import('../shared/frameCommands.ts')
const { runFrameMetaCommand } = await import('../shared/frameMetaCommands.ts')
const { runComponentCommand } = await import('../shared/componentCommands.ts')
const { checkDryRun } = await import('../actors/actorCommandStore.ts')
const { normalizeFrameFields } = await import('../shared/frameFields.ts')

/* The stream commands of the canvas write entry (shared/streamCommands.ts), run twice from the
   same state, as tests/actorCommands.test.ts runs the HTML ones: by the server's local host and
   by a canvas actor's dry run over a SQLite with the actor's schema, rolled back. The stream
   the server holds goes to the actor in the command (`stream`); one case keeps it in the actor's row instead.
   Both must leave the same frame (fields, the HTML memory holds and the form it is stored in),
   the same stream, issues and definitions, and refuse alike; the dry run must leave the
   actor's rows and the definitions it holds as they were.
   tests/actorPreparedWrite.test.ts runs the dry run inside a real actor. */

if (sqliteUnavailable) console.warn(`[skipped] ${sqliteUnavailable}`)

const human: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
const agent: Actor = { name: 'Doop', kind: 'agent', color: '#000' }

const canvas = store.createCanvas('stream command parity', 'ada')
const defs = () => store.getComponents(canvas.id)
const frameOf = (id: string) => store.getFrame(id)!

/** The canvas as its actor would hold it now; with `streams`, the server's open streams too,
 *  each in its row beside its frame. */
function mirrored({ streams = false } = {}): SqlDatabase {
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
  for (const token of store.getTokens(canvas.id))
    db.exec(
      'INSERT INTO design_tokens (name, "order", updatedAt, token) VALUES (?, ?, ?, ?)',
      token.name,
      token.order,
      token.updatedAt,
      JSON.stringify(token),
    )
  const themes = store.getCanvas(canvas.id)!.tokenThemes ?? []
  if (themes.length)
    db.exec('INSERT INTO canvas_settings (key, value) VALUES (?, ?)', 'tokenThemes', JSON.stringify(themes))
  for (const frame of store.getCanvas(canvas.id)!.frames) {
    const { html, rendered: _rendered, ...fields } = frame
    insertFrameRow(db, { ...frameRowOf(fields), html: restingHtml(html, defs()) })
    const open = streams && actions.streamState(frame.id)
    if (open)
      db.exec(
        'INSERT INTO streams (frameId, actor, escaped, lastActivity, base, tail, issues, renames) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        frame.id,
        JSON.stringify(open.actor),
        open.escaped ? 1 : 0,
        open.lastActivity,
        open.base,
        open.tail,
        JSON.stringify(open.issues),
        JSON.stringify(open.renames),
      )
  }
  return db
}

const TABLES = ['frames', 'components', 'component_revisions', 'design_tokens', 'canvas_settings', 'streams']
const dump = (db: SqlDatabase) =>
  Object.fromEntries(TABLES.map((table) => [table, db.exec(`SELECT * FROM ${table} ORDER BY rowid`)]))

let clock = 2_000_000_000_000

/** Part keys come from `crypto.getRandomValues`: the same bytes on both sides. */
function sameRandomBytes() {
  let seed = clock % 2147483647
  vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
    const bytes = array as unknown as Uint8Array
    for (let at = 0; at < bytes.length; at++) bytes[at] = (seed = (seed * 48271) % 2147483647) & 0xff
    return array
  })
}

function fieldsOf(frame: Frame | FrameFields): FrameFields {
  const { html: _html, rendered: _rendered, ...fields } = frame as Frame
  return normalizeFrameFields(fields)
}

type Run = { actor: StreamCommandOutcome; saved: ComponentDef[]; server: unknown }

/**
 * The same command on both hosts, at the same moment with the same random bytes: the actor's
 * dry run first, on the canvas as it is now and given the stream the server holds (or, with
 * `fromRow`, reading it from its own row), then the server's write through its entry.
 */
async function bothHosts(
  forActor: StreamCommand,
  forServer: Parameters<typeof runCanvasWrite>[1],
  { fromRow = false } = {},
): Promise<Run> {
  await propagation.whenIdle()
  clock += 1000
  vi.spyOn(Date, 'now').mockReturnValue(clock)
  const db = mirrored({ streams: fromRow })
  const definitions = new ActorDefinitions(db)
  const held = definitions.read()
  const before = dump(db)

  sameRandomBytes()
  db.exec('BEGIN')
  const actorStore = new ActorStreamStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!), {
    definitions,
  })
  const command = fromRow ? forActor : { ...forActor, stream: actions.streamState(forActor.frameId) ?? null }
  const actor = runStreamCommand(actorStore, structuredClone(command))
  db.exec('ROLLBACK')
  /* a dry run: the rows are as they were, and so are the definitions the actor holds */
  expect(dump(db)).toEqual(before)
  const after = definitions.read()
  expect(after.length).toBe(held.length)
  after.forEach((def, at) => expect(def).toBe(held[at]))

  sameRandomBytes()
  const server = await runCanvasWrite(canvas.id, forServer).catch((error: unknown) => error)
  vi.restoreAllMocks()
  return { actor, saved: actorStore.saved, server }
}

/** The server's stream as the actor would keep it (a plain copy, as it crosses the wire). */
const streamNow = (frameId: string): StreamRecord | null => structuredClone(actions.streamState(frameId) ?? null)

/** The actor would leave this frame and its stream as the server did. */
function expectSameFrame(run: Run, frameId: string) {
  expect(run.actor.ok).toBe(true)
  if (!run.actor.ok) return
  const frame = frameOf(frameId)
  expect(run.actor.frame?.html).toBe(frame.html)
  const { updatedAt, ...fields } = fieldsOf(frame)
  expect(fieldsOf(run.actor.frame!)).toEqual({ ...fields, updatedAt: expect.any(Number) })
  /* the last chunk and a close that changes it are one write on the server and two in the actor, a stamp apart */
  expect([0, 1]).toContain(run.actor.frame!.updatedAt - updatedAt)
  if (run.actor.stored !== null) expect(run.actor.stored).toBe(restingHtml(frame.html, defs()))
  expect(run.actor.stream).toEqual(streamNow(frameId))
  const ids = run.saved.map((def) => def.id)
  expect(run.saved).toEqual(defs().filter((def) => ids.includes(def.id)))
}

/** One chunk on both hosts. */
function chunk(
  frameId: string,
  text: string,
  opts: { start?: boolean; done?: boolean; ifUpdatedAt?: number; inline?: 'mcp' | 'resident' } = {},
  actor = agent,
  fromRow = false,
) {
  return bothHosts(
    { type: 'append-frame-html', frameId, chunk: text, actor, ...opts },
    { type: 'append-frame-html', frameId, chunk: text, actor, ...opts },
    { fromRow },
  )
}

const BADGE = '<span class="badge"><b class="badge-label" data-doop-prop="label">New</b></span>'
const OPEN = '<!doctype html><html><head><style>body { font-family: "Brand Sans" }</style></head><body>'
const base64 = (chars: number) => 'QUJD'.repeat(Math.ceil(chars / 4)).slice(0, chars)

describe.skipIf(!!sqliteUnavailable)('a stream command run by the server and as a canvas actor’s dry run', () => {
  let badge: ComponentDef

  beforeAll(async () => {
    actions.setTokenThemes(canvas.id, ['dark'], human)
    actions.createTokens(
      canvas.id,
      [
        { name: '--brand', type: 'color', value: '#e5484d', themes: { dark: '#ff6b6b' } },
        { name: '--space', type: 'spacing', value: '12px' },
        { name: '--ink1', type: 'color', value: '#111111' },
        { name: '--ink2', type: 'color', value: '#222222' },
        { name: '--ink3', type: 'color', value: '#333333' },
        { name: '--ink4', type: 'color', value: '#444444' },
      ],
      human,
    )
    badge = (
      await createComponentFromHtml(
        canvas.id,
        { name: 'Badge', html: BADGE, css: '.badge { padding: var(--space) }' },
        human,
      )
    ).component
    await propagation.whenIdle()
  })
  afterEach(() => vi.restoreAllMocks())

  const newFrame = (name: string, html = '<!doctype html><html><head></head><body><p>Old</p></body></html>') =>
    actions.createFrame(canvas.id, { name, html }, human)!.id

  it('opens a stream with its first chunk, extends it with the middle ones and settles it with done', async () => {
    const id = newFrame('Streamed')
    const first = await chunk(id, OPEN, { start: true, inline: 'mcp' })
    expectSameFrame(first, id)
    expect(first.actor.ok && first.actor.started).toBe(true)
    expect(streamNow(id)).toMatchObject({ base: expect.stringContaining('<p>Old</p>'), tail: OPEN })

    const middle = await chunk(id, '<main style="color: var(--brand)"><h1>Hi</h1>', { inline: 'mcp' })
    expectSameFrame(middle, id)
    /* the canvas's fonts once the top has settled (its tokens are composed in where it is read) */
    expect(frameOf(id).html).toContain('data-doop-fonts')

    const done = await chunk(id, '</main></body></html>', { done: true, inline: 'mcp' })
    expectSameFrame(done, id)
    expect(done.server).toMatchObject({ ok: true })
    expect(done.actor.ok && done.actor.stream).toBeNull()
    expect(actions.isFrameMidStream(id)).toBe(false)
    expect(done.actor.ok && done.actor.issues).toEqual(actions.peekComponentIssues(id))
  })

  it('gives a streamed fragment the canvas’s fonts from its first chunk', async () => {
    const id = newFrame('Fragment')
    /* create_frame takes a fragment, and agents stream one: no head or body tag ever arrives */
    const first = await chunk(id, '<style>h1 { font-family: "Brand Sans" }</style><section><h1>Hi</h1>', {
      start: true,
      inline: 'mcp',
    })
    expectSameFrame(first, id)
    expect(frameOf(id).html).toContain('data-doop-fonts')
    expectSameFrame(await chunk(id, '<p style="color: var(--brand)">x</p>'), id)
    expectSameFrame(await chunk(id, '</section>', { done: true }), id)
    expect(frameOf(id).html.split('data-doop-fonts')).toHaveLength(2)
  })

  it('refuses the first chunk for a frame past the version it names, and leaves its design', async () => {
    const id = newFrame('Moved on')
    const read = frameOf(id).updatedAt
    actions.updateFrame(id, { html: frameOf(id).html.replace('Old', 'Newer') }, human)
    const { html, updatedAt } = frameOf(id)

    const stale = await chunk(id, OPEN, { start: true, ifUpdatedAt: read, inline: 'mcp' })
    expect(stale.actor).toMatchObject({ ok: false, conflict: { id, updatedAt } })
    expect(stale.server).toBeInstanceOf(FrameVersionConflict)
    expect(frameOf(id)).toMatchObject({ html, updatedAt })
    expect(streamNow(id)).toBeNull()

    expectSameFrame(await chunk(id, OPEN, { start: true, ifUpdatedAt: updatedAt, inline: 'mcp' }), id)
    expect(actions.isFrameMidStream(id)).toBe(true)
  })

  it('appends to a frame no stream is open into, joined to what it holds', async () => {
    const id = newFrame('Appended')
    expectSameFrame(await chunk(id, '<p>more</p>'), id)
    expect(frameOf(id).html).toMatch(/<p>Old<\/p>.*<p>more<\/p>/s)
  })

  it('holds a chunk that splits a tag, and the one that finishes it', async () => {
    const id = newFrame('Split')
    expectSameFrame(await chunk(id, `${OPEN}<section class="hero" sty`, { start: true }), id)
    expectSameFrame(await chunk(id, 'le="padding: 4px"><h1>Hero</h1></section>'), id)
    expectSameFrame(await chunk(id, '</body></html>', { done: true }), id)
  })

  it('latches an escaped opening chunk and decodes every chunk after it', async () => {
    const id = newFrame('Escaped')
    const escape = (html: string) => html.replace(/</g, '&lt;').replace(/>/g, '&gt;')
    expectSameFrame(await chunk(id, escape(`${OPEN}<h1>Escaped</h1>`), { start: true }), id)
    expect(streamNow(id)?.escaped).toBe(true)
    /* never sniffed on its own: a chunk with a real tag is decoded all the same */
    expectSameFrame(await chunk(id, escape('<p>a &amp; b</p>')), id)
    expectSameFrame(await chunk(id, escape('</body></html>'), { done: true }), id)
    expect(frameOf(id).html).toContain('<h1>Escaped</h1>')
  })

  it('expands a component instance as it arrives, and settles a main written in the stream', async () => {
    const id = newFrame('Instances')
    expectSameFrame(await chunk(id, OPEN, { start: true }), id)
    expectSameFrame(await chunk(id, '<doop-use component="Badge" label="Live"></doop-use>'), id)
    expectSameFrame(await chunk(id, '<doop-use component="Nope"></doop-use>'), id)
    expect(streamNow(id)?.issues.map((issue) => issue.code)).toContain('unknown_component')
    expect(frameOf(id).html).toContain(`data-doop-instance="${badge.id}`)
    const done = await chunk(id, '</body></html>', { done: true })
    expectSameFrame(done, id)
    expect(done.actor.ok && done.actor.issues).toEqual(actions.peekComponentIssues(id))
    expect(done.actor.ok && done.actor.issues.map((issue) => issue.code)).toContain('unknown_component')

    /* the main's own frame streamed again, the main changed in it: a new revision, on both */
    const mains = badge.mainFrameId!
    const rev = defs().find((def) => def.id === badge.id)!.rev
    const main = frameOf(mains).html.replace('>New<', '>Changed<')
    const half = main.indexOf('<span')
    expectSameFrame(await chunk(mains, main.slice(0, half), { start: true }), mains)
    const changed = await chunk(mains, main.slice(half), { done: true })
    expectSameFrame(changed, mains)
    expect(changed.saved.map((def) => [def.id, def.rev])).toEqual([[badge.id, rev + 1]])
    expect(changed.actor.ok && changed.actor.changed.map((def) => def.id)).toEqual([badge.id])
  })

  it('reads the stream from its own row when the command carries none', async () => {
    const id = newFrame('From row')
    await chunk(id, `${OPEN}<h1>`, { start: true })
    expectSameFrame(await chunk(id, 'Row</h1>', {}, agent, true), id)
    expectSameFrame(await chunk(id, '</body></html>', { done: true }, agent, true), id)
  })

  it('holds a token rename for the stream, and applies it when the stream closes', async () => {
    const id = newFrame('Renamed')
    await chunk(id, `${OPEN}<main style="color: var(--brand)">`, { start: true })
    /* the actor's token store defers it the same way, into the stream's row: the server's open
       streams come with the settings, so the actor holds none of its own here */
    const db = mirrored()
    db.exec('BEGIN')
    const edits = [{ name: '--brand', newName: '--accent' }]
    const tokenStore = new ActorTokenStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!))
    runTokenCommand(tokenStore, { type: 'set-tokens', edits, by: human.name })
    expect(tokenStore.restyled.has(id)).toBe(false)
    const deferred = tokenStore.stream(id)?.renames
    db.exec('ROLLBACK')
    actions.setTokens(canvas.id, edits, human)
    expect(deferred).toEqual(streamNow(id)?.renames)
    expect(frameOf(id).html).toContain('var(--brand)')

    expectSameFrame(await chunk(id, '<h1>Hi</h1>'), id)
    const done = await chunk(id, '</main></body></html>', { done: true })
    expectSameFrame(done, id)
    expect(done.actor.ok && done.actor.writes).toBe(2)
    expect(frameOf(id).html).toContain('var(--accent)')
  })

  it('refuses inline data in a chunk alone, and in one that completes what earlier chunks began', async () => {
    const id = newFrame('Inline')
    await chunk(id, OPEN, { start: true })
    for (const inline of ['mcp', 'resident'] as const) {
      const whole = await chunk(id, `<img src="data:image/png;base64,${base64(64)}">`, { inline })
      const found = !whole.actor.ok && 'inline' in whole.actor ? whole.actor : undefined
      expect(found?.completes).toBe(false)
      expect(whole.server).toEqual({ ok: false, inline: describeInlineData(found!.inline, inline) })
    }
    const half = base64(3000)
    expectSameFrame(await chunk(id, `<script>const a = "${half}`, { inline: 'mcp' }), id)
    const completing = await chunk(id, `${half}"</script>`, { inline: 'mcp' })
    const found = !completing.actor.ok && 'inline' in completing.actor ? completing.actor : undefined
    expect(found?.completes).toBe(true)
    expect(completing.server).toMatchObject({
      ok: false,
      inline: expect.stringMatching(/^Refused, this chunk was not written:/),
    })
    const browser = await chunk(id, `<img src="data:image/png;base64,${base64(64)}">`, {}, human)
    expect(browser.actor).toMatchObject({ ok: false, inline: [{ mime: 'image/png' }] })
    expect(browser.server).toMatchObject({ name: 'WriteRefusedError', message: expect.stringContaining('base64') })
  })

  it('counts wrapped base64 across the boundary of a browser stream', async () => {
    const id = newFrame('Wrapped')
    const lines = (base64(64) + '\n').repeat(63)
    expectSameFrame(await chunk(id, `${OPEN}<pre>${lines}`, { start: true }, human), id)
    expectSameFrame(await chunk(id, base64(48), {}, human), id)
    const completing = await chunk(id, base64(16), {}, human)
    expect(completing.actor).toMatchObject({ ok: false, inline: [{ mime: 'embedded/base64' }] })
    expect(completing.server).toMatchObject({ name: 'WriteRefusedError' })
  })

  it('carries over inline data the design it replaced held', async () => {
    const image = `<img src="data:image/png;base64,${base64(64)}">`
    const id = newFrame('Carried', `<!doctype html><html><head></head><body>${image}</body></html>`)
    expectSameFrame(await chunk(id, OPEN, { start: true, inline: 'mcp' }), id)
    expectSameFrame(await chunk(id, image, { inline: 'mcp' }), id)
  })

  it('checks a split enum assignment against the original frame when a stream goes idle', async () => {
    await createComponentFromHtml(
      canvas.id,
      {
        name: 'Pill',
        html: '<span class="pill">New</span>',
        props: [{ name: 'tone', type: 'enum', options: ['solid', 'ghost'] }],
      },
      human,
    )
    const start = `${OPEN}<doop-use component="Pill" id="abc123" tone="`
    const end = '"></doop-use></body></html>'
    const frameId = newFrame('Split', start + 'ghost' + end)
    await chunk(frameId, start, { start: true })
    await chunk(frameId, 'typo' + end)
    const idle = { type: 'settle-stream', frameId, lastActivity: streamNow(frameId)!.lastActivity } as const
    const settled = await bothHosts(idle, idle, { fromRow: true })
    expectSameFrame(settled, frameId)
    expect(settled.actor.ok && settled.actor.issues.map((issue) => issue.code)).toContain('invalid_prop_value')
    expect(frameOf(frameId).html).toContain('data-tone="ghost"')
  })

  it('settles an idle stream, and closes one without settling it', async () => {
    const settled = newFrame('Settled')
    /* a use still open when the agent went idle: the settling pass expands it */
    await chunk(settled, `${OPEN}<doop-use component="Badge" label="Idle">`, { start: true })
    expect(frameOf(settled).html).not.toContain('data-doop-instance')
    const idle = streamNow(settled)!.lastActivity
    const settle = await bothHosts(
      { type: 'settle-stream', frameId: settled, lastActivity: idle },
      { type: 'settle-stream', frameId: settled, lastActivity: idle },
    )
    expect(settle.server).toBe(true)
    expectSameFrame(settle, settled)
    expect(settle.actor.ok && settle.actor).toMatchObject({ applied: true, writes: 1 })
    expect(settle.actor.ok && settle.actor.issues).toEqual(actions.peekComponentIssues(settled))
    expect(frameOf(settled).html).toContain('data-doop-instance')

    const closed = newFrame('Closed')
    await chunk(closed, `${OPEN}<h1 style="padding: var(--space)">Bye`, { start: true })
    /* a rename it waited for: the close writes it */
    actions.setTokens(canvas.id, [{ name: '--space', newName: '--gap' }], human)
    const at = streamNow(closed)!.lastActivity
    const close = await bothHosts(
      { type: 'close-stream', frameId: closed, lastActivity: at },
      { type: 'close-stream', frameId: closed, lastActivity: at },
    )
    expect(close.server).toBe(true)
    expectSameFrame(close, closed)
    expect(close.actor.ok && close.actor.writes).toBe(1)
    expect(frameOf(closed).html).toContain('var(--gap)')
  })

  it('leaves a stream that received a chunk since, or is not open, as it is', async () => {
    const id = newFrame('Busy')
    await chunk(id, OPEN, { start: true })
    const stale = streamNow(id)!.lastActivity - 1
    for (const type of ['settle-stream', 'close-stream'] as const) {
      const run = await bothHosts(
        { type, frameId: id, lastActivity: stale },
        { type, frameId: id, lastActivity: stale },
      )
      expect(run.server).toBe(false)
      expect(run.actor).toMatchObject({ ok: true, applied: false, writes: 0, stream: streamNow(id) })
    }
    const none = newFrame('No stream')
    const run = await bothHosts(
      { type: 'close-stream', frameId: none, lastActivity: 1 },
      { type: 'close-stream', frameId: none, lastActivity: 1 },
    )
    expect(run.server).toBe(false)
    expect(run.actor).toMatchObject({ ok: true, applied: false, stream: null })
  })

  it('answers a chunk for a frame that is not there, and closes the stream of a deleted frame', async () => {
    const missing = await chunk('gone', '<p>x</p>')
    expect(missing.actor).toEqual({ ok: false, missing: true })
    expect(missing.server).toEqual({ ok: false, missing: true })

    /* a stream whose frame went (the server ends it on delete; one carried in still closes) */
    const stream: StreamRecord = {
      actor: agent,
      escaped: false,
      lastActivity: 5,
      base: '',
      tail: '',
      issues: [],
      renames: [],
    }
    const db = mirrored()
    db.exec('BEGIN')
    const actorStore = new ActorStreamStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!))
    const closed = runStreamCommand(actorStore, { type: 'settle-stream', frameId: 'gone', lastActivity: 5, stream })
    expect(closed).toMatchObject({ ok: true, applied: true, writes: 0, stream: null })
    expect(closed.ok && closed.frame).toBeUndefined()
    db.exec('ROLLBACK')
  })

  it('refuses a command not of its shape before anything runs', () => {
    const settings = dryRunSettingsFor(store.getCanvas(canvas.id)!)
    const stream = { actor: agent, escaped: false, lastActivity: 1, base: '', tail: '', issues: [], renames: [] }
    const bad: [string, unknown][] = [
      ['no frame id', { type: 'append-frame-html', chunk: 'x', actor: agent }],
      ['no chunk', { type: 'append-frame-html', frameId: 'f', actor: agent }],
      ['no writer', { type: 'append-frame-html', frameId: 'f', chunk: 'x' }],
      ['a writer with no name', { type: 'append-frame-html', frameId: 'f', chunk: 'x', actor: {} }],
      [
        'a start that is not a boolean',
        { type: 'append-frame-html', frameId: 'f', chunk: 'x', actor: agent, start: 1 },
      ],
      ['an unknown surface', { type: 'append-frame-html', frameId: 'f', chunk: 'x', actor: agent, inline: 'web' }],
      [
        'a version that is not a number',
        { type: 'append-frame-html', frameId: 'f', chunk: 'x', actor: agent, ifUpdatedAt: '1' },
      ],
      ['no lastActivity', { type: 'settle-stream', frameId: 'f' }],
      ['a lastActivity that is not finite', { type: 'close-stream', frameId: 'f', lastActivity: Infinity }],
      ['a stream that is not one', { type: 'close-stream', frameId: 'f', lastActivity: 1, stream: 'open' }],
      [
        'a stream with no base',
        { type: 'close-stream', frameId: 'f', lastActivity: 1, stream: { ...stream, base: 1 } },
      ],
      [
        'a stream with bad issues',
        { type: 'close-stream', frameId: 'f', lastActivity: 1, stream: { ...stream, issues: [{}] } },
      ],
      [
        'a stream with bad renames',
        { type: 'close-stream', frameId: 'f', lastActivity: 1, stream: { ...stream, renames: [{ kind: 'x' }] } },
      ],
    ]
    for (const [why, command] of bad) {
      expect(() => checkStreamCommand(command), why).toThrow(InvalidCommandError)
      expect(() => checkDryRun(command, settings), why).toThrow(InvalidCommandError)
    }
    expect(() => checkDryRun({ type: 'close-stream', frameId: 'f', lastActivity: 1, stream }, settings)).not.toThrow()
    /* an issue code the canvas does not know, and open streams in the settings that are not streams */
    const unknownCode = { ...stream, issues: [{ code: 'made_up', message: 'x' }] }
    expect(() =>
      checkStreamCommand({ type: 'close-stream', frameId: 'f', lastActivity: 1, stream: unknownCode }),
    ).toThrow(InvalidCommandError)
    for (const streams of ['all', [{ ...stream }], [{ ...stream, frameId: 'f', tail: 1 }]])
      expect(() =>
        checkDryRun({ type: 'close-stream', frameId: 'f', lastActivity: 1 }, { ...settings, streams }),
      ).toThrow(InvalidCommandError)
  })

  describe('a whole-HTML write into a frame being streamed into closes its stream, renames applied', () => {
    /** A stream opened on a new frame naming `token`, then the token renamed to `renamed`
     *  while it is open: the rename waits for the stream to close. */
    async function streamWithRename(name: string, token: string, renamed: string) {
      const id = newFrame(name)
      await chunk(id, `${OPEN}<main style="color: var(${token})">`, { start: true })
      actions.setTokens(canvas.id, [{ name: token, newName: renamed }], human)
      expect(streamNow(id)?.renames).toEqual([{ kind: 'token', from: token, to: renamed }])
      return id
    }

    /** A frame command as the actor's dry run runs it: the server's open streams come with the
     *  settings (the actor holds none of its own), and its rows are left as they were. */
    function inActor<T, S extends ActorCommandStore = ActorCommandStore>(
      run: (store: S) => T,
      frameId: string,
      makeStore: (db: SqlDatabase) => ActorCommandStore = (db) =>
        new ActorCommandStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!)),
    ): T {
      const db = mirrored()
      const before = dump(db)
      db.exec('BEGIN')
      const actorStore = makeStore(db) as S
      const outcome = run(actorStore)
      /* the stream it was handed is closed */
      expect(actorStore.stream(frameId)).toBeUndefined()
      db.exec('ROLLBACK')
      expect(dump(db)).toEqual(before)
      return outcome
    }

    function expectWritten(actor: FrameCommandOutcome | FrameMetaOutcome, frameId: string) {
      expect(actor.ok).toBe(true)
      if (!actor.ok) return
      const frame = frameOf(frameId)
      const written = 'frame' in actor ? actor.frame : { ...actor.frames[0]!, html: actor.html!.html }
      expect(written.html).toBe(frame.html)
      expect(fieldsOf(written)).toEqual(fieldsOf(frame))
      expect(actions.isFrameMidStream(frameId)).toBe(false)
    }

    async function atOneMoment<T>(work: () => Promise<T>): Promise<T> {
      await propagation.whenIdle()
      clock += 1000
      vi.spyOn(Date, 'now').mockReturnValue(clock)
      sameRandomBytes()
      return work().finally(() => vi.restoreAllMocks())
    }

    it('set_frame_html', async () => {
      const id = await streamWithRename('Set over a stream', '--ink1', '--ink1x')
      const html = `${OPEN}<main style="color: var(--ink1)"><h1>Replaced</h1></main></body></html>`
      const actor = await atOneMoment(async () => {
        const outcome = inActor(
          (actorStore) =>
            runFrameCommand(actorStore, { type: 'write-frame', frameId: id, patch: { html }, by: agent.name }),
          id,
        )
        sameRandomBytes()
        await runCanvasWrite(canvas.id, { type: 'write-frame', frameId: id, patch: { html }, actor: agent })
        return outcome
      })
      expectWritten(actor, id)
      expect(frameOf(id).html).toContain('var(--ink1x)')
    })

    it('edit_frame_html', async () => {
      const id = await streamWithRename('Edited over a stream', '--ink2', '--ink2x')
      const edit = { find: '<main', replace: '<main data-edited="yes"' }
      const actor = await atOneMoment(async () => {
        const outcome = inActor(
          (actorStore) =>
            runFrameCommand(actorStore, {
              type: 'edit-frame-html',
              frameId: id,
              ...edit,
              by: agent.name,
              inline: 'mcp',
            }),
          id,
        )
        sameRandomBytes()
        await runCanvasWrite(canvas.id, { type: 'edit-frame-html', frameId: id, ...edit, actor: agent, inline: 'mcp' })
        return outcome
      })
      expectWritten(actor, id)
      expect(frameOf(id).html).toMatch(/data-edited="yes".*var\(--ink2x\)/s)
    })

    it('another agent’s only when it replaces the design', async () => {
      const id = newFrame('Streamed by Doop')
      await chunk(id, `${OPEN}<h1>Top</h1>`, { start: true })
      const streamed = frameOf(id).html
      const other: Actor = { name: 'Codex', kind: 'agent', color: '#111' }
      const by = { by: other.name, agent: true }
      const settings = dryRunSettingsFor(store.getCanvas(canvas.id)!)
      const waits = 'Doop is streaming this frame'

      const html = `${OPEN}<h1>Mine</h1></body></html>`
      const save = { type: 'write-frame', frameId: id, patch: { html }, inline: 'mcp' } as const
      const edit = { type: 'edit-frame-html', frameId: id, find: 'Top', replace: 'Mine', inline: 'mcp' } as const
      for (const command of [save, edit]) {
        const actorStore = new ActorCommandStore(mirrored(), canvas.id, settings)
        expect(() => runFrameCommand(actorStore, { ...command, ...by }), command.type).toThrow(waits)
        await expect(runCanvasWrite(canvas.id, { ...command, actor: other }), command.type).rejects.toThrow(waits)
      }
      const place = { type: 'insert-instance', input: { frameId: id, component: badge.id } } as const
      const command = { ...place, ...by, libraryChecked: true }
      const actorStore = new ActorComponentStore(mirrored(), canvas.id, settings, command)
      expect(() => runComponentCommand(actorStore, command)).toThrow(waits)
      await expect(runCanvasWrite(canvas.id, { ...place, actor: other })).rejects.toThrow(waits)
      expect(frameOf(id).html).toBe(streamed)

      const actor = await atOneMoment(async () => {
        const outcome = inActor((rows) => runFrameCommand(rows, { ...save, ...by, replace: true }), id)
        await runCanvasWrite(canvas.id, { ...save, replace: true, actor: other })
        return outcome
      })
      expectWritten(actor, id)
      expect(frameOf(id).html).toContain('<h1>Mine</h1>')
    })

    it.each(['edit-frame-html', 'insert-instance'] as const)(
      'another agent’s %s once the stream is abandoned, which is settled first',
      async (type) => {
        const id = newFrame(`Left by Doop, ${type}`)
        /* a tag the last chunk left open is not for the other agent to close */
        await chunk(id, `${OPEN}<h1>Top</h1><doop-use component="Badge" label="Cut"><p>Rest</p>`, { start: true })
        const { lastActivity } = streamNow(id)!
        const other: Actor = { name: 'Codex', kind: 'agent', color: '#111' }
        const by = { by: other.name, agent: true }
        const edit = { type: 'edit-frame-html', frameId: id, find: 'Top', replace: 'Mine', inline: 'mcp' } as const
        const input = { frameId: id, component: badge.id }
        const place = { type: 'insert-instance', input, ids: { seed: 'placed' } } as const

        /* the actor of a server that restarted: the stream is in its row alone */
        const db = mirrored({ streams: true })
        const settings = browserEditSettingsFor(store.getCanvas(canvas.id)!)
        const inActorAt = (now: () => number) => {
          if (type === 'edit-frame-html')
            return runFrameCommand(new ActorCommandStore(db, canvas.id, settings), { ...edit, ...by }, now)
          const command = { ...place, ...by, libraryChecked: true }
          return runComponentCommand(new ActorComponentStore(db, canvas.id, settings, command, {}, now), command)
        }
        const refusal = { name: 'WriteRefusedError', message: expect.stringContaining('Doop is streaming this frame') }
        const late = lastActivity + 30_001
        expect(() => inActorAt(() => late - 1)).toThrow(expect.objectContaining({ ...refusal, abandoned: undefined }))
        const abandoned = { frameId: id, lastActivity }
        expect(() => inActorAt(() => late)).toThrow(expect.objectContaining({ ...refusal, abandoned }))

        /* settled over its rows, the write goes in as the server's entry has it go in */
        sameRandomBytes()
        const streams = new ActorStreamStore(db, canvas.id, settings)
        runStreamCommand(streams, { type: 'settle-stream', ...abandoned }, () => late)
        const actor = inActorAt(() => late)
        vi.restoreAllMocks()
        vi.spyOn(Date, 'now').mockReturnValue(late)
        sameRandomBytes()
        await runCanvasWrite(canvas.id, { ...(type === 'edit-frame-html' ? edit : place), actor: other })
        const written = 'frame' in actor ? actor.frame : undefined
        expect(written?.html).toBe(frameOf(id).html)
        expect(fieldsOf(written as Frame)).toEqual(fieldsOf(frameOf(id)))
        expect(actions.isFrameMidStream(id)).toBe(false)
        expect(frameOf(id).html).toMatch(/data-doop-instance.*<p>Rest<\/p>/s)
      },
    )

    it('restore_frame_version', async () => {
      const id = await streamWithRename('Restored over a stream', '--ink3', '--ink3x')
      const version = {
        html: `${OPEN}<main style="color: var(--ink3)"><p>Back</p></main></body></html>`,
        width: 800,
        height: 600,
      }
      filedVersions.push({
        ...version,
        id: 'stream-v1',
        frameId: id,
        canvasId: canvas.id,
        savedBy: 'Ada',
        savedAt: 1,
        htmlBytes: version.html.length,
      })
      const actor = await atOneMoment(async () => {
        const outcome = inActor(
          (actorStore) =>
            runFrameMetaCommand(actorStore, { type: 'restore-version', frameId: id, version, by: human.name }),
          id,
        )
        sameRandomBytes()
        await runCanvasWrite(canvas.id, { type: 'restore-version', frameId: id, versionId: 'stream-v1', actor: human })
        return outcome
      })
      /* the stream closed on the design it replaced, then the version written over it */
      expectWritten(actor, id)
      expect(frameOf(id).html).toContain('<p>Back</p>')
    })

    it('a component command: insert_instance', async () => {
      const id = await streamWithRename('Instance over a stream', '--ink4', '--ink4x')
      const input = { frameId: id, component: badge.id, props: { label: 'Placed' } }
      const seed = `stream-seed-${clock}`
      const command = { type: 'insert-instance' as const, input, by: human.name, libraryChecked: true, ids: { seed } }
      const placed = await atOneMoment(async () => {
        const outcome = inActor(
          (actorStore: ActorComponentStore) => runComponentCommand(actorStore, command),
          id,
          (db) => new ActorComponentStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!), command),
        )
        await runCanvasWrite(canvas.id, { type: 'insert-instance', input, actor: human, ids: { seed } })
        return outcome
      })
      expect(placed.type).toBe('insert-instance')
      const frame = placed.type === 'insert-instance' ? placed.frame : undefined
      expect(frame?.html).toBe(frameOf(id).html)
      expect(fieldsOf(frame!)).toEqual(fieldsOf(frameOf(id)))
      expect(actions.isFrameMidStream(id)).toBe(false)
      expect(frameOf(id).html).toContain('var(--ink4x)')
    })
  })
})
