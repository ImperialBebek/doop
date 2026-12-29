import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import type { CustomFont } from '../shared/fonts.ts'
import type { TokenCommand, TokenCommandOutcome, TokenRename } from '../shared/tokenCommands.ts'
import type { Actor, Frame } from '../shared/types.ts'
import { frameRowOf, insertFrameRow, type SqlDatabase } from '../actors/actor-db/rows.ts'
import { ActorDefinitions } from '../actors/actorDefinitions.ts'
import { ActorTokenStore } from '../actors/actorTokenStore.ts'
import { actorDatabase, sqliteUnavailable } from './actorSqlite.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'
import { DOOP_ATTR } from '../shared/doopAttrs.ts'

/* the activity lines the server writes: how many frames a token write restyled is in them */
const activity = vi.hoisted(() => [] as string[])
vi.mock('../server/db/persist.ts', async () =>
  (await import('./support/persistStandIn.ts')).persistStandIn({
    saveActivity: (_rows, _canvasId, item) => void activity.push(item.message),
  }),
)
/* a library font named only through a font token: a frame gets its face once the token is there */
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
const { runCanvasWrite } = await import('../server/canvas/canvasWrites.ts')
const { restingHtml } = await import('../server/canvas/frames/frameRest.ts')
const { dryRunSettingsFor } = await import('../server/canvas/actor/actorDryRun.ts')
const { normalizeFrameFields } = await import('../shared/frameFields.ts')
const { checkTokenCommand, mayRestyle, restyledHtml, restylesNoFrame, runTokenCommand } =
  await import('../shared/tokenCommands.ts')
const { InvalidCommandError, checkCommandObject } = await import('../shared/frameCommands.ts')
const { checkDryRun } = await import('../actors/actorCommandStore.ts')
const { canvasSupplies } = await import('../server/canvas/frames/canvasFaces.ts')
const { lostUsePlaceholder } = await import('../shared/componentEngine.ts')

/* The design token commands of the canvas write entry, run twice from the same state: by the
   server's local host (its actions over shared/tokenCommands.ts, as every token write runs
   today) and by a canvas actor's dry run (the same commands over actors/actorTokenStore.ts, on a
   SQLite with the actor's schema holding what the server would have saved there), rolled back
   as `CanvasActor.dryRun` rolls it back. Both must give the same results, tokens and themes,
   restyle the same frames to the same HTML and stored source, and refuse the same lists; and
   the dry run must leave the actor's rows and the definitions it holds as they were.
   tests/actorPreparedWrite.test.ts runs a token dry run inside a real actor. */

if (sqliteUnavailable) console.warn(`[skipped] ${sqliteUnavailable}`)

const human: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }

const canvas = store.createCanvas('token command parity', 'ada')
const defs = () => store.getComponents(canvas.id)
const frames = () => store.getCanvas(canvas.id)!.frames

/** The canvas as its actor would hold it now. */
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
  for (const frame of frames()) {
    const { html, rendered: _rendered, ...fields } = frame
    insertFrameRow(db, { ...frameRowOf(fields), html: restingHtml(html, defs()) })
  }
  return db
}

const TABLES = ['frames', 'components', 'component_revisions', 'design_tokens', 'canvas_settings']
const dump = (db: SqlDatabase) =>
  Object.fromEntries(TABLES.map((table) => [table, db.exec(`SELECT * FROM ${table} ORDER BY rowid`)]))

/** JSON as it round-trips: an unset field (undefined) and a missing one are the same. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

let clock = 1_950_000_000_000

interface Run {
  actor: TokenCommandOutcome
  server: unknown
  /** the frames the dry run would restyle, and those the server did (by version) */
  restyled: string[]
  changed: string[]
  /** how many frames the server's activity line says it restyled */
  logged: number
  /** the frames the dry run read rendered */
  rendered: string[]
  /** the definitions the dry run would save (a rename's revisions) */
  saved: ComponentDef[]
}

