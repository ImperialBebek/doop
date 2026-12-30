import { and, eq, sql } from 'drizzle-orm'
import { beforeEach, expect, it, vi } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import { blankComponent } from '../shared/framePipeline.ts'

/* Which components a frame uses is in `component_refs`, and what else lists say of it on its row
   (server/canvas/frames/storedText.ts), written with its HTML. A canvas out of memory answers from those without
   reading a frame, and the answer has to be the one its HTML gives. */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

const { db } = await import('../server/db/index.ts')
const { componentRefs, componentDependencies, frames } = await import('../server/db/schema.ts')
const persist = await import('../server/db/persist.ts')
const { store } = await import('../server/canvas/store.ts')
const { htmlLoaded } = await import('../server/canvas/frames/frameHtml.ts')
const { loadImportedFrom, loadOutlines } = await import('../server/canvas/frames/frameOutlines.ts')
const { placementsOf } = await import('../server/canvas/components/componentPlacements.ts')
const { canvasOverview } = await import('../server/agents/canvasOverview.ts')
const { componentDetail, deletedComponentsInUse } = await import('../server/canvas/components/componentActions.ts')
const { previewOf } = await import('../server/agents/chatgptApp.ts')
const { onOperation } = await import('../server/canvas/workBudget.ts')
const { setActorCanvas } = await import('../server/canvas/actor/actorCanvasRegistry.ts')
const { frameImportedFrom, frameStyle, noteUndescribed } = await import('../server/canvas/frames/storedText.ts')
const { styleIn } = await import('../server/canvas/frames/authoredCss.ts')

/* as server/wiring.ts has it */
persist.restFramesThrough((canvasId) => (store.getCanvas(canvasId) ? store.getComponents(canvasId) : undefined))
beforeEach(() => store.setInUse(() => false))

const component = (id: string, name: string, template: string): ComponentDef => ({
  ...blankComponent(() => id, { name, by: 'owner', now: 1 }),
  template,
})
const icon = component('cicon00001', 'Icon', '<i data-doop-part="root" style="color:#0a0b0c">*</i>')
const star = component('cstar00001', 'Star', '<b data-doop-part="root">+</b>')
const panel = component(
  'cpanel0001',
  'Panel',
  '<section data-doop-part="root"><div data-doop-part="body" data-doop-slot="body">Empty</div></section>',
)
const button = component(
  'cbutton001',
  'Button',
  '<button data-doop-part="root">Buy<doop-use component="cicon00001" data-doop-part="ic"></doop-use></button>',
)
const DEFS = [icon, star, panel, button]

const HTML = {
  Plain: `<!doctype html><html><head><style>h1 { color: #1A1A1A; font-family: 'Brand Sans', serif }</style></head><body><h1>Hi 🦖</h1></body></html>`,
  Buttons:
    '<main style="background:#fafafa"><doop-use component="cbutton001"></doop-use><doop-use component="cbutton001"></doop-use></main>',
  Icon: '<p style="color:#1a1a1a">One <doop-use component="cicon00001"></doop-use></p>',
  Swapped: `<div><doop-use component="cbutton001" overrides='{"ic":{"swap":"cstar00001"}}'></doop-use></div>`,
  Filled: '<div><doop-use component="cpanel0001"><doop-use component="cstar00001"></doop-use></doop-use></div>',
  Synced: '<html><head><meta name="doop-sync-page" content="key%2Fpricing"></head><body>Pricing</body></html>',
  Empty: '',
}
type Name = keyof typeof HTML

/** Written to the database, and out of memory as after a restart. */
async function coldCanvas(html: Record<string, string> = HTML, defs = DEFS) {
  const canvas = store.createCanvas('References', 'owner')
  store.getCanvas(canvas.id)!.components = defs
  for (const def of defs) persist.saveComponent(canvas.id, def, true)
  await persist.settleWrites(() => undefined)
  const ids = {} as Record<Name, string>
  for (const [name, body] of Object.entries(html)) {
    const frame = store.createFrame(canvas.id, { name, html: body }, 'owner')!
    ids[name as Name] = frame.id
    await persist.saveFrameNow(frame)
  }
  await restart(canvas.id, defs)
  return { canvasId: canvas.id, ids }
}

