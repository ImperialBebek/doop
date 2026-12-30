import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import type { CustomFont } from '../shared/fonts.ts'
import type { FrameCommandOutcome, FrameFields, FrameHtmlCommand } from '../shared/frameCommands.ts'
import type { Actor, Frame } from '../shared/types.ts'
import { frameRowOf, insertFrameRow, type SqlDatabase } from '../actors/actor-db/rows.ts'
import { ActorCommandStore, checkCommandSettings } from '../actors/actorCommandStore.ts'
import { ActorDefinitions } from '../actors/actorDefinitions.ts'
import { actorDatabase, sqliteUnavailable } from './actorSqlite.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
/* the canvas's font library: one family of its own; a hosted family (Inter) needs none */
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
const { contextFor } = await import('../server/canvas/components/components.ts')
const { describeInlineData } = await import('../server/canvas/frames/inlineData.ts')
const { restingHtml } = await import('../server/canvas/frames/frameRest.ts')
const { checkFrameHtmlCommand, frameForms, InvalidCommandError, runFrameCommand } =
  await import('../shared/frameCommands.ts')
const { canvasPages } = await import('../shared/pages.ts')
const { dryRunOf, dryRunSettingsFor } = await import('../server/canvas/actor/actorDryRun.ts')
const { normalizeFrameFields } = await import('../shared/frameFields.ts')
const { WriteRefusedError } = await import('../shared/writeRefusal.ts')

/* The frame HTML commands of the canvas write entry (shared/frameCommands.ts), run twice from
   the same state: by the server's local host over its memory (server/canvas/actions/frames.ts) and by a
   canvas actor's dry run over its rows (actors/actorCommandStore.ts, on a SQLite with the actor's
   schema holding what the server would have saved there), rolled back as `CanvasActor.dryRun`
   rolls it back. Both must give the same frame (fields, the HTML memory holds and the form it
   is stored in), the same issues and definitions, and the same refusals; and the dry run must
   leave the actor's rows and the definitions it holds as they were.
   tests/actorPreparedWrite.test.ts runs the dry run inside a real actor. */

if (sqliteUnavailable) console.warn(`[skipped] ${sqliteUnavailable}`)

const human: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
const agent: Actor = { name: 'Doop', kind: 'agent', color: '#000' }

const canvas = store.createCanvas('command parity', 'ada')
const defs = () => store.getComponents(canvas.id)
const frameOf = (id: string) => store.getFrame(id)!
const firstPage = () => canvasPages(store.getCanvas(canvas.id)!)[0]!.id

/** The canvas as its actor would hold it now: definitions and their revisions, tokens and
 *  themes, every frame with its fields and its HTML at rest. */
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
  }
  return db
}

const TABLES = ['frames', 'components', 'component_revisions', 'design_tokens', 'canvas_settings']
const dump = (db: SqlDatabase) =>
  Object.fromEntries(TABLES.map((table) => [table, db.exec(`SELECT * FROM ${table} ORDER BY rowid`)]))

let clock = 1_900_000_000_000

/** The ids a write mints (part keys, element ids) come from `crypto.getRandomValues`: the
 *  same bytes for the write run here and the one run there. */
function sameRandomBytes() {
  let seed = clock % 2147483647
  vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
    const bytes = array as unknown as Uint8Array
    for (let at = 0; at < bytes.length; at++) bytes[at] = (seed = (seed * 48271) % 2147483647) & 0xff
    return array
  })
}

/** A frame's fields as every host keeps them. */
function fieldsOf(frame: FrameFields & Partial<Frame>): FrameFields {
  const { html: _html, rendered: _rendered, ...fields } = frame
  return normalizeFrameFields(fields)
}

/**
 * The same command on both hosts: the actor's dry run on the canvas as it is now, then the
 * server's write, both at the same moment with the same random bytes. Answers both, the
 * server's as its entry answers it (or the error it rejected with).
 */