/**
 * The same command on both hosts, at the same moment: the actor's dry run on the canvas as it
 * is now (and, before it is rolled back, what it wrote to the rows), then the server's write.
 */
async function bothHosts(command: TokenCommand, forServer: Parameters<typeof runCanvasWrite>[1]): Promise<Run> {
  await propagation.whenIdle()
  clock += 1000
  vi.spyOn(Date, 'now').mockReturnValue(clock)
  const db = mirrored()
  const definitions = new ActorDefinitions(db)
  const held = definitions.read()
  const before = dump(db)
  const versions = new Map(frames().map((frame) => [frame.id, frame.updatedAt]))

  db.exec('BEGIN')
  const tokenStore = new ActorTokenStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!), {
    definitions,
  })
  const actor = runTokenCommand(tokenStore, command)
  /* what the command wrote, read back inside its transaction */
  const tokenRows = db.exec<{ name: string; token: string }>('SELECT name, token FROM design_tokens ORDER BY rowid')
  const themeRow = db.exec<{ value: string }>("SELECT value FROM canvas_settings WHERE key = 'tokenThemes'")[0]
  const frameRows = new Map(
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

  activity.length = 0
  const server = await runCanvasWrite(canvas.id, forServer).catch((error: unknown) => error)
  vi.restoreAllMocks()

  if (actor.ok) {
    /* the tokens and themes kept here and written to the rows are the server's */
    expect(plain(tokenStore.tokens())).toEqual(plain(store.getTokens(canvas.id)))
    expect([...tokenStore.themes()]).toEqual(store.getTokenThemes(canvas.id))
    const rows = Object.fromEntries(tokenRows.map((row) => [row.name, JSON.parse(row.token) as unknown]))
    expect(rows).toEqual(Object.fromEntries(store.getTokens(canvas.id).map((token) => [token.name, plain(token)])))
    const themes = store.getTokenThemes(canvas.id)
    /* no themes is no row, as the server's content flush leaves it */
    if (themes.length) expect(JSON.parse(themeRow!.value)).toEqual(themes)
    else expect(themeRow).toBeUndefined()
  }
  /* every frame the dry run restyled the server wrote, to the same HTML, fields and source */
  for (const [id, restyled] of tokenStore.restyled) {
    const frame = store.getFrame(id)!
    expect(restyled.html).toBe(frame.html)
    expect(restyled.frame).toEqual(fieldsOf(frame))
    expect(restyled.stored).toBe(restingHtml(frame.html, defs()))
    expect(frameRows.get(id)).toMatchObject({ html: restyled.stored, updatedAt: frame.updatedAt })
  }
  const changed = frames()
    .filter((frame) => versions.get(frame.id) !== frame.updatedAt)
    .map((frame) => frame.id)
  const logged = /\((\d+) frames? restyled\)/.exec(activity.at(-1) ?? '')?.[1]
  return {
    actor,
    server,
    restyled: [...tokenStore.restyled.keys()].sort(),
    changed: changed.sort(),
    logged: Number(logged ?? 0),
    rendered: [...tokenStore.rendered],
    saved: [...tokenStore.saved],
  }
}

function fieldsOf(frame: Frame) {
  const { html: _html, rendered: _rendered, ...fields } = frame
  return normalizeFrameFields(fields)
}

/** The two hosts agreed: the same answer, the same frames, the same count. */
function expectSame(run: Run) {
  expect(run.actor.ok).toBe(true)
  if (!run.actor.ok) return
  const server = run.server as { results?: unknown; themes?: unknown }
  if (run.actor.type === 'set-token-themes') expect(run.actor.themes).toEqual(server.themes)
  else expect(run.actor.results).toEqual(server.results)
  expect(run.restyled).toEqual(run.changed)
  expect(run.actor.restyled).toBe(run.logged)
}