async function restart(canvasId: string, defs: ComponentDef[] = store.getComponents(canvasId)) {
  const tokens = store.getCanvas(canvasId)?.tokens
  store.init([(await persist.readCanvas(canvasId))!])
  Object.assign(store.getCanvas(canvasId)!, { components: defs, tokens })
}

const loaded = (canvasId: string) =>
  store
    .getCanvas(canvasId)!
    .frames.filter(htmlLoaded)
    .map((frame) => frame.name)
    .sort()

/** What the lists say, of the whole canvas. */
async function answer(canvasId: string) {
  await loadOutlines(canvasId)
  const canvas = store.getCanvas(canvasId)!
  const overview = await canvasOverview(canvas, {}, 'mcp')
  if (!overview.ok) throw new Error(overview.error)
  return {
    data: overview.data,
    preview: previewOf(canvas, overview.shown),
    components: store.getComponents(canvasId).map((def) => componentDetail(canvas, def)),
  }
}

/** The answer with every frame's HTML in memory, and the canvas put out of memory again. */
async function fromHtml(canvasId: string) {
  await store.load(canvasId)
  const full = await answer(canvasId)
  await restart(canvasId)
  return full
}

/** The table, as `{ frame: { component: placed } }`. */
async function refsOf(canvasId: string) {
  const rows = await db
    .select({ frame: frames.name, component: componentRefs.componentId, placed: componentRefs.placed })
    .from(componentRefs)
    .innerJoin(frames, eq(frames.id, componentRefs.frameId))
    .where(eq(frames.canvasId, canvasId))
  const refs: Record<string, Record<string, number>> = {}
  for (const { frame, component: id, placed } of rows) (refs[frame] ??= {})[id] = placed
  return refs
}

const save = async (id: string, patch: Parameters<typeof store.updateFrame>[1]) =>
  await persist.saveFrameNow(store.updateFrame(id, patch, 'owner')!)

it('stores direct dependencies, including unresolved swaps, without rewriting frames', async () => {
  const { canvasId } = await coldCanvas()
  const edges = async () =>
    (await db.select().from(componentDependencies).where(eq(componentDependencies.canvasId, canvasId)))
      .sort((a, b) => a.reference.localeCompare(b.reference))
      .map((row) => [row.parentId, row.reference])
  expect(await edges()).toEqual([[button.id, icon.id]])
  const before = await refsOf(canvasId)
  const revised = {
    ...button,
    rev: 2,
    template: `<doop-use component="Panel" overrides='{"inner":{"swap":"Upcoming"}}'></doop-use>`,
  }
  persist.saveComponent(canvasId, revised, true)
  await persist.settleWrites(() => undefined)
  expect(await edges()).toEqual([
    [button.id, 'Panel'],
    [button.id, 'Upcoming'],
  ])
  const canvas = (await persist.readCanvas(canvasId))!
  const { storedReferences } = await import('../server/db/writes/componentRows.ts')
  expect(
    storedReferences(canvas.components!.find((def) => def.id === button.id)!)
      ?.slice()
      .sort(),
  ).toEqual(['Panel', 'Upcoming'])
  await db.execute(sql`UPDATE components SET template = '<i></i>' WHERE id = ${button.id} AND canvas_id = ${canvasId}`)
  const legacy = (await persist.readCanvas(canvasId))!
  expect(storedReferences(legacy.components!.find((def) => def.id === button.id)!)).toBeUndefined()
  persist.saveComponent(canvasId, { ...button, rev: 3, template: '<div></div>' }, true)
  await persist.settleWrites(() => undefined)
  expect(await edges()).toEqual([])
  expect(await refsOf(canvasId)).toEqual(before)
})

