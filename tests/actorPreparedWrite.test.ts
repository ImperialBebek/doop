import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { actors } from '../server/canvas/actor/actorClient.ts'
import type { ComponentDef } from '../shared/components.ts'
import type { Actor } from '../shared/types.ts'
import type { ActorFrame, ActorSeed, DryRunLibrary, DryRunLibraryFields, RenderOptions } from '../actors/actor'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { createComponentFromHtml } = await import('../server/canvas/frames/frameComponents.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { prepareFrameHtml } = await import('../server/canvas/components/components.ts')
const { storedHtml } = await import('../server/canvas/frames/frameCompose.ts')
const { restingHtml } = await import('../server/canvas/frames/frameRest.ts')
const { canvasPages } = await import('../shared/pages.ts')
const { baseDigest } = await import('../shared/streamCommands.ts')

/* The frame-write pipeline inside a real canvas actor, over `this.db` (`CanvasActor.dryRun`
   of a `write-frame` command, rolled back), held against the server preparing the same write
   from the same state. On the local actor runtime (`bun run test:actors`; skipped without
   one). tests/actorWriteStore.test.ts holds the same store against the server write by
   write, and tests/actorCommands.test.ts the commands, with the ids a write mints made the
   same on both sides; here they are minted in two processes, so ids are compared by where
   they stand, not by value. */

const ACTORS = !!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL
const SETTINGS = { leanFrames: true, compactFrames: true }
const human: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }

const BADGE =
  '<span class="badge"><i class="badge-dot"></i><b class="badge-label" data-doop-prop="label">New</b></span>'
const CARD =
  '<article class="card"><h3 class="card-title" data-doop-prop="title">Title</h3><div class="card-body" data-doop-slot="body"><p>Body</p></div><footer><doop-use component="Badge" label="Open"></doop-use></footer></article>'
const SCREEN =
  '<main><doop-use component="Card" title="One"><p>Slot copy</p><doop-use component="Badge" label="In the slot"></doop-use></doop-use><doop-use component="Badge" label="Alone"></doop-use><p>Plain markup</p></main>'

/** Element ids are minted where the write runs: each replaced by the order it first appears in. */
function byPlace(html: string): string {
  const seen = new Map<string, number>()
  return html.replace(/(data-doop-id|\sid)="([a-z0-9]{6})"/g, (_match, attr: string, id: string) => {
    if (!seen.has(id)) seen.set(id, seen.size)
    return `${attr}="#${seen.get(id)}"`
  })
}

const undated = ({ updatedAt: _updatedAt, ...def }: ComponentDef) => def