const page = (body: string, theme = '') =>
  `<!doctype html><html${theme ? ` data-doop-theme="${theme}"` : ''}><head><style>h1 { color: var(--brand) }</style></head><body>${body}</body></html>`
const BADGE = '<span class="badge"><b class="badge-label" data-doop-prop="label">New</b></span>'

describe.skipIf(!!sqliteUnavailable)('a design token command run by the server and as a canvas actor’s dry run', () => {
  let themed: string
  let plainFrame: string
  let broken: string

  beforeAll(async () => {
    actions.setTokenThemes(canvas.id, ['dark'], human)
    actions.createTokens(
      canvas.id,
      [
        { name: '--brand', type: 'color', value: '#e5484d', themes: { dark: '#ff6b6b' } },
        { name: '--space', type: 'spacing', value: '12px' },
        { name: '--accent', type: 'color', value: 'var(--brand)' },
        { name: '--ring', type: 'color', value: 'color-mix(in srgb, var(--brand) 40%, white)' },
      ],
      human,
    )
    await createComponentFromHtml(
      canvas.id,
      { name: 'Badge', html: BADGE, css: '.badge { padding: var(--space); color: var(--brand) }' },
      human,
    )
    themed = actions.createFrame(
      canvas.id,
      {
        name: 'Themed',
        html: page(
          '<main style="padding: var(--space); border-color: var(--accent)"><h1>Hi</h1><doop-use component="Badge" label="One"></doop-use></main>',
          'dark',
        ),
      },
      human,
    )!.id
    plainFrame = actions.createFrame(canvas.id, { name: 'Plain', html: '<main><p>No tokens</p></main>' }, human)!.id
    actions.createFrame(
      canvas.id,
      { name: 'Font', html: '<main style="font-family: var(--font-brand)"><p>Type</p></main>' },
      human,
    )
    /* on another page, a frame whose component is gone: memory holds it with a placeholder */
    const second = actions.createCanvasPage(canvas.id, 'Second', human)!.page
    broken = actions.createFrame(canvas.id, { name: 'Broken', html: '', pageId: second.id }, human)!.id
    store.getFrame(broken)!.html = page(
      `<main style="color: var(--brand)">${lostUsePlaceholder('<doop-use component="Gone" label="Lost"></doop-use>', 'Gone')}</main>`,
    )
    await propagation.whenIdle()
  })
  afterEach(() => vi.restoreAllMocks())

  it('creates tokens, each entry checked in-band, declaring a theme one names', async () => {
    const tokens = [
      { name: 'color highlight', type: 'color', value: '#ffd60a', themes: { contrast: '#000' } },
      { name: '--brand', type: 'color', value: '#000' },
      { name: '--bad name!', type: 'color', value: '#000' },
      { name: '--odd', type: 'shade', value: '#000' },
      { name: '--semi', type: 'color', value: 'red; color: blue' },
      { name: '--ghost', type: 'color', value: 'var(--missing)' },
      { name: '--themed', type: 'color', value: '#000', themes: { Dark: '#fff' } },
      { name: '--long', type: 'color', value: '#000', description: 'x'.repeat(2000) },
      'not an entry',
    ]
    const run = await bothHosts(
      { type: 'create-tokens', tokens, by: human.name },
      { type: 'create-tokens', tokens, actor: human },
    )
    expectSame(run)
    expect(run.actor.ok && run.actor.type !== 'set-token-themes' && run.actor.results.map((r) => r.result)).toEqual([
      'created',
      ...Array(8).fill('error'),
    ])
    expect(store.getTokenThemes(canvas.id)).toEqual(['dark', 'contrast'])
  })

  it('restyles a frame that named a token before it existed (a font face comes with it)', async () => {
    const tokens = [{ name: '--font-brand', type: 'fontFamily', value: '"Brand Sans", sans-serif' }]
    const run = await bothHosts(
      { type: 'create-tokens', tokens, by: human.name },
      { type: 'create-tokens', tokens, actor: human },
    )
    expectSame(run)
    expect(run.changed).toHaveLength(1)
    expect(store.getFrame(run.changed[0]!)!.html).toContain('data-doop-fonts')
  })

  it('changes a value, and writes no frame where frames are stored lean', async () => {
    const edits = [{ name: '--brand', value: '#0055ff', themes: { dark: '#88aaff', contrast: '#ffffff' } }]
    const run = await bothHosts(
      { type: 'set-tokens', edits, by: human.name },
      { type: 'set-tokens', edits, actor: human },
    )
    expectSame(run)
    expect(run.changed).toEqual([])
    /* naming no font, the write reads no frame at all */
    expect(run.rendered).toEqual([])
  })

  it('reads no frame for a token that names no font, however many frames name `var()`', async () => {
    const tokens = [{ name: '--row-hover', type: 'color', value: 'color-mix(in srgb, var(--brand) 8%, transparent)' }]
    const run = await bothHosts(
      { type: 'create-tokens', tokens, by: human.name },
      { type: 'create-tokens', tokens, actor: human },
    )
    expectSame(run)
    expect(run.changed).toEqual([])
    expect(run.rendered).toEqual([])
  })

  it('restyles a frame for a font a new token reaches only through an alias', async () => {
    const titled = actions.createFrame(
      canvas.id,
      { name: 'Title', html: '<main style="font-family: var(--font-title)"><h1>Title</h1></main>' },
      human,
    )!.id
    await propagation.whenIdle()
    expect(store.getFrame(titled)!.html).not.toContain('data-doop-fonts')
    const tokens = [{ name: '--font-title', type: 'fontFamily', value: 'var(--font-brand)' }]
    const run = await bothHosts(
      { type: 'create-tokens', tokens, by: human.name },
      { type: 'create-tokens', tokens, actor: human },
    )
    expectSame(run)
    expect(run.changed).toContain(titled)
    expect(store.getFrame(titled)!.html).toContain('data-doop-fonts')
  })

  it('rewrites every frame naming a changed token where frames are stored with their blocks', async () => {
    stubEnv('DOOP_LEAN_FRAME_STORAGE', 'false')
    try {
      const edits = [{ name: '--space', value: '14px' }]
      const run = await bothHosts(
        { type: 'set-tokens', edits, by: human.name },
        { type: 'set-tokens', edits, actor: human },
      )
      expectSame(run)
      expect(run.changed).toContain(themed)
      expect(store.getFrame(themed)!.html).toContain('--space:14px')
    } finally {
      unstubAllEnvs()
    }
  })

  it('refuses edits it cannot make, each in-band, and writes the rest', async () => {
    const edits = [
      { name: '--nothing', value: '#000' },
      { name: '--brand', type: 'shade' as never },
      { name: '--brand', value: '{}' },
      { name: '--brand', value: 'var(--brand)' },
      { name: '--brand', value: 'var(--accent)' },
      { name: '--space', newName: '--bad name!' },
      { name: '--space', newName: '--brand' },
      { name: '--space', themes: 'dark' as never },
      { name: '--brand', delete: true },
      { name: '--space', value: '16px', order: 0.5, description: '  Base   unit ' },
    ]
    const run = await bothHosts(
      { type: 'set-tokens', edits, by: human.name },
      { type: 'set-tokens', edits, actor: human },
    )
    expectSame(run)
    expect(run.actor.ok && run.actor.type === 'set-tokens' && run.actor.results.at(-1)).toEqual({
      name: '--space',
      result: 'updated',
    })
  })

  it('renames a token: its aliases and references follow, and every frame naming it is rewritten', async () => {
    const edits = [{ name: '--brand', newName: '--primary' }]
    const run = await bothHosts(
      { type: 'set-tokens', edits, by: human.name },
      { type: 'set-tokens', edits, actor: human },
    )
    expectSame(run)
    expect(run.changed).toContain(themed)
    expect(run.changed).not.toContain(plainFrame)
    /* a frame whose text could not change is not rendered at all */
    expect(run.rendered).toContain(themed)
    expect(run.rendered).not.toContain(plainFrame)
    /* the rename's pass wrote the frame, and the restyle after it reads what it wrote */
    expect(run.rendered.filter((id) => id === themed)).toHaveLength(1)
    expect(store.getFrame(themed)!.html).toContain('var(--primary)')
    /* the frame with a lost reference is restyled as the server restyles it, and stored with
       the reference back in place of its placeholder */
    expect(run.changed).toContain(broken)
    expect(store.getFrame(broken)!.html).toContain(DOOP_ATTR.lostUse)
    expect(restingHtml(store.getFrame(broken)!.html, defs())).toContain('<doop-use component="Gone"')
    expect(store.getTokens(canvas.id).find((t) => t.name === '--accent')?.value).toBe('var(--primary)')
    expect(store.getTokens(canvas.id).find((t) => t.name === '--ring')?.value).toContain('var(--primary)')
    /* the Badge's rules name it: both hosts give it the same revision, with the new name */
    const badge = defs().find((def) => def.name === 'Badge')!
    expect(badge.rawCss).toContain('color: var(--primary)')
    expect(run.saved.map((def) => def.id)).toEqual([badge.id])
    const { updatedAt: _at, history: _history, ...revised } = run.saved[0]!
    expect(plain(revised)).toEqual(plain({ ...badge, updatedAt: undefined, history: undefined }))
  })

  it('keeps sign-off and the last author on a frame a rename rewrites', async () => {
    actions.setFrameApproval(themed, true, { id: 'bea', name: 'Bea' })
    const { updatedBy: author, updatedAt: version } = store.getFrame(themed)!
    const edits = [{ name: '--primary', newName: '--brand' }]
    const run = await bothHosts(
      { type: 'set-tokens', edits, by: human.name },
      { type: 'set-tokens', edits, actor: human },
    )
    expectSame(run)
    expect(run.changed).toContain(themed)
    expect(store.getFrame(themed)!.approval?.status).toBe('ready_for_dev')
    /* an annotation, not an edit by whoever renamed the token: the author stays and the
       version moves one step, not to now (both hosts, `expectSame`) */
    expect(author).not.toBe(human.name)
    expect(store.getFrame(themed)).toMatchObject({ updatedBy: author, updatedAt: version + 1 })
  })

  it('deletes a token nothing aliases', async () => {
    const edits = [
      { name: '--accent', delete: true },
      { name: '--highlight', delete: true },
    ]
    const run = await bothHosts(
      { type: 'set-tokens', edits, by: human.name },
      { type: 'set-tokens', edits, actor: human },
    )
    expectSame(run)
    expect(store.getTokens(canvas.id).map((t) => t.name)).not.toContain('--accent')
  })

  it('renames a theme: tokens’ values move, and every frame switched to it is rewritten', async () => {
    const command = { themes: ['night', 'contrast'], renames: [{ from: 'dark', to: 'night' }] }
    const run = await bothHosts(
      { type: 'set-token-themes', ...command, by: human.name },
      { type: 'set-token-themes', ...command, actor: human },
    )
    expectSame(run)
    expect(run.changed).toEqual([themed])
    expect(store.getFrame(themed)!.html).toContain('data-doop-theme="night"')
    expect(store.getTokens(canvas.id).find((t) => t.name === '--brand')?.themes).toHaveProperty('night')
  })

  it('reorders and drops themes, taking a dropped theme’s values with it', async () => {
    const command = { themes: ['Night', 'night', 'sepia'] }
    const run = await bothHosts(
      { type: 'set-token-themes', ...command, by: human.name },
      { type: 'set-token-themes', ...command, actor: human },
    )
    expectSame(run)
    expect(store.getTokenThemes(canvas.id)).toEqual(['night', 'sepia'])
    expect(store.getTokens(canvas.id).find((t) => t.name === '--brand')?.themes).not.toHaveProperty('contrast')
  })

  it('answers the same list unchanged, and writes nothing', async () => {
    const command = { themes: ['night', 'sepia'] }
    const run = await bothHosts(
      { type: 'set-token-themes', ...command, by: human.name },
      { type: 'set-token-themes', ...command, actor: human },
    )
    expectSame(run)
    expect(run.actor).toMatchObject({ changed: false, restyled: 0 })
  })

  it('swaps two tokens in one batch, an instance whose markup names one following its component', async () => {
    actions.createTokens(
      canvas.id,
      [
        { name: '--ink-a', type: 'color', value: '#111111' },
        { name: '--ink-b', type: 'color', value: '#222222' },
      ],
      human,
    )
    await createComponentFromHtml(
      canvas.id,
      {
        name: 'Swatch',
        html: '<span class="swatch" style="color: var(--ink-a)">Ink</span>',
        css: '.swatch { margin: 0 }',
      },
      human,
    )
    const swatched = actions.createFrame(
      canvas.id,
      { name: 'Swatched', html: page('<main><doop-use component="Swatch"></doop-use></main>') },
      human,
    )!.id
    const edits = [
      { name: '--ink-a', newName: '--ink-swap' },
      { name: '--ink-b', newName: '--ink-a' },
      { name: '--ink-swap', newName: '--ink-b' },
    ]
    const run = await bothHosts(
      { type: 'set-tokens', edits, by: human.name },
      { type: 'set-tokens', edits, actor: human },
    )
    expectSame(run)
    expect(run.changed).toContain(swatched)
    /* the instance follows its definition, renamed once, with nothing filed as an override */
    const html = store.getFrame(swatched)!.html
    expect(defs().find((def) => def.name === 'Swatch')!.template).toContain('var(--ink-b)')
    expect(html).toContain('color: var(--ink-b)')
    expect(html).not.toContain('data-doop-overrides')
  })

  it('reads each frame once for a batch that renames a token and sets a font', async () => {
    actions.createTokens(canvas.id, [{ name: '--face', type: 'fontFamily', value: 'Georgia, serif' }], human)
    const edits = [
      { name: '--ink-b', newName: '--ink-c' },
      { name: '--face', value: 'Inter, sans-serif' },
    ]
    const run = await bothHosts(
      { type: 'set-tokens', edits, by: human.name },
      { type: 'set-tokens', edits, actor: human },
    )
    expectSame(run)
    /* the rename's pass composes every frame with the new font too: no second pass for it */
    expect(run.rendered.length).toBeGreaterThan(0)
    expect(new Set(run.rendered).size).toBe(run.rendered.length)
  })

  it.each([
    ['themes that are not a list', { themes: 'dark' }],
    ['renames that are not a list', { themes: [], renames: {} }],
    ['an invalid theme name', { themes: ['Dark Mode'] }],
    ['the default theme', { themes: ['default'] }],
    ['a rename of a theme that is not there', { themes: ['x'], renames: [{ from: 'dusk', to: 'x' }] }],
    ['a rename onto a theme that is there', { themes: ['night'], renames: [{ from: 'sepia', to: 'night' }] }],
    ['a rename to no name', { themes: ['night'], renames: [{ from: 'sepia' }] }],
    ['too many themes', { themes: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }],
  ])('refuses %s as the server does, writing nothing', async (_why, command) => {
    const before = plain(store.getTokens(canvas.id))
    const run = await bothHosts(
      { type: 'set-token-themes', ...command, by: human.name },
      { type: 'set-token-themes', ...command, actor: human },
    )
    expect(run.server).toBeInstanceOf(actions.TokenThemesError)
    expect(run.actor).toEqual({ ok: false, themes: (run.server as Error).message })
    expect(plain(store.getTokens(canvas.id))).toEqual(before)
    expect(run.changed).toEqual([])
  })

  it.each([
    ['not an object', null],
    ['an unknown type', { type: 'drop-tokens', by: 'Ada' }],
    ['no writer', { type: 'create-tokens', tokens: [] }],
    ['a create with no list', { type: 'create-tokens', tokens: {}, by: 'Ada' }],
    ['a set with no list', { type: 'set-tokens', edits: 'all', by: 'Ada' }],
    ['a set with an entry that is not an object', { type: 'set-tokens', edits: ['--brand'], by: 'Ada' }],
  ])('refuses a command with %s before it reads anything', (_why, command) => {
    expect(() => checkTokenCommand(command)).toThrow(InvalidCommandError)
    expect(() => checkDryRun(command, dryRunSettingsFor(store.getCanvas(canvas.id)!))).toThrow(InvalidCommandError)
  })

  it.each([
    ['null', null],
    ['a number', 42],
    ['a list', [{ type: 'set-tokens' }]],
    ['an object with no type', { by: 'Ada' }],
    ['an object with a type that is not text', { type: 7, by: 'Ada' }],
  ])('refuses %s as a dry run’s command, whatever kind it would have been', (_why, command) => {
    expect(() => checkCommandObject(command)).toThrow(InvalidCommandError)
    expect(() => checkDryRun(command, dryRunSettingsFor(store.getCanvas(canvas.id)!))).toThrow(InvalidCommandError)
  })

  it('never skips a frame the restyle would change (the filter is no narrower than the rule)', () => {
    const supplies = canvasSupplies(store.getCanvas(canvas.id)!)
    const source = { components: defs(), supplies, leanFrames: true }
    const renames: TokenRename[][] = [
      [],
      [{ kind: 'token', from: '--brand', to: '--primary' }],
      [{ kind: 'theme', from: 'night', to: 'dusk' }],
      [
        { kind: 'token', from: '--brand', to: '--primary' },
        { kind: 'theme', from: 'night', to: 'dusk' },
      ],
    ]
    const documents = [
      ...frames().map((frame) => frame.html),
      ...frames().map((frame) => restingHtml(frame.html, defs())),
      '<main><p>No tokens</p></main>',
      '<main><p style="font-family: &quot;Brand   Sans&quot;">Library family, spaced</p></main>',
      '<main><p style="font-family: Inter">Hosted family</p></main>',
      '<html data-doop-theme="night"><body><p>Themed only</p></body></html>',
      '<html><head><style data-doop-tokens>:root{--x:1px}</style></head><body><p>Stale block</p></body></html>',
    ]
    for (const batch of renames)
      for (const html of documents)
        if (!mayRestyle(html, batch, supplies))
          expect(
            restyledHtml(
              html,
              batch.map((rename) => ({ rename, marks: [] })),
              source,
            ),
          ).toBeNull()
    expect(mayRestyle('<main><p>No tokens</p></main>', [], supplies)).toBe(false)
  })

  it('skips every frame only for a write that renames nothing and names no font, where frames are lean', () => {
    const supplies = canvasSupplies(store.getCanvas(canvas.id)!)
    const skips = (cause: Parameters<typeof restylesNoFrame>[0], lean = true) => restylesNoFrame(cause, supplies, lean)
    expect(skips({ values: ['#0055ff', 'color-mix(in srgb, var(--brand) 40%, white)', '12px'] })).toBe(true)
    expect(skips({ values: [] })).toBe(true)
    /* a library family, a hosted one, quoted or bare, and one reached through an alias */
    expect(skips({ values: ['"Brand Sans", sans-serif'] })).toBe(false)
    expect(skips({ values: ['Inter, sans-serif'] })).toBe(false)
    expect(skips({ values: ['var(--font-brand)'] })).toBe(false)
    expect(skips({ renames: [{ rename: { kind: 'token', from: '--brand', to: '--primary' }, marks: [] }] })).toBe(false)
    expect(skips({ values: ['#0055ff'] }, false)).toBe(false)
  })
})