async function bothHosts(
  forActor: (now: number) => FrameHtmlCommand,
  forServer: Parameters<typeof runCanvasWrite>[1],
): Promise<{ actor: FrameCommandOutcome; saved: ComponentDef[]; server: unknown }> {
  await propagation.whenIdle()
  clock += 1000
  vi.spyOn(Date, 'now').mockReturnValue(clock)
  const db = mirrored()
  const definitions = new ActorDefinitions(db)
  const held = definitions.read()
  const before = dump(db)

  sameRandomBytes()
  db.exec('BEGIN')
  const actorStore = new ActorCommandStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!), {
    definitions,
  })
  const actor = runFrameCommand(actorStore, forActor(clock))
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

/** The server wrote this frame, and the actor would have written the same. */
function expectSameFrame(run: { actor: FrameCommandOutcome; saved: ComponentDef[] }, frameId: string) {
  const frame = frameOf(frameId)
  expect(run.actor.ok).toBe(true)
  if (!run.actor.ok) return
  expect(fieldsOf(run.actor.frame)).toEqual(fieldsOf(frame))
  /* what a write of the HTML left and stored, and had to say (a write of fields alone says nothing,
     and leaves the server's issues of the last write that did) */
  if (run.actor.stored !== null) {
    expect(run.actor.frame.html).toBe(frame.html)
    expect(run.actor.stored).toBe(restingHtml(frame.html, defs()))
    expect(run.actor.issues).toEqual(actions.peekComponentIssues(frameId))
  }
  /* the definitions it would save, as the server holds them now */
  const ids = run.saved.map((def) => def.id)
  expect(run.saved).toEqual(defs().filter((def) => ids.includes(def.id)))
}

const page = (body: string, css = '') =>
  `<!doctype html><html><head><style>${css}</style></head><body>${body}</body></html>`
const BADGE =
  '<span class="badge"><i class="badge-dot"></i><b class="badge-label" data-doop-prop="label">New</b></span>'
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk'