it('loads only direct and nested candidates for a component write and verifies swaps before counting', async () => {
  const { canvasId, ids } = await coldCanvas()
  const { withArgsCanvases } = await import('../server/agents/toolLoads.ts')
  const { usageOf } = await import('../server/canvas/components/componentUsage.ts')
  await withArgsCanvases(
    { canvas_id: canvasId, component: 'Icon' },
    () => {
      expect(loaded(canvasId).sort()).toEqual(['Buttons', 'Icon', 'Swapped'])
      const usage = usageOf(store.getCanvas(canvasId)!, icon.id)
      expect(usage.frames.map((frame) => frame.id).sort()).toEqual([ids.Buttons, ids.Icon].sort())
      expect(usage.instances).toBe(3)
    },
    'update_component',
  )
  await restart(canvasId)
  await withArgsCanvases(
    { canvas_id: canvasId, name: 'Unused' },
    () => expect(loaded(canvasId)).toEqual([]),
    'create_component',
  )
  await withArgsCanvases(
    { canvas_id: canvasId, component: 'Star' },
    () => {
      expect(loaded(canvasId).sort()).toEqual(['Filled', 'Swapped'])
      expect(usageOf(store.getCanvas(canvasId)!, star.id).instances).toBe(2)
    },
    'delete_component',
  )
})

it('loads unresolved names when a later definition makes their instances render', async () => {
  const { canvasId, ids } = await coldCanvas({
    Plain: HTML.Plain,
    Buttons: '<doop-use component="Upcoming"></doop-use>',
  })
  expect((await refsOf(canvasId)).Buttons).toBeUndefined()
  const upcoming = component('cupcoming1', 'Upcoming', '<b data-doop-part="root">Here</b>')
  await restart(canvasId, [...DEFS, upcoming])
  const { withArgsCanvases } = await import('../server/agents/toolLoads.ts')
  const { usageOf } = await import('../server/canvas/components/componentUsage.ts')
  await withArgsCanvases(
    { canvas_id: canvasId, component: upcoming.id },
    () => {
      expect(loaded(canvasId)).toEqual(['Buttons'])
      expect(usageOf(store.getCanvas(canvasId)!, upcoming.id)).toMatchObject({
        instances: 1,
        frames: [{ id: ids.Buttons }],
      })
    },
    'delete_component',
  )
})

it('checks older placement lists once and only marks the version it read', async () => {
  const { canvasId, ids } = await coldCanvas({ Plain: HTML.Plain, Buttons: HTML.Buttons, Icon: HTML.Icon })
  const { loadComponentFrames } = await import('../server/canvas/frames/frameOutlines.ts')
  const { verifyOutlines } = await import('../server/db/writes/frameOutline.ts')
  await db.update(frames).set({ placementsAt: null }).where(eq(frames.canvasId, canvasId))
  await verifyOutlines(new Map([[ids.Plain, store.getFrame(ids.Plain)!.updatedAt - 1]]))
  await loadComponentFrames(store.getCanvas(canvasId)!, [star.id], 'read')
  expect(loaded(canvasId)).toEqual(['Buttons', 'Icon', 'Plain'])
  await restart(canvasId)
  await loadComponentFrames(store.getCanvas(canvasId)!, [star.id], 'read')
  expect(loaded(canvasId)).toEqual([])
})

it('writes which components a frame places, a swapped one and one in a slot as well', async () => {
  const { canvasId, ids } = await coldCanvas()
  const [stored] = await db.select({ html: frames.html }).from(frames).where(eq(frames.id, ids.Swapped))
  expect(stored?.html).toContain('<doop-use')
  expect(await refsOf(canvasId)).toEqual({
    Buttons: { cbutton001: 2 },
    Icon: { cicon00001: 1 },
    Swapped: { cbutton001: 1, cstar00001: 1 },
    Filled: { cpanel0001: 1, cstar00001: 1 },
  })
})