describe.skipIf(!ACTORS)('a frame write prepared inside the canvas actor', { timeout: 120_000 }, () => {
  const canvas = store.createCanvas('prepared in the actor', 'ada')
  /* a fresh actor for every mirror: an actor is written only by commands now, so each state a test
     needs is seeded into one of its own */
  let actor = actors.CanvasActor.get(`prepared-${randomUUID()}`)
  const defs = () => store.getComponents(canvas.id)
  const html = (frameId: string) => store.getFrame(frameId)!.html
  let screen: string

  const stored = (id: string, markup: string): ActorFrame => ({
    id,
    canvasId: canvas.id,
    name: id,
    x: 0,
    y: 0,
    width: 1440,
    height: 900,
    html: markup,
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'Ada',
  })
  /** The canvas as the server holds it, seeded into a fresh actor: every definition, every frame at
   *  rest, and what a test adds beside them. */
  const mirror = async (extra: Partial<ActorSeed> = {}) => {
    actor = actors.CanvasActor.get(`prepared-${randomUUID()}`)
    const seeded = await actor.seed(
      {
        frames: [
          ...store.getCanvas(canvas.id)!.frames.map((frame) => stored(frame.id, restingHtml(html(frame.id), defs()))),
          ...(extra.frames ?? []),
        ],
        components: defs().map(({ history: _history, ...def }) => ({
          id: def.id,
          rev: def.rev,
          updatedAt: def.updatedAt,
          def,
        })),
        revisions: defs().flatMap((def) =>
          def.history.map((snapshot) => ({ componentId: def.id, rev: snapshot.rev, snapshot: { ...snapshot } })),
        ),
        tokens: extra.tokens ?? [],
        settings: extra.settings ?? {},
      },
      { seedId: 'mirror', done: true },
    )
    if (seeded.refused) throw new Error('a fresh actor held something')
  }

  /** A whole-HTML write of a frame, as the actor's dry run answers it: refused only by
   *  rejecting (its parse budget), so any other refusal fails the test. */
  const dryWrite = async (
    frameId: string,
    html: string,
    settings: typeof SETTINGS & RenderOptions,
    library: DryRunLibraryFields = {},
  ) => {
    const answer = await actor.dryRun(
      { type: 'write-frame', frameId, patch: { html }, by: 'Ada', ...library },
      { ...settings, fonts: [], pages: canvasPages(store.getCanvas(canvas.id)!).map((page) => page.id) },
    )
    if (!answer.ok) throw new Error(`refused: ${answer.refusal.kind}`)
    if ('kind' in answer) throw new Error('not a frame command’s answer')
    return answer
  }

  beforeAll(async () => {
    await createComponentFromHtml(canvas.id, { name: 'Badge', html: BADGE, css: '.badge { padding: 4px }' }, human)
    await createComponentFromHtml(canvas.id, { name: 'Card', html: CARD, css: '.card { border: 1px solid }' }, human)
    screen = actions.createFrame(canvas.id, { name: 'Screen', html: '' }, human)!.id
    await propagation.whenIdle()
    await mirror()
  })

  /** What the server's write keeps in memory of a prepared document, and what its row holds. */
  const asKept = (prepared: string) => {
    const kept = storedHtml(canvas.id, prepared)
    return { html: kept, stored: restingHtml(kept, defs()) }
  }

  it('writes nested references out as the server does, and stores them as the server would', async () => {
    const inActor = await dryWrite(screen, SCREEN, SETTINGS)
    const onServer = prepareFrameHtml(canvas, screen, SCREEN, 'Ada', html(screen))
    const kept = asKept(onServer.html)
    expect(inActor.issues).toEqual(onServer.issues)
    expect(inActor.tooLarge).toBe(false)
    expect(inActor.html).not.toContain('<doop-use')
    /* lean storage: the components' stylesheets are not the frame's to hold */
    expect(inActor.html).not.toContain('data-doop-component-css')
    expect(byPlace(inActor.html!)).toBe(byPlace(kept.html))
    expect(byPlace(inActor.stored!)).toBe(byPlace(kept.stored))
    expect(inActor.stored).toContain('<doop-use')
    expect(inActor).toMatchObject({
      htmlLength: inActor.html!.length,
      storedLength: inActor.stored!.length,
      changed: [],
      moved: [],
      savedIds: [],
      saved: [],
    })
  })

  it('reports a component the canvas does not have', async () => {
    const incoming = '<main><doop-use component="Nowhere" label="x"></doop-use></main>'
    /* a name a workspace library may publish: the server resolves it, the actor cannot */
    await expect(dryWrite(screen, incoming, SETTINGS)).rejects.toThrow('refused: needs')
    const inActor = await dryWrite(screen, incoming, SETTINGS, { libraryChecked: true })
    expect(inActor.issues).toEqual(prepareFrameHtml(canvas, screen, incoming, 'Ada', html(screen)).issues)
    expect(inActor.issues.map((issue) => issue.code)).toEqual(['unknown_component'])
  })

  it('answers only the sizes of a write too large for one answer', async () => {
    /* large by its plain markup, which costs the engine little, and with the budget a
       caller may hand over: the full suite runs many files at once on one machine */
    const filler = '<p>Plain copy of no component.</p>'.repeat(120_000)
    const incoming = `<main><doop-use component="Card" title="One"></doop-use>${filler}</main>`
    const inActor = await dryWrite(screen, incoming, { ...SETTINGS, parseMs: 30_000 })
    expect(inActor.tooLarge).toBe(true)
    expect(inActor.htmlLength).toBeGreaterThan(3_500_000)
    expect(inActor.storedLength).toBeLessThan(inActor.htmlLength)
    expect(inActor).not.toHaveProperty('html')
    expect(inActor).not.toHaveProperty('stored')
    expect(inActor).not.toHaveProperty('saved')
    expect(inActor.issues).toEqual([])
  })

  it('refuses a write that needs more parsing than its budget, and writes nothing', async () => {
    const before = await actor.index()
    await expect(dryWrite(screen, SCREEN, { ...SETTINGS, parseMb: 0.00001 })).rejects.toThrow(/more HTML parsed/)
    expect(await actor.index()).toEqual(before)
  })

  it('starts every dry run on a budget of its own, whatever the call before it used up', async () => {
    /* a read that goes over its budget on every frame, the screen's stored references included */
    await mirror({
      frames: [
        stored('spent', restingHtml(asKept(prepareFrameHtml(canvas, screen, SCREEN, 'Ada', '').html).html, defs())),
      ],
    })
    const spent = await actor.renderedFrames(['spent'], { parseMb: 0.00001 })
    expect(spent.failed.map((failure) => failure.id)).toEqual(['spent'])
    /* the dry run reads that same frame before it prepares anything */
    const inActor = await dryWrite('spent', SCREEN, SETTINGS)
    expect(inActor.issues).toEqual([])
    expect(inActor.html).not.toContain('data-doop-lost-use')
  })

  it('refuses a write whose frame it cannot read within the budget, rather than compare it with placeholders', async () => {
    const held = asKept(prepareFrameHtml(canvas, screen, SCREEN, 'Ada', '').html)
    await mirror({ frames: [stored('held', held.stored)] })
    /* a write with nothing of a component in it parses nothing but the frame as it stands */
    const plain = '<main><p>Nothing of a component</p></main>'
    const within = await dryWrite('held', plain, SETTINGS)
    expect(within.issues.map((issue) => issue.code)).toEqual(['instance_removed'])
    await expect(dryWrite('held', plain, { ...SETTINGS, parseMb: 0.00001 })).rejects.toThrow(/more HTML parsed/)
    await mirror()
  })

  it('makes a changed main a new revision, as the server does, and writes none of it', async () => {
    const badge = defs().find((def) => def.name === 'Badge')!
    const mains = badge.mainFrameId!
    /* the main as it stands, its part keys in place, with one class changed: nothing to mint */
    const incoming = html(mains).replace('class="badge-label"', 'class="badge-label strong"')
    expect(incoming).not.toBe(html(mains))
    const before = { index: await actor.index(), content: await actor.content() }

    const inActor = await dryWrite(mains, incoming, SETTINGS)
    const onServer = prepareFrameHtml(canvas, mains, incoming, 'Ada', html(mains))
    const kept = asKept(onServer.html)
    expect(onServer.changed.map((def) => def.id)).toEqual([badge.id])
    expect(inActor.changed).toEqual([badge.id])
    expect(inActor.savedIds).toEqual([badge.id])
    expect(inActor.html).toBe(kept.html)
    expect(inActor.stored).toBe(kept.stored)
    const saved = inActor.saved as unknown as ComponentDef[]
    expect(saved.map(undated)).toEqual(onServer.changed.map(undated))
    expect(saved[0]).toMatchObject({ rev: badge.rev + 1 })
    expect(saved[0]!.history.at(-1)).toMatchObject({ rev: badge.rev, template: badge.template })

    /* a dry run: the actor holds what it held, and renders from it still */
    expect(await actor.index()).toEqual(before.index)
    expect(await actor.content()).toEqual(before.content)
    expect((await actor.componentsOf([badge.id]))[0]).toMatchObject({ rev: badge.rev })
    const again = await dryWrite(mains, incoming, SETTINGS)
    expect((again.saved as unknown as ComponentDef[])[0]).toMatchObject({ rev: badge.rev + 1 })
  })

  it('runs a create and an edit as dry runs, refuses what the server refuses, and writes nothing', async () => {
    /* the actor brought to the server's canvas as it now is: the test before changed the Badge there alone */
    await propagation.whenIdle()
    await mirror({ frames: [stored('edited', '<main><h1>Hi</h1></main>')] })
    const before = { index: await actor.index(), content: await actor.content() }
    const pages = canvasPages(store.getCanvas(canvas.id)!).map((page) => page.id)
    const settings = { ...SETTINGS, fonts: [], pages }
    const pageId = pages[0]!

    const html = '<main><doop-use component="Badge" label="Made"></doop-use></main>'
    const created = await actor.dryRun(
      { type: 'create-frame', frameId: 'made', input: { name: 'Made', html }, by: 'Ada' },
      settings,
    )
    expect(created).toMatchObject({ ok: true, frame: { id: 'made', name: 'Made', pageId, width: 640, height: 480 } })
    if (created.ok && 'frame' in created)
      expect(byPlace(created.html!)).toBe(byPlace(asKept(prepareFrameHtml(canvas, '', html, 'Ada').html).html))

    /* an id the actor holds, a page the canvas does not have, and a command not of its shape */
    expect(
      await actor.dryRun({ type: 'create-frame', frameId: 'edited', input: { name: 'Again' }, by: 'Ada' }, settings),
    ).toMatchObject({ ok: false, refusal: { kind: 'exists' } })
    expect(
      await actor.dryRun({ type: 'write-frame', frameId: 'edited', patch: { pageId: 'nope' }, by: 'Ada' }, settings),
    ).toMatchObject({ ok: false, refusal: { kind: 'missing' } })
    await expect(
      actor.dryRun(
        { type: 'edit-frame-html', frameId: 'edited', find: '', replace: 'x', by: 'Ada', inline: 'mcp' },
        settings,
      ),
    ).rejects.toThrow(/Invalid command/)
    await expect(
      actor.dryRun({ type: 'write-frame', frameId: 'edited', patch: {}, by: 'Ada' }, { ...settings, pages: [] }),
    ).rejects.toThrow(/Invalid command/)

    const edit = (find: string, replace: string) =>
      actor.dryRun({ type: 'edit-frame-html', frameId: 'edited', find, replace, by: 'Ada', inline: 'mcp' }, settings)
    expect(await edit('<h1>Hi</h1>', '<h1>Hello</h1>')).toMatchObject({ ok: true, html: '<main><h1>Hello</h1></main>' })
    expect(await edit('<h2>', '')).toMatchObject({ ok: false, refusal: { kind: 'not_found' } })
    expect(await edit('<h1>', '<h1><img src="data:image/png;base64,QUJD">')).toMatchObject({
      ok: false,
      refusal: { kind: 'inline', found: [{ mime: 'image/png' }] },
    })

    expect(await actor.index()).toEqual(before.index)
    expect(await actor.content()).toEqual(before.content)
    expect(await actor.frame('made')).toBeNull()
  })

  it('runs the token commands as dry runs, rewriting the frames a rename names, and writes nothing', async () => {
    const token = { name: '--brand', type: 'color', value: '#e5484d', themes: { dark: '#ff6b6b' } }
    const named = '<main style="color: var(--brand)"><h1>Brand</h1></main>'
    await mirror({
      frames: [stored('named', named)],
      tokens: [
        { name: '--brand', order: 1, updatedAt: 1, token: { ...token, order: 1, updatedAt: 1, updatedBy: 'Ada' } },
      ],
      settings: { tokenThemes: ['dark'] },
    })
    const before = { index: await actor.index(), content: await actor.content() }
    const settings = { ...SETTINGS, fonts: [], pages: canvasPages(store.getCanvas(canvas.id)!).map((page) => page.id) }

    const created = await actor.dryRun(
      {
        type: 'create-tokens',
        tokens: [{ name: 'space', type: 'spacing', value: '8px' }, { name: '--brand' }],
        by: 'Ada',
      },
      settings,
    )
    expect(created).toMatchObject({
      ok: true,
      kind: 'tokens',
      results: [
        { name: '--space', result: 'created' },
        { name: '--brand', result: 'error' },
      ],
      themes: ['dark'],
      frames: [],
    })
    expect(created.ok && 'tokens' in created && created.tokens.map((t) => t.name)).toEqual(['--brand', '--space'])

    const renamed = await actor.dryRun(
      { type: 'set-tokens', edits: [{ name: '--brand', newName: '--primary' }], by: 'Ada' },
      settings,
    )
    expect(renamed).toMatchObject({
      ok: true,
      kind: 'tokens',
      results: [{ name: '--primary', result: 'updated' }],
      restyled: 1,
      frames: [{ frame: { id: 'named', updatedBy: 'Ada' }, html: named.replace('--brand', '--primary') }],
      tooLarge: false,
    })

    const themes = await actor.dryRun(
      { type: 'set-token-themes', themes: ['night'], renames: [{ from: 'dark', to: 'night' }], by: 'Ada' },
      settings,
    )
    expect(themes).toMatchObject({
      ok: true,
      kind: 'tokens',
      themes: ['night'],
      tokens: [{ themes: { night: '#ff6b6b' } }],
    })
    expect(await actor.dryRun({ type: 'set-token-themes', themes: 'dark', by: 'Ada' }, settings)).toMatchObject({
      ok: false,
      refusal: { kind: 'themes', message: 'themes must be an array of names' },
    })
    await expect(actor.dryRun({ type: 'set-tokens', edits: 'all', by: 'Ada' } as never, settings)).rejects.toThrow(
      /Invalid command/,
    )
    for (const command of [null, 42])
      await expect(actor.dryRun(command as never, settings)).rejects.toThrow(/Invalid command/)

    expect(await actor.index()).toEqual(before.index)
    expect(await actor.content()).toEqual(before.content)
  })

  it('runs the commands beyond a frame’s HTML as dry runs, and writes nothing', async () => {
    await propagation.whenIdle()
    await mirror({
      frames: [stored('meta', '<main><h1>Hi</h1></main>'), { ...stored('beside', '<p>Beside</p>'), z: 3 }],
    })
    const before = { index: await actor.index(), content: await actor.content() }
    const pages = canvasPages(store.getCanvas(canvas.id)!).map((page) => page.id)
    const settings = { ...SETTINGS, fonts: [], pages }
    const ada = { id: 'ada', name: 'Ada' }

    expect(
      await actor.dryRun(
        { type: 'frame-meta', frameId: 'meta', patch: { name: 'Renamed', rotation: 370 }, by: 'Ada' },
        settings,
      ),
    ).toMatchObject({
      ok: true,
      wrote: true,
      frames: [{ id: 'meta', name: 'Renamed', rotation: 10, updatedBy: 'Ada' }],
    })
    expect(
      await actor.dryRun({ type: 'frame-meta', frameId: 'meta', patch: { pageId: 'nope' }, by: 'Ada' }, settings),
    ).toMatchObject({ ok: false, refusal: { kind: 'unknown_page', pageId: 'nope' } })
    expect(
      await actor.dryRun(
        {
          type: 'restack-frames',
          frames: [
            { id: 'meta', z: 9 },
            { id: 'beside', z: 1 },
          ],
          by: 'Ada',
        },
        settings,
      ),
    ).toMatchObject({
      ok: true,
      frames: [
        { id: 'meta', z: 9 },
        { id: 'beside', z: 1 },
      ],
    })
    expect(
      await actor.dryRun({ type: 'set-approval', frameId: 'meta', ready: true, user: ada, by: 'Ada' }, settings),
    ).toMatchObject({ ok: true, frames: [{ approval: { status: 'ready_for_dev', approvedFrameUpdatedAt: 1 } }] })
    expect(
      await actor.dryRun(
        { type: 'agent-approval', frameId: 'meta', status: 'ready_for_dev', user: ada, by: 'Doop', streaming: true },
        settings,
      ),
    ).toMatchObject({ ok: false, refusal: { kind: 'streaming' } })
    expect(
      await actor.dryRun({ type: 'delete-frame', frameId: 'meta', by: 'Ada', ifUpdatedAt: 0 }, settings),
    ).toMatchObject({
      ok: false,
      refusal: { kind: 'conflict', updatedAt: 1 },
    })
    expect(await actor.dryRun({ type: 'delete-frame', frameId: 'meta', by: 'Ada' }, settings)).toMatchObject({
      ok: true,
      frames: [],
      deleted: { id: 'meta' },
    })
    const stamped = await actor.dryRun(
      {
        type: 'stamp-element-id',
        frameId: 'meta',
        selector: 'body > main > h1',
        by: 'Ada',
        streaming: false,
        elementId: 'mint01',
      },
      settings,
    )
    /* the id the server minted, written as an annotation: sign-off and the HTML around it stand */
    expect(stamped).toMatchObject({
      ok: true,
      wrote: true,
      elementId: 'mint01',
      html: '<main><h1 data-doop-id="mint01">Hi</h1></main>',
      stored: '<main><h1 data-doop-id="mint01">Hi</h1></main>',
      frames: [{ id: 'meta', updatedBy: 'Ada' }],
    })
    const version = {
      html: '<main><doop-use component="Badge" label="Back"></doop-use></main>',
      width: 800,
      height: 600,
    }
    const restored = await actor.dryRun({ type: 'restore-version', frameId: 'meta', version, by: 'Ada' }, settings)
    expect(restored).toMatchObject({
      ok: true,
      wrote: true,
      frames: [{ width: 800, height: 600 }],
      replaced: { width: 1440, height: 900, html: '<main><h1>Hi</h1></main>' },
      tooLarge: false,
    })
    expect(restored).toHaveProperty('html', expect.stringContaining('Back'))
    expect(restored).toHaveProperty('stored', expect.stringContaining('<doop-use'))
    /* the version is rendered on the command's own budget: over it, the call is refused */
    await expect(
      actor.dryRun({ type: 'restore-version', frameId: 'meta', version, by: 'Ada' }, { ...settings, parseMb: 0.00001 }),
    ).rejects.toThrow(/more HTML parsed/)
    await expect(
      actor.dryRun({ type: 'restack-frames', frames: [{ id: 'meta', z: Number.NaN }], by: 'Ada' }, settings),
    ).rejects.toThrow(/Invalid command/)
    /* not a command at all: refused before its type is read */
    for (const command of [null, 42])
      await expect(actor.dryRun(command as never, settings)).rejects.toThrow(/Invalid command: not an object/)

    expect(await actor.index()).toEqual(before.index)
    expect(await actor.content()).toEqual(before.content)
  })

  it('keeps usage current across rolled back and committed commands on a live actor', async () => {
    await propagation.whenIdle()
    await mirror()
    const settings = { ...SETTINGS, fonts: [], pages: canvasPages(store.getCanvas(canvas.id)!).map((page) => page.id) }
    const count = async () => {
      const answer = await actor.dryRun(
        { type: 'delete-component', component: 'Badge', by: 'Ada', libraryChecked: true },
        settings,
      )
      if (
        !answer.ok ||
        !('kind' in answer) ||
        answer.kind !== 'components' ||
        answer.result.type !== 'delete-component'
      )
        throw new Error('expected a component usage report')
      return answer.result.instancesKept
    }
    const before = await count()
    const create = {
      type: 'create-frame' as const,
      frameId: 'fresh',
      by: 'Ada',
      input: {
        name: 'Fresh',
        html: '<main><doop-use component="Badge"></doop-use><doop-use component="Badge"></doop-use></main>',
      },
    }
    expect(await actor.dryRun(create, settings)).toMatchObject({ ok: true })
    expect(await count()).toBe(before)
    expect(await actor.run(create, settings, { requestId: 'add' })).toMatchObject({ committed: true })
    expect(await count()).toBe(before + 2)
    const change = {
      type: 'write-frame' as const,
      frameId: 'fresh',
      patch: { html: '<main><doop-use component="Badge"></doop-use></main>' },
      by: 'Ada',
    }
    expect(await actor.dryRun(change, settings)).toMatchObject({ ok: true })
    expect(await count()).toBe(before + 2)
    expect(await actor.run(change, settings, { requestId: 'replace' })).toMatchObject({ committed: true })
    expect(await count()).toBe(before + 1)
    expect(
      await actor.run({ type: 'delete-frame', frameId: 'fresh', by: 'Ada' }, settings, { requestId: 'remove' }),
    ).toMatchObject({ committed: true })
    expect(await count()).toBe(before)
  })

  it('runs the component commands as dry runs, refuses what the server refuses, and writes nothing', async () => {
    await propagation.whenIdle()
    await mirror()
    const before = { index: await actor.index(), content: await actor.content() }
    const pages = canvasPages(store.getCanvas(canvas.id)!)
    const settings = {
      ...SETTINGS,
      fonts: [],
      pages: pages.map((page) => page.id),
      componentsPage: pages.find((page) => page.name === 'Components')!.id,
    }
    const badge = defs().find((def) => def.name === 'Badge')!

    const created = await actor.dryRun(
      {
        type: 'create-component',
        from: { kind: 'html', name: 'Chip', html: '<span class="chip">Hi</span>', css: '.chip { color: red }' },
        by: 'Ada',
        ids: { components: ['cchip00001'], frames: ['chipmain01'] },
        libraryChecked: true,
      },
      settings,
    )
    expect(created).toMatchObject({
      ok: true,
      kind: 'components',
      result: { type: 'create-component', component: 'cchip00001' },
      pages: [],
      savedIds: ['cchip00001'],
      tooLarge: false,
    })
    const main = created.ok && 'kind' in created && created.kind === 'components' ? created.frames : []
    expect(main.map(({ frame }) => frame.id)).toEqual(['chipmain01'])
    expect(main[0]?.html).toContain('data-doop-component="cchip00001"')

    const updated = await actor.dryRun(
      {
        type: 'update-component',
        component: 'Badge',
        input: { find: 'class="badge-dot"', replace: 'class="badge-dot round"' },
        by: 'Ada',
        libraryChecked: true,
      },
      settings,
    )
    expect(updated).toMatchObject({
      ok: true,
      kind: 'components',
      result: { type: 'update-component', component: badge.id },
      savedIds: [badge.id],
      saved: [{ rev: badge.rev + 1 }],
    })

    expect(
      await actor.dryRun({ type: 'delete-component', component: 'Badge', by: 'Ada', libraryChecked: true }, settings),
    ).toMatchObject({ ok: true, result: { type: 'delete-component', component: badge.id, deleted: 'Badge' } })
    /* refused as the server refuses it, or for a name a library may publish */
    expect(
      await actor.dryRun(
        { type: 'create-component', from: { kind: 'html', name: 'badge', html: '<i></i>' }, by: 'Ada' },
        settings,
      ),
    ).toMatchObject({ ok: false, refusal: { kind: 'component', message: expect.stringContaining('already has') } })
    expect(
      await actor.dryRun(
        {
          type: 'create-component',
          from: { kind: 'html', name: 'Nest', html: '<div><doop-use component="Library Button"></doop-use></div>' },
          by: 'Ada',
        },
        settings,
      ),
    ).toMatchObject({ ok: false, refusal: { kind: 'needs', names: ['Library Button'] } })
    await expect(
      actor.dryRun({ type: 'restore-component-version', component: 'Badge', rev: 0.5, by: 'Ada' }, settings),
    ).rejects.toThrow(/Invalid command/)

    expect(await actor.index()).toEqual(before.index)
    expect(await actor.content()).toEqual(before.content)
  })

  it('runs the stream commands as dry runs, from the stream the server holds, and writes nothing', async () => {
    await propagation.whenIdle()
    await mirror({ frames: [stored('streamed', '<p>Old</p>')] })
    const before = { index: await actor.index(), content: await actor.content() }
    const pages = canvasPages(store.getCanvas(canvas.id)!).map((page) => page.id)
    const settings = { ...SETTINGS, fonts: [], pages }
    const doop = { name: 'Doop', kind: 'agent' as const, color: '#000' }

    const opened = await actor.dryRun(
      {
        type: 'append-frame-html',
        frameId: 'streamed',
        chunk: '<main><h1>Hi',
        actor: doop,
        start: true,
        inline: 'mcp',
      },
      settings,
    )
    expect(opened).toMatchObject({
      ok: true,
      kind: 'stream',
      applied: true,
      started: true,
      writes: 1,
      html: '<main><h1>Hi',
      /* the design it replaced as a length and a hash, never the text */
      stream: { actor: doop, ...baseDigest('<p>Old</p>'), tail: '<main><h1>Hi', escaped: false },
      tooLarge: false,
    })
    /* the stream the server holds, carried in: the done chunk settles and closes it */
    const open = { actor: doop, escaped: false, lastActivity: 7, base: '<p>Old</p>', tail: '', issues: [], renames: [] }
    const done = await actor.dryRun(
      {
        type: 'append-frame-html',
        frameId: 'streamed',
        chunk: '<doop-use component="Badge" label="Done"></doop-use></main>',
        actor: doop,
        done: true,
        stream: open,
      },
      settings,
    )
    expect(done).toMatchObject({ ok: true, kind: 'stream', started: false, stream: null })
    expect(opened).not.toHaveProperty('stream.base')
    expect(done).toHaveProperty('html', expect.stringContaining('data-doop-instance'))
    expect(done).toHaveProperty('stored', expect.stringContaining('<doop-use'))
    expect(
      await actor.dryRun(
        {
          type: 'append-frame-html',
          frameId: 'streamed',
          chunk: 'data:image/png;base64,QUJD',
          actor: doop,
          inline: 'mcp',
        },
        settings,
      ),
    ).toMatchObject({ ok: false, refusal: { kind: 'inline', completes: false } })
    expect(
      await actor.dryRun({ type: 'append-frame-html', frameId: 'gone', chunk: 'x', actor: doop }, settings),
    ).toMatchObject({ ok: false, refusal: { kind: 'missing' } })
    /* the actor keeps no stream of its own yet: settling one carried in closes it */
    expect(
      await actor.dryRun({ type: 'settle-stream', frameId: 'streamed', lastActivity: 7, stream: open }, settings),
    ).toMatchObject({ ok: true, kind: 'stream', applied: true, stream: null })
    expect(await actor.dryRun({ type: 'close-stream', frameId: 'streamed', lastActivity: 7 }, settings)).toMatchObject({
      ok: true,
      applied: false,
      writes: 0,
      stream: null,
    })
    await expect(
      actor.dryRun({ type: 'settle-stream', frameId: 'streamed', lastActivity: 'now' } as never, settings),
    ).rejects.toThrow(/Invalid command/)

    expect(await actor.index()).toEqual(before.index)
    expect(await actor.content()).toEqual(before.content)
  })

  it('needs a library name, then takes it up with its tokens from what the server attaches, and writes nothing', async () => {
    await propagation.whenIdle()
    await mirror()
    const before = { index: await actor.index(), content: await actor.content() }
    const pages = canvasPages(store.getCanvas(canvas.id)!)
    const settings = {
      ...SETTINGS,
      fonts: [],
      pages: pages.map((page) => page.id),
      componentsPage: pages.find((page) => page.name === 'Components')!.id,
    }
    /* what server/canvas/components/libraryAttachment.ts would attach: a published Chip, naming the library's --tint */
    const chip = {
      canvasId: 'library-canvas',
      id: 'clibchip01',
      name: 'Library Chip',
      description: '',
      template: '<span class="chip" data-doop-part="ab12">Chip</span>',
      css: '.chip { color: var(--tint) }',
      rawCss: '.chip { color: var(--tint) }',
      head: [],
      props: [],
      slots: [],
      rev: 4,
      publishedAt: 1,
      publishedBy: 'Bo',
    }
    const tint = { name: '--tint', type: 'color', value: '#e11d48', order: 1, updatedAt: 1, updatedBy: 'Bo' }
    const library: DryRunLibrary = {
      snapshots: [chip],
      names: [{ ref: 'Library Chip', closure: [{ canvasId: chip.canvasId, id: chip.id }] }],
      tokens: [{ canvasId: chip.canvasId, tokens: [tint] }],
    }
    const incoming = '<main><doop-use component="Library Chip"></doop-use></main>'
    await expect(dryWrite(screen, incoming, SETTINGS)).rejects.toThrow('refused: needs')
    const written = await dryWrite(screen, incoming, SETTINGS, { library })
    expect(written.issues).toEqual([])
    expect(written.html).toContain('data-doop-instance="clibchip01"')
    expect(written.savedIds).toEqual(['clibchip01'])
    expect(written.saved?.[0]).toMatchObject({
      name: 'Library Chip',
      rev: 4,
      source: { canvasId: 'library-canvas', componentId: 'clibchip01', rev: 4, library: true },
    })
    /* an answer that carried tokens lists the canvas's tokens as the command left them */
    expect(written.library).toEqual({
      adopted: ['clibchip01'],
      carried: ['--tint'],
      tokens: [expect.objectContaining({ name: '--tint', value: '#e11d48' })],
    })

    /* the library commands take what the server attached too */
    const imported = await actor.dryRun(
      { type: 'import-component', from: chip.canvasId, component: 'Library Chip', by: 'Ada', library },
      settings,
    )
    expect(imported).toMatchObject({
      ok: true,
      kind: 'components',
      result: { type: 'import-component', component: 'clibchip01' },
      library: { adopted: ['clibchip01'], carried: ['--tint'] },
    })
    const carried = await actor.dryRun(
      { type: 'carry-library-tokens', components: ['clibchip01'], by: 'Ada', library },
      settings,
    )
    /* nothing linked under that id here: nothing to carry */
    expect(carried).toMatchObject({ ok: true, result: { type: 'carry-library-tokens', created: [] } })
    await expect(
      actor.dryRun(
        { type: 'sync-component', component: 'Badge', by: 'Ada', library: { names: 'x' } as never },
        settings,
      ),
    ).rejects.toThrow(/Invalid command/)

    expect(await actor.index()).toEqual(before.index)
    expect(await actor.content()).toEqual(before.content)
  })
})