describe.skipIf(!!sqliteUnavailable)('a frame HTML command run by the server and as a canvas actor’s dry run', () => {
  let screen: string
  let mains: string
  let badge: ComponentDef

  beforeAll(async () => {
    actions.setTokenThemes(canvas.id, ['dark'], human)
    actions.createTokens(
      canvas.id,
      [
        { name: '--brand', type: 'color', value: '#e5484d', themes: { dark: '#ff6b6b' } },
        { name: '--space', type: 'spacing', value: '12px' },
      ],
      human,
    )
    badge = (
      await createComponentFromHtml(
        canvas.id,
        { name: 'Badge', html: BADGE, css: `.badge { padding: var(--space); background: url(${PNG}) }` },
        human,
      )
    ).component
    mains = badge.mainFrameId!
    screen = actions.createFrame(canvas.id, { name: 'Screen', html: '' }, human)!.id
    await propagation.whenIdle()
  })
  afterEach(() => vi.restoreAllMocks())

  it('writes plain HTML whole', async () => {
    const html = page('<main><h1>Plain</h1></main>')
    const run = await bothHosts(() => ({ type: 'write-frame', frameId: screen, patch: { html }, by: human.name }), {
      type: 'write-frame',
      frameId: screen,
      patch: { html },
      actor: human,
    })
    expectSameFrame(run, screen)
  })

  it('refuses an agent’s write that leaves a <doop-use> open on both hosts alike, and takes a person’s', async () => {
    const html = page('<main><doop-use component="Badge" label="Open"><h1>after</h1></main>')
    await propagation.whenIdle()
    const before = frameOf(screen).html
    const db = mirrored()
    const actorStore = new ActorCommandStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!), {
      definitions: new ActorDefinitions(db),
    })
    db.exec('BEGIN')
    let actorRefusal: unknown
    try {
      runFrameCommand(actorStore, {
        type: 'write-frame',
        frameId: screen,
        patch: { html },
        by: agent.name,
        inline: 'mcp',
      })
    } catch (error) {
      actorRefusal = error
    }
    db.exec('ROLLBACK')
    const serverRefusal = await runCanvasWrite(canvas.id, {
      type: 'write-frame',
      frameId: screen,
      patch: { html },
      actor: agent,
      inline: 'mcp',
    }).catch((error: unknown) => error)
    expect(actorRefusal).toBeInstanceOf(WriteRefusedError)
    expect(serverRefusal).toBeInstanceOf(WriteRefusedError)
    expect((actorRefusal as Error).message).toBe((serverRefusal as Error).message)
    expect((serverRefusal as Error).message).toContain('<doop-use component="Badge"> is opened and never closed')
    expect(frameOf(screen).html).toBe(before)

    /* a person's write of the same HTML is kept, the tag placed empty, with a note on both hosts */
    const run = await bothHosts(() => ({ type: 'write-frame', frameId: screen, patch: { html }, by: human.name }), {
      type: 'write-frame',
      frameId: screen,
      patch: { html },
      actor: human,
    })
    expectSameFrame(run, screen)
    expect(actions.peekComponentIssues(screen).map((issue) => issue.code)).toContain('unclosed_use')
  })

  it('writes instances out, and stores them as references', async () => {
    const html = page(
      '<main><doop-use component="Badge" label="One"></doop-use><doop-use component="Badge" label="Two"></doop-use></main>',
    )
    const run = await bothHosts(
      () => ({ type: 'write-frame', frameId: screen, patch: { html }, by: human.name, replace: true }),
      { type: 'write-frame', frameId: screen, patch: { html }, actor: human, replace: true },
    )
    expectSameFrame(run, screen)
    expect(run.actor.ok && run.actor.stored).toContain('<doop-use')
  })

  it('folds a changed main into its component, a new revision', async () => {
    const html = frameOf(mains).html.replace('class="badge-label"', 'class="badge-label strong"')
    const run = await bothHosts(() => ({ type: 'write-frame', frameId: mains, patch: { html }, by: human.name }), {
      type: 'write-frame',
      frameId: mains,
      patch: { html },
      actor: human,
    })
    expectSameFrame(run, mains)
    expect(run.actor.ok && run.actor.changed.map((def) => def.id)).toEqual([badge.id])
    expect(run.saved.map((def) => def.rev)).toEqual([badge.rev + 1])
  })

  it('finishes a write with the tokens it names, a library font and a hosted one', async () => {
    const html = page(
      '<main style="color: var(--brand); font-family: &quot;Brand Sans&quot;"><h1 style="font-family: Inter">Type</h1><doop-use component="Badge" label="Three"></doop-use></main>',
    )
    const run = await bothHosts(() => ({ type: 'write-frame', frameId: screen, patch: { html }, by: human.name }), {
      type: 'write-frame',
      frameId: screen,
      patch: { html },
      actor: human,
    })
    expectSameFrame(run, screen)
    const written = frameOf(screen).html
    expect(written).toContain('data-doop-fonts')
    expect(written).toContain('fonts.googleapis.com')
    /* lean storage: the token block is composed in where the frame is rendered */
    expect(written).not.toContain('data-doop-tokens')
  })

  it('decodes escaped HTML', async () => {
    const html = '&lt;main&gt;&lt;p style="color: var(--brand)"&gt;Escaped&lt;/p&gt;&lt;/main&gt;'
    const run = await bothHosts(() => ({ type: 'write-frame', frameId: screen, patch: { html }, by: agent.name }), {
      type: 'write-frame',
      frameId: screen,
      patch: { html },
      actor: agent,
    })
    expectSameFrame(run, screen)
    expect(run.actor.ok && run.actor.repaired).toBe(true)
    expect(frameOf(screen).html).toContain('<p style="color: var(--brand)">Escaped</p>')
  })

  it('writes fields, sends sign-off back to review on a design change, and moves past the version', async () => {
    actions.setFrameApproval(screen, true, { id: 'ada', name: 'Ada' })
    const patch = { name: 'Screen two', width: 1280, hidden: true }
    const run = await bothHosts(() => ({ type: 'write-frame', frameId: screen, patch, by: human.name }), {
      type: 'write-frame',
      frameId: screen,
      patch,
      actor: human,
    })
    expectSameFrame(run, screen)
    expect(frameOf(screen).approval?.status).toBe('needs_review')
    expect(run.actor.ok && run.actor.stored).toBeNull()
  })

  it('refuses a write made against a version the frame has moved past', async () => {
    const stale = frameOf(screen).updatedAt - 1
    const run = await bothHosts(
      () => ({ type: 'write-frame', frameId: screen, patch: { name: 'x' }, by: human.name, ifUpdatedAt: stale }),
      { type: 'write-frame', frameId: screen, patch: { name: 'x' }, actor: human, ifUpdatedAt: stale },
    )
    expect(run.server).toBeInstanceOf(FrameVersionConflict)
    expect(run.actor).toEqual({ ok: false, conflict: fieldsOf(frameOf(screen)) })
  })

  it('refuses inline data as each surface counts what the frame holds', async () => {
    /* the picture is in the stylesheet of the Badge the frame uses: in the composed form an
       agent reads over MCP, not in the frame as held, which is all the resident counts */
    const uses = page('<main><doop-use component="Badge" label="Four"></doop-use></main>')
    await runCanvasWrite(canvas.id, { type: 'write-frame', frameId: screen, patch: { html: uses }, actor: human })
    const html = page(`<main><img src="${PNG}"><doop-use component="Badge" label="Four"></doop-use></main>`)
    for (const inline of ['resident', 'mcp'] as const) {
      const run = await bothHosts(
        () => ({ type: 'write-frame', frameId: screen, patch: { html }, by: agent.name, inline }),
        { type: 'write-frame', frameId: screen, patch: { html }, actor: agent, inline },
      )
      if (inline === 'resident') {
        expect(run.actor.ok).toBe(false)
        const found = !run.actor.ok && 'inline' in run.actor ? run.actor.inline : []
        expect(run.server).toEqual({ ok: false, inline: describeInlineData(found, inline) })
        expect(found.map((item) => item.mime)).toEqual(['image/png'])
      } else expectSameFrame(run, screen)
    }
  })

  it('refuses inline data in a new frame, worded for each surface', async () => {
    const html = page(`<main><img src="${PNG}"></main>`)
    for (const inline of ['mcp', 'resident'] as const) {
      const run = await bothHosts(
        (now) => ({
          type: 'create-frame',
          frameId: `never-${now}`,
          input: { name: 'Inline', html, pageId: firstPage() },
          by: agent.name,
          inline,
        }),
        { type: 'create-frame', input: { name: 'Inline', html }, actor: agent, inline },
      )
      const found = !run.actor.ok && 'inline' in run.actor ? run.actor.inline : []
      expect(found).toHaveLength(1)
      expect(run.server).toEqual({ ok: false, inline: describeInlineData(found, inline) })
    }
  })

  it('keeps the inline data no asset can be made of in what a person’s editor sends', async () => {
    const video = '<main><video src="data:video/mp4;base64,QUJD"></video></main>'
    const toActor = (command: Parameters<typeof runCanvasWrite>[1]) => dryRunOf(command, {}) as FrameHtmlCommand
    const input = { name: 'Kept', html: page(video), pageId: firstPage() }
    const create = { type: 'create-frame', input, actor: human, browser: true } as const
    const made = await bothHosts((now) => toActor({ ...create, input: { ...input, id: `kept-${now}` } }), create)
    expect(made.actor).toMatchObject({ ok: true, frame: { html: expect.stringContaining(video) } })
    expect(made.server).toMatchObject({ html: expect.stringContaining(video) })

    const frameId = actions.createFrame(canvas.id, { name: 'Edited', html: page('<main></main>') }, human)!.id
    const save = { type: 'write-frame', frameId, patch: { html: page(video) }, actor: human, browser: true } as const
    const saved = await bothHosts(() => toActor(save), save)
    expect(saved.actor).toMatchObject({ ok: true, frame: { html: expect.stringContaining(video) } })
    expect(saved.server).toMatchObject({ html: expect.stringContaining(video) })
  })

  it('creates a frame, placed and stacked on its page', async () => {
    const html = page('<main style="padding: var(--space)"><doop-use component="Badge" label="New"></doop-use></main>')
    let created = ''
    const run = await bothHosts(
      () => ({
        type: 'create-frame',
        /* the server mints the id; the dry run of the same create is handed it */
        frameId: 'pending',
        input: { name: 'Created', html },
        by: human.name,
      }),
      { type: 'create-frame', input: { name: 'Created', html }, actor: human },
    )
    created = (run.server as Frame).id
    expect(run.actor.ok).toBe(true)
    if (run.actor.ok) run.actor.frame.id = created
    expectSameFrame(run, created)
    expect(frameOf(created).x).toBeGreaterThan(0)
  })

  it('places and stacks with frames of no page of their own, which are on the first page', async () => {
    const legacy = actions.createFrame(canvas.id, { name: 'Legacy', html: '', x: 9000 }, human)!
    const second = actions.createCanvasPage(canvas.id, 'Second', human)!.page
    const away = actions.createFrame(canvas.id, { name: 'Away', html: '', pageId: second.id }, human)!
    /* as a frame stored before pages: the server counts it on the first page, its row has no page */
    delete store.getFrame(legacy.id)!.pageId
    const created = await bothHosts(
      () => ({ type: 'create-frame', frameId: 'pending', input: { name: 'After legacy' }, by: human.name }),
      { type: 'create-frame', input: { name: 'After legacy' }, actor: human },
    )
    const id = (created.server as Frame).id
    if (created.actor.ok) created.actor.frame.id = id
    expectSameFrame(created, id)
    expect(frameOf(id).x).toBe(legacy.x + legacy.width + 80)
    expect(frameOf(id).z).toBeGreaterThan(legacy.z!)
    /* back to the first page: in front of every frame there, the legacy one included */
    const moved = await bothHosts(
      () => ({ type: 'write-frame', frameId: away.id, patch: { pageId: firstPage() }, by: human.name }),
      { type: 'write-frame', frameId: away.id, patch: { pageId: firstPage() }, actor: human },
    )
    expectSameFrame(moved, away.id)
    expect(frameOf(away.id).z).toBeGreaterThan(frameOf(id).z!)
  })

  it('refuses a page the canvas does not have, as the server does', async () => {
    const moved = await bothHosts(
      () => ({ type: 'write-frame', frameId: screen, patch: { name: 'Lost', pageId: 'nope' }, by: human.name }),
      { type: 'write-frame', frameId: screen, patch: { name: 'Lost', pageId: 'nope' }, actor: human },
    )
    expect(moved.server).toBeUndefined()
    expect(moved.actor).toEqual({ ok: false, missing: true })
    const created = await bothHosts(
      () => ({ type: 'create-frame', frameId: 'never', input: { name: 'Lost', pageId: 'nope' }, by: human.name }),
      { type: 'create-frame', input: { name: 'Lost', pageId: 'nope' }, actor: human },
    )
    expect(created.server).toBeUndefined()
    expect(created.actor).toEqual({ ok: false, missing: true })
  })

  it('refuses a create of an id the canvas already holds, and writes nothing', () => {
    const db = mirrored()
    const before = dump(db)
    const actorStore = new ActorCommandStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!))
    const again = { type: 'create-frame', frameId: screen, input: { name: 'Again', html: '<p>x</p>' }, by: 'Ada' }
    expect(runFrameCommand(actorStore, again as FrameHtmlCommand)).toEqual({ ok: false, exists: true })
    expect(dump(db)).toEqual(before)
  })

  it.each([
    ['not an object', null],
    ['an unknown type', { type: 'delete-frame', frameId: 'f', by: 'Ada' }],
    ['no frame id', { type: 'write-frame', frameId: '', patch: {}, by: 'Ada' }],
    ['no writer', { type: 'write-frame', frameId: 'f', patch: {} }],
    ['an unknown surface', { type: 'write-frame', frameId: 'f', patch: {}, by: 'Ada', inline: 'web' }],
    ['a create without input', { type: 'create-frame', frameId: 'f', by: 'Ada' }],
    ['a create without a name', { type: 'create-frame', frameId: 'f', input: {}, by: 'Ada' }],
    [
      'a create with a field of the wrong kind',
      { type: 'create-frame', frameId: 'f', input: { name: 'n', x: 'a' }, by: 'Ada' },
    ],
    ['a write without a patch', { type: 'write-frame', frameId: 'f', by: 'Ada' }],
    ['a patch of an unknown field', { type: 'write-frame', frameId: 'f', patch: { approval: null }, by: 'Ada' }],
    ['a patch with HTML that is not text', { type: 'write-frame', frameId: 'f', patch: { html: 4 }, by: 'Ada' }],
    ['a patch with no finite number', { type: 'write-frame', frameId: 'f', patch: { width: Infinity }, by: 'Ada' }],
    [
      'an edit finding nothing',
      { type: 'edit-frame-html', frameId: 'f', find: '', replace: 'x', by: 'Ada', inline: 'mcp' },
    ],
    ['an edit replacing with no text', { type: 'edit-frame-html', frameId: 'f', find: 'a', by: 'Ada', inline: 'mcp' }],
    ['an edit with no surface', { type: 'edit-frame-html', frameId: 'f', find: 'a', replace: 'b', by: 'Ada' }],
  ])('refuses a command with %s before it reads anything', (_why, command) => {
    expect(() => checkFrameHtmlCommand(command)).toThrow(InvalidCommandError)
    const db = mirrored()
    const actorStore = new ActorCommandStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!))
    expect(() => runFrameCommand(actorStore, command as FrameHtmlCommand)).toThrow(InvalidCommandError)
  })

  it.each([
    ['none', undefined],
    ['storage switches that are not booleans', { leanFrames: 1, compactFrames: true, fonts: [], pages: ['p'] }],
    ['fonts that are not a list', { leanFrames: true, compactFrames: true, fonts: 'Inter', pages: ['p'] }],
    ['no pages', { leanFrames: true, compactFrames: true, fonts: [], pages: [] }],
    [
      'a parse limit that is not a number',
      { leanFrames: true, compactFrames: true, fonts: [], pages: ['p'], parseMs: 'x' },
    ],
  ])('refuses settings with %s', (_why, settings) => {
    expect(() => checkCommandSettings(settings)).toThrow(InvalidCommandError)
  })

  it('takes the settings the server builds', () => {
    expect(() => checkCommandSettings(dryRunSettingsFor(store.getCanvas(canvas.id)!))).not.toThrow()
  })

  describe('one element edited', () => {
    const TITLE = '<h1 data-doop-id="title0">Before</h1>'
    const around = (title: string) =>
      page(`<main>${title}<doop-use component="Badge" label="Open"></doop-use><p class='price'>From $10</p></main>`)
    const edit = (frameId: string, change: { element: string; html: string; was?: string }) =>
      bothHosts(() => ({ type: 'edit-element', frameId, ...change, by: human.name }), {
        type: 'edit-element',
        frameId,
        ...change,
        actor: human,
      })

    beforeEach(async () => {
      await runCanvasWrite(canvas.id, {
        type: 'write-frame',
        frameId: screen,
        patch: { html: around(TITLE) },
        actor: human,
      })
    })

    it('changes that element and nothing else, supplied with what it names', async () => {
      const before = frameOf(screen).html
      const now = '<h1 data-doop-id="title0" style="font-family: &quot;Brand Sans&quot;">After</h1>'
      const run = await edit(screen, { element: 'title0', html: now })
      expectSameFrame(run, screen)
      const { html } = frameOf(screen)
      expect(html).toContain('data-doop-fonts')
      const body = (document: string) => document.slice(document.indexOf('<body>'))
      expect(body(html)).toBe(body(before).replace(TITLE, now))
    })

    it('leaves the lock and the name that somebody has given it meanwhile', async () => {
      const marks = ' data-doop-locked="true" data-doop-name="Hero"'
      const marked = around(TITLE.replace('>Before', `${marks}>Before`))
      await runCanvasWrite(canvas.id, { type: 'write-frame', frameId: screen, patch: { html: marked }, actor: human })
      const run = await edit(screen, { element: 'title0', html: TITLE.replace('Before', 'After'), was: TITLE })
      expectSameFrame(run, screen)
      expect(frameOf(screen).html).toContain(`<h1 data-doop-id="title0"${marks}>After</h1>`)
    })

    it('writes nothing for an element that reads as asked, and says it is there', async () => {
      const version = frameOf(screen).updatedAt
      const run = await edit(screen, { element: 'title0', html: TITLE, was: '<h1>Long gone</h1>' })
      expectSameFrame(run, screen)
      expect(run.actor).toMatchObject({ ok: true, stored: null })
      expect(run.server).toMatchObject({ ok: true, frame: { id: screen } })
      expect(frameOf(screen).updatedAt).toBe(version)
    })

    it.each([
      ['gone', { element: 'other0', html: '<h1>After</h1>' }],
      ['changed', { element: 'title0', html: '<h1>After</h1>', was: '<h1>Something else</h1>' }],
      ['malformed', { element: 'title0', html: '<h1>After</h1><p>and more</p>' }],
    ])('refuses one that is %s', async (why, change) => {
      const before = { ...frameOf(screen) }
      const run = await edit(screen, change)
      expect(run.actor).toEqual({ ok: false, element: why })
      expect(run.server).toEqual({ ok: false, element: why })
      expect(frameOf(screen).html).toBe(before.html)
      expect(frameOf(screen).updatedAt).toBe(before.updatedAt)
    })

    it('answers a frame that is not there as any edit does', async () => {
      const run = await edit('nowhere', { element: 'title0', html: TITLE })
      expect(run.actor).toEqual({ ok: false, missing: true })
      expect(run.server).toEqual({ ok: false, missing: true })
    })

    it('folds a text of a main into its component', async () => {
      const label = /<b[^>]*badge-label[^>]*>/
      const named = frameOf(mains).html.replace(label, (tag) => tag.replace('>', ' data-doop-id="label0">'))
      await runCanvasWrite(canvas.id, { type: 'write-frame', frameId: mains, patch: { html: named }, actor: human })
      const { rev } = defs().find((def) => def.id === badge.id)!
      const text = /<b[^>]*data-doop-id="label0"[^>]*>[^<]*<\/b>/.exec(frameOf(mains).html)![0]
      const run = await edit(mains, { element: 'label0', html: text.replace(/>[^<]*</, '>Brand new<') })
      expectSameFrame(run, mains)
      expect(run.saved.map((def) => def.rev)).toEqual([rev + 1])
      expect(run.saved[0]!.template).toContain('Brand new')
      expect(run.saved[0]!.template).not.toContain('label0')
    })

    it.each([
      ['no element id', { element: 'TITLE!', html: TITLE }],
      ['no markup', { element: 'title0' }],
      ['what it was as something else', { element: 'title0', html: TITLE, was: 1 }],
    ])('is refused with %s', (_what, change) => {
      expect(() => checkFrameHtmlCommand({ type: 'edit-element', frameId: screen, by: 'Ada', ...change })).toThrow(
        InvalidCommandError,
      )
    })
  })

  describe('edit_frame_html', () => {
    const edit = (find: string, replace: string) =>
      bothHosts(() => ({ type: 'edit-frame-html', frameId: screen, find, replace, by: agent.name, inline: 'mcp' }), {
        type: 'edit-frame-html',
        frameId: screen,
        find,
        replace,
        actor: agent,
        inline: 'mcp',
      })

    beforeAll(async () => {
      const html = page(
        '<main style="color: var(--brand)"><h1>Edit me</h1><doop-use component="Badge" label="Alone"></doop-use></main>',
      )
      await runCanvasWrite(canvas.id, { type: 'write-frame', frameId: screen, patch: { html }, actor: human })
    })

    /** The frame in every form an agent may have read it in. */
    const formsOf = (frameId: string) => {
      const { components = [], tokens = [], tokenThemes: themes = [] } = store.getCanvas(canvas.id)!
      return frameForms(frameOf(frameId).html, { components, tokens, themes }, contextFor(canvas.id))
    }

    it('returns the same literal excerpt on a miss without changing the frame', async () => {
      const { compact } = formsOf(screen)
      const excerpt = /<doop-use [^>]+><\/doop-use>/.exec(compact)![0]
      const run = await edit('<doop-use component="Badge" label="Alone"></doop-use>', '')
      expect(run.server).toEqual({ ok: false, problem: { problem: 'not_found', excerpt } })
      expect(run.actor).toEqual(run.server)
      expect(formsOf(screen).compact).toBe(compact)
    })

    it('matches the compact form', async () => {
      const forms = formsOf(screen)
      expect(forms.compact).toContain('label="Alone"')
      expect(forms.stored).not.toContain('label="Alone"')
      const run = await edit('label="Alone"', 'label="Solo"')
      expect(run.server).toMatchObject({ ok: true })
      expectSameFrame(run, screen)
      expect(frameOf(screen).html).toContain('Solo')
    })

    it('matches the stored form', async () => {
      const forms = formsOf(screen)
      expect(forms.stored).toContain('badge-dot')
      expect(forms.compact).not.toContain('badge-dot')
      const run = await edit('<h1>Edit me</h1>', '<h1>Edited</h1><i class="badge-dot"></i>')
      expect(run.server).toMatchObject({ ok: true })
      expectSameFrame(run, screen)
    })

    it('matches the composed form', async () => {
      const { composed, stored, compact } = formsOf(screen)
      /* the end of the token block and the first of the design after it: only the composed
         document has the two side by side */
      const end = composed.indexOf('</style>', composed.indexOf('data-doop-tokens'))
      const find = composed.slice(end, end + 40)
      expect(stored).not.toContain(find)
      expect(compact).not.toContain(find)
      const run = await edit(find, find.replace('<style>', '<style>h1 { margin: 0 }'))
      expect(run.server).toMatchObject({ ok: true })
      expectSameFrame(run, screen)
      expect(frameOf(screen).html).toContain('h1 { margin: 0 }')
    })

    it('refuses an edit that only touches what the canvas supplies', async () => {
      const run = await edit('--brand:#e5484d', '--brand:#000000')
      expect(run.server).toEqual({ ok: false, problem: { problem: 'supplied' } })
      expect(run.actor).toEqual({ ok: false, problem: { problem: 'supplied' } })
    })

    it('refuses text that is not there, or is there twice', async () => {
      const missing = await edit('<h2>Nowhere</h2>', '')
      expect(missing.server).toEqual({ ok: false, problem: { problem: 'not_found' } })
      expect(missing.actor).toEqual(missing.server)
      const twice = await edit('<', '')
      expect(twice.actor).toEqual(twice.server)
      expect(twice.actor).toMatchObject({ ok: false, problem: { problem: 'ambiguous' } })
    })

    it('refuses an edit that adds inline data, and answers a frame that is not there', async () => {
      const inline = await edit('<h1>', `<h1><img src="${PNG}AAAA">`)
      const found = !inline.actor.ok && 'inline' in inline.actor ? inline.actor.inline : []
      expect(found).toHaveLength(1)
      expect(inline.server).toEqual({ ok: false, inline: describeInlineData(found, 'mcp') })
      const gone = await bothHosts(
        () => ({ type: 'edit-frame-html', frameId: 'gone', find: 'a', replace: 'b', by: agent.name, inline: 'mcp' }),
        { type: 'edit-frame-html', frameId: 'gone', find: 'a', replace: 'b', actor: agent, inline: 'mcp' },
      )
      expect(gone.server).toEqual({ ok: false, missing: true })
      expect(gone.actor).toEqual({ ok: false, missing: true })
    })
  })
})