it('answers the lists from the rows as from the HTML, without reading a frame', async () => {
  const { canvasId } = await coldCanvas()
  const full = await fromHtml(canvasId)
  expect(await answer(canvasId)).toEqual(full)
  expect(loaded(canvasId)).toEqual([])
  /* the fixture has something to get wrong */
  expect(full.data).toMatchObject({
    components: [
      { name: 'Icon', instances: 1, inside: ['Button'] },
      { name: 'Star', instances: 2 },
      { name: 'Panel', instances: 1 },
      { name: 'Button', instances: 3 },
    ],
    existingStyle: { fonts: [{ family: 'Brand Sans', frames: 1 }] },
  })
  expect(full.preview.frames.filter((frame) => frame.empty)).toHaveLength(1)
  /* not the frames with a Button: one of them shows a Star in its place */
  expect(full.components[0]!.usage_by_frame.map(({ name, instances }) => [name, instances])).toEqual([['Icon', 1]])
})

it('follows a component that is built from another one, with no frame read or row written', async () => {
  const { canvasId } = await coldCanvas()
  const before = await refsOf(canvasId)
  const starred = {
    ...panel,
    template: panel.template.replace('Empty', '<doop-use component="cstar00001"></doop-use>'),
  }
  const recolored = { ...icon, template: icon.template.replace('#0a0b0c', '#d0d0d0') }
  await restart(canvasId, [recolored, star, starred, button])
  const full = await fromHtml(canvasId)
  const cold = await answer(canvasId)
  expect(loaded(canvasId)).toEqual([])
  expect(cold).toEqual(full)
  expect(cold.data).toMatchObject({ components: [{}, { name: 'Star', inside: ['Panel'] }, {}, {}] })
  expect(JSON.stringify(cold.data)).toContain('#d0d0d0')
  expect(JSON.stringify(cold.data)).not.toContain('#0a0b0c')
  expect(await refsOf(canvasId)).toEqual(before)
})

it('changes the rows of what an edit changed, and touches no other', async () => {
  const { canvasId, ids } = await coldCanvas()
  await store.load(canvasId)
  const written = async (componentId: string) => {
    const [row] = await db
      .select({ at: sql<string>`${componentRefs}.xmin::text` })
      .from(componentRefs)
      .where(and(eq(componentRefs.frameId, ids.Filled), eq(componentRefs.componentId, componentId)))
    return row?.at
  }
  const panelAt = await written('cpanel0001')
  await save(ids.Filled, {
    html: '<div><doop-use component="cpanel0001"></doop-use><doop-use component="cicon00001"></doop-use></div>',
  })
  expect((await refsOf(canvasId)).Filled).toEqual({ cpanel0001: 1, cicon00001: 1 })
  expect(await written('cpanel0001')).toBe(panelAt)
  await save(ids.Filled, { html: '<p>Nothing</p>' })
  expect((await refsOf(canvasId)).Filled).toBeUndefined()
})

it('writes a frame and what it uses together or not at all', async () => {
  const { canvasId, ids } = await coldCanvas()
  await store.load(canvasId)
  const html = async () => (await db.select().from(frames).where(eq(frames.id, ids.Icon)))[0]!.html
  const before = await html()
  await db.execute(sql`ALTER TABLE component_refs ADD CONSTRAINT refused CHECK (placed < 3)`)
  try {
    const use = '<doop-use component="cicon00001"></doop-use>'
    await expect(save(ids.Icon, { html: `<p>${use.repeat(3)}</p>` })).rejects.toThrow()
    expect(await html()).toBe(before)
  } finally {
    await db.execute(sql`ALTER TABLE component_refs DROP CONSTRAINT refused`)
  }
  await persist.saveFrameNow(store.getFrame(ids.Icon)!)
  expect((await refsOf(canvasId)).Icon).toEqual({ cicon00001: 3 })
})

it('reads the text of a frame once, however often it is moved', async () => {
  const { canvasId, ids } = await coldCanvas()
  await store.load(canvasId)
  await answer(canvasId)
  let read = 0
  const stop = onOperation({ begin: (operation) => void (operation.name === 'describe frame' && read++), end() {} })
  try {
    await save(ids.Buttons, { x: 40 })
    expect(read).toBe(1)
    for (const x of [80, 120, 160]) await save(ids.Buttons, { x })
    expect(read).toBe(1)
  } finally {
    stop()
  }
  await restart(canvasId)
  await answer(canvasId)
  expect(loaded(canvasId)).toEqual([])
})

it('reads the one frame that a release without the table has written', async () => {
  const { canvasId, ids } = await coldCanvas()
  const updatedAt = store.getFrame(ids.Buttons)!.updatedAt + 1
  await db
    .update(frames)
    .set({ html: '<p style="color:#ff0000">Longer than it was</p>', updatedAt })
    .where(eq(frames.id, ids.Buttons))
  await restart(canvasId)
  const full = await fromHtml(canvasId)
  expect(await answer(canvasId)).toEqual(full)
  expect(loaded(canvasId)).toEqual(['Buttons'])
  expect(placementsOf(store.getCanvas(canvasId)!).get('cbutton001')).toMatchObject({ instances: 1 })
})

it('drops the rows with the frame, and has them again when the deletion is undone', async () => {
  const { canvasId, ids } = await coldCanvas()
  await store.load(canvasId)
  await answer(canvasId)
  const frame = store.getFrame(ids.Buttons)!
  store.deleteFrame(frame.id)
  await persist.settleWrites(() => undefined)
  expect((await refsOf(canvasId)).Buttons).toBeUndefined()
  expect(await db.select().from(componentRefs).where(eq(componentRefs.frameId, frame.id))).toEqual([])

  /* the same frame, in memory all along */
  await persist.saveFrameNow(frame)
  expect((await refsOf(canvasId)).Buttons).toEqual({ cbutton001: 2 })
})

it('counts a deleted component that frames still show', async () => {
  const { canvasId } = await coldCanvas(HTML, [icon, star, panel, { ...button, status: 'deleted', deletedAt: 5 }])
  await answer(canvasId)
  expect(loaded(canvasId)).toEqual([])
  expect(deletedComponentsInUse(store.getCanvas(canvasId)!)).toMatchObject([
    { name: 'Button', instances: 3, frames: 2 },
  ])
})

it('says a deleted component is in use where one built from it is placed, and only there', async () => {
  const deleted = { ...icon, status: 'deleted' as const, deletedAt: 5 }
  const inUse = async (html: Record<string, string>) => {
    const { canvasId } = await coldCanvas(html, [deleted, star, panel, button])
    await answer(canvasId)
    return deletedComponentsInUse(store.getCanvas(canvasId)!)
  }
  expect(await inUse({ Buttons: HTML.Buttons })).toMatchObject([
    { name: 'Icon', instances: 0, frames: 0, inside: ['Button'] },
  ])
  expect(await inUse({ Filled: HTML.Filled })).toEqual([])
})

it('has the colors and fonts set on the instances themselves', async () => {
  const badge = {
    ...component(
      'cbadge0001',
      'Badge',
      '<div data-doop-part="root" data-doop-prop="style.border-color:tint"><doop-use component="cbutton001" data-doop-part="go" overrides="{&quot;ic&quot;:{&quot;style&quot;:{&quot;color&quot;:&quot;#a10001&quot;}}}"></doop-use></div>',
    ),
    props: [{ name: 'tint', type: 'text' as const }],
  }
  const { canvasId, ids } = await coldCanvas(
    {
      Styled: `<p><doop-use component="cbutton001" overrides='{"root":{"style":{"background":"#A10002","font-family":"\\"Set Sans\\", serif"}}}'></doop-use></p>`,
      Nested: `<p><doop-use component="cbadge0001" overrides='{"go":{"use":{"parts":{"ic":{"use":{"parts":{"root":{"style":{"color":"#a10003"}}}}}}}}}'></doop-use></p>`,
      Filled: `<p><doop-use component="cpanel0001"><b style="color:#a10004">x</b><doop-use component="cbutton001" overrides='{"root":{"style":{"color":"#a10005"}}}'></doop-use></doop-use></p>`,
      Rewritten: `<p><doop-use component="cpanel0001" overrides='{"body":{"html":"<i style=\\"color:#a10006;font-family:Inner Sans\\">x</i>"}}'></doop-use></p>`,
      Tinted: '<p><doop-use component="cbadge0001" tint="#a10007"></doop-use></p>',
    },
    [icon, star, panel, button, badge],
  )
  await loadOutlines(canvasId)
  const frame = (name: string) => store.getFrame(ids[name as Name])!
  const own = Object.fromEntries(Object.keys(ids).map((name) => [name, frameStyle(frame(name))]))
  expect(loaded(canvasId)).toEqual([])
  expect(own).toMatchObject({
    Styled: { colors: ['#a10002'], fonts: ['Set Sans'] },
    Nested: { colors: ['#a10003'], fonts: [] },
    Filled: { colors: ['#a10004', '#a10005'], fonts: [] },
    Rewritten: { colors: ['#a10006'], fonts: ['Inner Sans'] },
    Tinted: { colors: ['#a10007'], fonts: [] },
  })
  /* and with what the components bring, nothing a frame shows is missing */
  const templates = [icon, star, panel, button, badge].map(({ template }) => styleIn(template))
  await store.load(canvasId)
  for (const [name, { colors, fonts }] of Object.entries(own)) {
    const shown = styleIn(frame(name).html)
    expect(shown.colors.length, name).toBeGreaterThan(0)
    expect([...colors, ...templates.flatMap((style) => style.colors)], name).toEqual(
      expect.arrayContaining(shown.colors),
    )
    expect(fonts, name).toEqual(expect.arrayContaining(shown.fonts))
  }
  expect(styleIn(badge.template).colors).toEqual(['#a10001'])
})

it('has the colors at hand when the tokens that stood for them are gone', async () => {
  const { canvasId } = await coldCanvas()
  const token = { name: '--ink', type: 'color' as const, value: '#111', order: 0, updatedAt: 1, updatedBy: 'owner' }
  store.getCanvas(canvasId)!.tokens = [token]
  expect(JSON.stringify((await answer(canvasId)).data)).not.toContain('Brand Sans')
  store.getCanvas(canvasId)!.tokens = []
  expect(JSON.stringify((await answer(canvasId)).data)).toContain('Brand Sans')
  expect(loaded(canvasId)).toEqual([])
})

it('notes where a frame was imported from, and reads the HTML of those alone whose row does not say', async () => {
  const mark = (name: string, content: string) =>
    `<html><head><meta name="${name}" content="${encodeURIComponent(content)}"></head><body><doop-use component="cbutton001"></doop-use></body></html>`
  const { canvasId, ids } = await coldCanvas({
    Screen: mark('doop-github-screen', 'conn|page|/pricing|src/pricing.tsx'),
    Ad: mark('doop-meta-ad', '42'),
    Page: mark('doop-import-source', 'https://example.com/a?b=c'),
    Drawn: '<p>Drawn here</p>',
  })
  const from = async () =>
    Object.fromEntries(
      (await db.select().from(frames).where(eq(frames.canvasId, canvasId))).map((row) => [row.name, row.importedFrom]),
    )
  const said = { Screen: 'github:conn', Ad: 'meta:42', Page: 'web:https://example.com/a?b=c', Drawn: '' }
  const answered = () =>
    Object.fromEntries(store.getCanvas(canvasId)!.frames.map((frame) => [frame.name, frameImportedFrom(frame)]))
  expect(await from()).toEqual(said)
  await loadImportedFrom(canvasId)
  expect(answered()).toEqual(said)
  expect(loaded(canvasId)).toEqual([])

  /* saved last by a release without the column */
  const screen = ids['Screen' as Name]
  await db.update(frames).set({ importedFrom: null }).where(eq(frames.id, screen))
  await restart(canvasId)
  await loadImportedFrom(canvasId)
  expect(answered()).toEqual(said)
  expect(loaded(canvasId)).toEqual(['Screen'])
  /* and its next save says so, a move as well */
  await save(screen, { x: 40 })
  expect(await from()).toEqual(said)
})

it('saves a frame whatever its text holds', async () => {
  const many = Array.from({ length: 3000 }, (_, i) => `.c${i}{color:#${i.toString(16).padStart(6, '0')}}`).join('')
  const { canvasId } = await coldCanvas({
    Marker: '<html><head><meta name="doop-sync-page" content="key%2Fa%00b"></head><body>x</body></html>',
    Imported: '<html><head><meta name="doop-import-source" content="https%3A%2F%2Fa%00b"></head><body>x</body></html>',
    Font: `<style>h1{font-family:'Half\ud83d Sans'}</style><h1>x</h1>`,
    Escaped: `<p><doop-use component="cbutton001" overrides='{"root":{"style":{"font-family":"Set\\u0000 Sans"}}}'></doop-use></p>`,
    Colorful: `<style>${many}</style>`,
    Unknown: '<p><doop-use component="cnothere01"></doop-use></p>',
  })
  const rows = await db.select().from(frames).where(eq(frames.canvasId, canvasId))
  expect(rows.every((row) => row.outlineAt === row.updatedAt)).toBe(true)
  const byName = new Map(rows.map((row) => [row.name, row]))
  expect(byName.get('Marker')?.syncMarker).toBeNull()
  expect(byName.get('Imported')?.importedFrom).toBeNull()
  expect(byName.get('Font')?.fonts).toEqual(['Half Sans'])
  expect(byName.get('Escaped')?.fonts).toEqual(['Set Sans'])
  expect(byName.get('Colorful')?.colors).toHaveLength(256)
  expect(await refsOf(canvasId)).toEqual({ Escaped: { cbutton001: 1 } })
})

it('notes where an actor’s frame saved before the column was imported from when it is moved', async () => {
  const { canvasId, ids } = await coldCanvas({
    Ad: '<html><head><meta name="doop-meta-ad" content="42"></head><body><doop-use component="cbutton001"></doop-use></body></html>',
  })
  const id = ids['Ad' as Name]
  await db.update(frames).set({ importedFrom: null }).where(eq(frames.id, id))
  await restart(canvasId)
  await loadImportedFrom(canvasId)
  expect(loaded(canvasId)).toEqual(['Ad'])
  setActorCanvas(canvasId, true)
  try {
    const frame = store.getFrame(id)!
    Object.assign(frame, { x: 40, updatedAt: frame.updatedAt + 1 })
    await persist.saveFrameNow(frame)
    const [row] = await db.select().from(frames).where(eq(frames.id, id))
    expect(row).toMatchObject({ x: 40, outlineAt: frame.updatedAt, importedFrom: 'meta:42' })
  } finally {
    setActorCanvas(canvasId, false)
  }
})

it('keeps what an actor’s frame out of memory uses through a move, and not through a change of its HTML', async () => {
  const { canvasId, ids } = await coldCanvas()
  const frame = store.getFrame(ids.Buttons)!
  const row = async () => (await db.select().from(frames).where(eq(frames.id, frame.id)))[0]!
  setActorCanvas(canvasId, true)
  try {
    /* its actor has it at a new version, and this server only its fields */
    Object.assign(frame, { x: 40, updatedAt: frame.updatedAt + 1 })
    await persist.saveFrameNow(frame)
    expect(await row()).toMatchObject({ x: 40, html: '', outlineAt: frame.updatedAt })
    expect((await refsOf(canvasId)).Buttons).toEqual({ cbutton001: 2 })

    noteUndescribed(frame)
    Object.assign(frame, { updatedAt: frame.updatedAt + 1 })
    await persist.saveFrameNow(frame)
    expect((await row()).outlineAt).not.toBe(frame.updatedAt)
    /* moved again before its HTML was read back: still not known */
    Object.assign(frame, { x: 80, updatedAt: frame.updatedAt + 1 })
    await persist.saveFrameNow(frame)
    expect((await row()).outlineAt).not.toBe(frame.updatedAt)

    const text = '<p><doop-use component="cicon00001"></doop-use></p>'
    await persist.writeAssetRefs(frame, text)
    expect(await row()).toMatchObject({ outlineAt: frame.updatedAt, htmlLength: text.length })
    expect((await refsOf(canvasId)).Buttons).toEqual({ cicon00001: 1 })
    expect(loaded(canvasId)).toEqual([])
  } finally {
    setActorCanvas(canvasId, false)
  }
})
