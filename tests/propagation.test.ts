import { Piscina } from 'piscina'
import { activityOf } from './support/persistStandIn.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

/* what a write landing while a frame is being prepared looks like: the hook runs inside the prepare */
const duringPrepare = vi.hoisted(() => ({ run: undefined as ((frameId: string) => void) | undefined }))

vi.mock('../server/canvas/components/components.ts', async (original) => {
  const real = await original<typeof import('../server/canvas/components/components.ts')>()
  return {
    ...real,
    prepareFrameHtml: (...args: Parameters<typeof real.prepareFrameHtml>) => {
      const prepared = real.prepareFrameHtml(...args)
      duringPrepare.run?.(args[1])
      return prepared
    },
  }
})

import { restingHtml } from '../shared/frameRest.ts'
import { wakingHtml } from '../shared/frameWake.ts'
import { refreshResident, retainCompactRead } from '../server/canvas/frames/compactResident.ts'
import { currentFrameMap, frameMapOf, keepFrameMap, standingMap } from '../server/canvas/frames/frameMaps.ts'
import { restingMap } from '../shared/frameLift.ts'
import { withoutSlotKeys } from '../shared/slotKeys.ts'
import { residentDigest, residentSource, residentOverview } from '../server/canvas/frames/frameHtml.ts'
import { transaction } from '../server/db/writes/journal.ts'
import { store } from '../server/canvas/store.ts'
import { onOperation } from '../server/canvas/workBudget.ts'
import * as actions from '../server/canvas/actions.ts'
import * as propagation from '../server/canvas/frames/propagation.ts'
import type { RenderInput } from '../server/canvas/frames/propagationRender.ts'
import { blankComponent, prepareFrameHtml } from '../server/canvas/components/components.ts'
import { withCanvasFaces } from '../server/canvas/frames/canvasFaces.ts'
import { composedHtml } from '../server/canvas/frames/frameCompose.ts'
import { referencesComponent } from '../server/canvas/components/components.ts'
import { type ComponentDef } from '../shared/components.ts'
import type { Actor, Canvas } from '../shared/types.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'
import { DOOP_ATTR } from '../shared/doopAttrs.ts'
import { updateComponent } from '../server/canvas/frames/frameComponents.ts'

const actor = { name: 'Tester', kind: 'user', color: '#000', clientId: 'x' } as unknown as Actor

const doc = (body: string, css = '') =>
  `<!doctype html><html><head><style>${css}</style></head><body>${body}</body></html>`

/* as rendered: a frame stores its source, and these cases are about what it shows */
const framed = (id: string) => composedHtml(store.getFrame(id)!.canvasId, store.getFrame(id)!.html)
const current = (canvasId: string, id: string) => store.getComponents(canvasId).find((d) => d.id === id)!

/** A Button main, a Card main built from it, and `pages` frames using one or both. */
function library(pages: number) {
  const canvas = store.createCanvas('propagation test')
  const button = blankComponent({ name: 'Button', by: 'Tester' })
  store.saveComponent(canvas.id, button)
  const buttonMain = actions.createFrame(canvas.id, { name: 'Button main', html: '' }, actor)!
  actions.updateFrame(
    buttonMain.id,
    {
      html: doc(
        `<button class="btn" ${DOOP_ATTR.component}="${button.id}"><span data-doop-prop="label">Buy</span></button>`,
        '.btn { padding: 8px }',
      ),
    },
    actor,
  )
  const card = blankComponent({ name: 'Card', by: 'Tester' })
  store.saveComponent(canvas.id, card)
  const cardMain = actions.createFrame(canvas.id, { name: 'Card main', html: '' }, actor)!
  actions.updateFrame(
    cardMain.id,
    {
      html: doc(
        `<div class="card" ${DOOP_ATTR.component}="${card.id}"><h2 data-doop-prop="title">Title</h2><doop-use component="Button" label="Inside"></doop-use></div>`,
        '.card { border: 1px solid }',
      ),
    },
    actor,
  )
  const frames = Array.from({ length: pages }, (_, index) => {
    const frame = actions.createFrame(canvas.id, { name: `Page ${index}`, html: '' }, actor)!
    const body =
      index % 3 === 0
        ? `<doop-use component="Card" title="Card ${index}"></doop-use>`
        : index % 3 === 1
          ? `<doop-use component="Button" label="Go ${index}"></doop-use><p>text ${index}</p>`
          : `<p>plain ${index}</p>`
    actions.updateFrame(frame.id, { html: doc(body) }, actor)
    return frame
  })
  return { canvas, button, buttonMain, card, cardMain, frames }
}

/* A frame that follows a changed main is rendered again in memory (store.rerenderFrame) where
   what it stores, its instances as references, is unchanged; it is written (store.keepFrame)
   only where that changed too. Either way it is one visit of the queue. */
function onFrameChanges(seen: (frameId: string, changed: ReturnType<typeof store.rerenderFrame>) => void) {
  const { keepFrame, rerenderFrame } = Object.getPrototypeOf(store) as typeof store
  vi.spyOn(store, 'keepFrame').mockImplementation((...args) => {
    const kept = keepFrame.apply(store, args)
    seen(kept.id, kept)
    return kept
  })
  vi.spyOn(store, 'rerenderFrame').mockImplementation((...args) => {
    const rendered = rerenderFrame.apply(store, args)
    seen(args[0], rendered)
    return rendered
  })
}

const restyle = (frameId: string, cls: string) =>
  actions.updateFrame(
    frameId,
    { html: framed(frameId).replace(/<button class="btn[^"]*"/, `<button class="btn ${cls}"`) },
    actor,
  )

/** The synchronous sweep this queue replaced, as it stood before (history and broadcasts aside). */
function oldPropagateComponents(canvasId: string, changed: ComponentDef[], originFrameId?: string) {
  const queue = [...changed]
  const seen = new Set<string>()
  for (let def = queue.shift(); def; def = queue.shift()) {
    if (seen.has(def.id)) continue
    seen.add(def.id)
    const canvas = store.getCanvas(canvasId)
    if (!canvas) break
    for (const frame of [...canvas.frames]) {
      if (frame.id === originFrameId && !seen.has(`origin:${frame.id}`)) {
        seen.add(`origin:${frame.id}`)
        continue
      }
      if (!referencesComponent(frame.html, def.id)) continue
      const prepared = prepareFrameHtml(canvas, frame.id, frame.html, actor.name, frame.html)
      queue.push(...prepared.changed)
      const html = withCanvasFaces(canvasId, prepared.html)
      if (html === frame.html) continue
      store.updateFrame(frame.id, { html }, actor.name)
    }
  }
}

/* as rendered: the queue stores each frame's source, the old sweep the composed document */
const htmlOf = (canvas: Canvas) =>
  Object.fromEntries(canvas.frames.map((frame) => [frame.id, composedHtml(canvas.id, frame.html)]))
const defsOf = (canvas: Canvas) =>
  (canvas.components ?? []).map(({ updatedAt: _at, history, ...def }) => ({
    ...def,
    history: history.map(({ savedAt: _saved, ...entry }) => entry),
  }))

afterEach(async () => {
  duringPrepare.run = undefined
  vi.restoreAllMocks()
  unstubAllEnvs()
  await propagation.whenIdle()
})

describe('the propagation queue', () => {
  it('uses ordinary propagation when an unchanged child reference gains a nested swap', async () => {
    const { canvas, card, frames } = library(1)
    await propagation.whenIdle()
    const frame = frames[0]!
    const defs = store.getComponents(canvas.id)
    const stored = restingHtml(frame.html, defs)
    retainCompactRead(frame, stored, frame.html, defs)
    expect(residentSource(frame)).toBe(stored)
    const old = current(canvas.id, card.id)
    const template = old.template.replace(
      '<doop-use ',
      '<doop-use overrides="{&quot;icon&quot;:{&quot;swap&quot;:&quot;badge&quot;}}" ',
    )
    expect(template).not.toBe(old.template)
    const changed = { ...old, template, rev: old.rev + 1, renderRev: old.rev + 1 }
    expect(
      refreshResident(
        frame,
        [card.id],
        defs.map((d) => (d.id === card.id ? changed : d)),
      ),
    ).toBeUndefined()
  })

  it('invalidates resident references without expanding them, touching the row, or losing a rollback', async () => {
    const { frameSummary } = await import('../server/agents/canvasOverview.ts')
    const { canvas, buttonMain, button, frames } = library(15)
    await propagation.whenIdle()
    const copies = frames.filter((_, i) => i % 3 === 1)
    const entries = copies.map((frame) => {
      const { updatedAt, html } = frame
      const defs = store.getComponents(canvas.id)
      const stored = restingHtml(html, defs)
      retainCompactRead(frame, stored, html, defs)
      expect(residentDigest(frame)).toBeTruthy()
      return { frame, stored, updatedAt }
    })
    const writes = vi.spyOn(store, 'keepFrame')
    restyle(buttonMain.id, 'fresh')
    await propagation.whenIdle()
    const defs = store.getComponents(canvas.id)
    for (const { frame, stored, updatedAt } of entries) {
      expect(writes.mock.calls.some(([written]) => written === frame)).toBe(false)
      expect(frame.updatedAt).toBe(updatedAt)
      expect(frame.rendered).toBeTruthy()
      expect(residentSource(frame)).toBe(stored)
      expect(residentDigest(frame)).toBeUndefined()
      expect(residentOverview(frame)).toBeUndefined()
      const expected = wakingHtml(stored, defs, frame.id)
      expect(frameSummary(frame).htmlBytes).toBe(stored.length)
      expect(residentOverview(frame)).toBeUndefined()
      expect(frame.html).toBe(expected)
      expect(residentOverview(frame)?.length).toBe(expected.length)
      expect(frame.html).toContain('btn fresh')
      expect(residentDigest(frame)).toBeTruthy()
    }
    const first = copies[0]!
    const prior = residentDigest(first)
    /* what is stored names the component and says nothing of its markup */
    const length = entries[0]!.stored.length
    const mark = first.rendered
    const def = current(canvas.id, button.id)
    const change = (template: string) =>
      refreshResident(first, [def.id], [{ ...def, template, rev: def.rev + 1, renderRev: def.rev + 1 }])
    expect(change('<img src="/a/file.jpg">')).toBeUndefined()
    expect(change('<doop-use component="Icon"></doop-use>')).toBeUndefined()
    expect(refreshResident(first, ['other'], defs)).toBe('unchanged')
    const upgrade = change(def.template.replace('fresh', 'again-longer'))
    if (typeof upgrade !== 'function') throw new Error('expected a deferred refresh')
    expect(() =>
      transaction(() => {
        store.rerenderFrame(first.id, upgrade)
        expect(residentDigest(first)).toBeUndefined()
        expect(frameSummary(first).htmlBytes).toBe(length)
        expect(first.html).toContain('btn again-longer')
        throw new Error('refused')
      }),
    ).toThrow('refused')
    expect(first.rendered).toBe(mark)
    expect(residentDigest(first)).toBe(prior)
    expect(frameSummary(first).htmlBytes).toBe(length)
    expect(first.html).toContain('btn fresh')
  })

  it.each([
    ['small', 1],
    ['large', 400],
  ])(
    'writes a %s frame in memory when a slot it fills is renamed, and not when the slot is restyled',
    async (_size, count) => {
      const canvas = store.createCanvas('slots')
      const panel = blankComponent({ name: 'Panel', by: 'Tester' })
      store.saveComponent(canvas.id, panel)
      const main = actions.createFrame(canvas.id, { name: 'Panel main', html: '' }, actor)!
      const html = doc(
        `<section ${DOOP_ATTR.component}="${panel.id}"><header data-doop-slot="top"></header><div data-doop-slot="body"></div></section>`,
      )
      actions.updateFrame(main.id, { html }, actor)
      const frame = actions.createFrame(canvas.id, { name: 'Page', html: '' }, actor)!
      const use = `<doop-use component="Panel"><template slot="top"><i>My top</i></template><template slot="body"><i>My body</i></template></doop-use>`
      actions.updateFrame(frame.id, { html: doc(use.repeat(count)) }, actor)
      await propagation.whenIdle()
      /* read from a row stored before slot content had keys */
      const defs = store.getComponents(canvas.id)
      const stored = withoutSlotKeys(restingHtml(frame.html, defs))
      expect(stored).not.toBe(restingHtml(frame.html, defs))
      retainCompactRead(frame, stored, frame.html, defs)
      if (count === 1) expect(residentSource(frame)).toBe(stored)

      const written = vi.spyOn(store, 'keepFrame')
      const writes = () => written.mock.calls.filter(([kept]) => kept === frame).length
      const edit = async (from: string, to: string) => {
        actions.updateFrame(main.id, { html: framed(main.id).replace(from, to) }, actor)
        await propagation.whenIdle()
      }
      await edit('<header', '<header class="tall"')
      expect(frame.html).toContain('class="tall"')
      expect(writes()).toBe(0)
      await edit('data-doop-slot="top"', 'data-doop-slot="head"')
      expect(writes()).toBe(1)
      expect(frame.html.match(/<header[^>]*><i>My top<\/i><\/header><div[^>]*><i>My body<\/i><\/div>/g)).toHaveLength(
        count,
      )
      expect(restingHtml(frame.html, store.getComponents(canvas.id))).toContain('<template slot="head"')
    },
  )

  it('moves content a component puts in a slot when its template is edited to name another', async () => {
    const canvas = store.createCanvas('slots')
    const make = (name: string, html: string) => {
      const def = blankComponent({ name, by: 'Tester' })
      store.saveComponent(canvas.id, def)
      const main = actions.createFrame(canvas.id, { name, html: '' }, actor)!
      const root = html.replace(/^<(\w+)/, `<$1 ${DOOP_ATTR.component}="${def.id}"`)
      actions.updateFrame(main.id, { html: doc(root) }, actor)
      return def.id
    }
    make('Panel', '<section><header data-doop-slot="top"></header><div data-doop-slot="body"></div></section>')
    const use = '<doop-use component="Panel"><template slot="top"><b>Mine</b></template></doop-use>'
    const shell = make('Shell', `<main>${use}</main>`)
    const frame = actions.createFrame(canvas.id, { name: 'Page', html: '' }, actor)!
    actions.updateFrame(frame.id, { html: doc('<doop-use component="Shell"></doop-use>') }, actor)
    expect(frame.html).toMatch(/<header[^>]*><b>Mine<\/b><\/header><div[^>]*><\/div>/)
    expect(current(canvas.id, shell).template).toContain('<template slot="top" data-doop-slot-key=')
    await updateComponent(canvas.id, shell, { find: 'slot="top"', replace: 'slot="body"' }, actor)
    await propagation.whenIdle()
    expect(frame.html).toMatch(/<header[^>]*><\/header><div[^>]*><b>Mine<\/b><\/div>/)
  })

  it('returns from a main edit without touching any other frame, then reaches them all', async () => {
    const { canvas, buttonMain, frames } = library(300)
    await propagation.whenIdle()
    const before = htmlOf(canvas)
    const writes = vi.spyOn(store, 'keepFrame')

    restyle(buttonMain.id, 'fresh')

    expect(writes.mock.calls.map(([frame]) => frame.id)).toEqual([buttonMain.id])
    for (const frame of frames) expect(framed(frame.id)).toBe(before[frame.id])
    expect(propagation.pendingFrames(canvas.id)).toBeGreaterThan(0)

    await propagation.whenIdle()
    for (const [index, frame] of frames.entries()) {
      if (index % 3 === 2) expect(framed(frame.id)).toBe(before[frame.id])
      else expect(framed(frame.id)).toContain('btn fresh')
    }
    expect(propagation.pendingFrames(canvas.id)).toBe(0)
  })

  it('drains to the HTML the synchronous sweep produced', async () => {
    const { canvas, button, buttonMain, frames } = library(12)
    await propagation.whenIdle()
    actions.setFrameApproval(frames[1]!.id, true, { id: 'u', name: 'Reviewer' })
    /* an override on one instance, which both have to keep */
    actions.updateFrame(
      frames[4]!.id,
      { html: framed(frames[4]!.id).replace('<button class="btn"', '<button class="btn" title="mine"') },
      actor,
    )
    await propagation.whenIdle()

    restyle(buttonMain.id, 'fresh')
    /* nothing has run yet: this is the state the old function started from */
    const start = { html: htmlOf(canvas), components: structuredClone(canvas.components ?? []) }

    await propagation.whenIdle()
    const queued = { html: htmlOf(canvas), defs: defsOf(canvas) }
    expect(queued.html[frames[4]!.id]).toContain('title="mine"')
    expect(queued.html[frames[0]!.id]).toContain('btn fresh')
    expect(store.getFrame(frames[1]!.id)!.approval?.status).toBe('ready_for_dev')

    for (const frame of canvas.frames) store.updateFrame(frame.id, { html: start.html[frame.id]! }, actor.name)
    canvas.components = start.components
    oldPropagateComponents(canvas.id, [current(canvas.id, button.id)], buttonMain.id)

    expect(htmlOf(canvas)).toEqual(queued.html)
    expect(defsOf(canvas)).toEqual(queued.defs)
  })

  it('changes at most one frame per tick', async () => {
    const { buttonMain } = library(30)
    await propagation.whenIdle()
    let turn = 0
    const immediate = globalThis.setImmediate
    vi.spyOn(globalThis, 'setImmediate').mockImplementation(((run: () => void) =>
      immediate(() => {
        turn += 1
        run()
      })) as typeof setImmediate)
    const perTurn = new Map<number, number>()
    onFrameChanges(() => perTurn.set(turn, (perTurn.get(turn) ?? 0) + 1))

    restyle(buttonMain.id, 'fresh')
    perTurn.clear()
    await propagation.whenIdle()

    /* the Card main (a Button inside it) and the twenty pages using either */
    expect(perTurn.size).toBe(21)
    expect(Math.max(...perTurn.values())).toBe(1)
  })

  it('keeps an edit made mid-drain, and still updates that frame', async () => {
    const { buttonMain, frames } = library(9)
    await propagation.whenIdle()
    restyle(buttonMain.id, 'fresh')
    /* one tick in: some frames are done, the last one is not */
    await new Promise((resolve) => setImmediate(resolve))
    const last = frames[7]!
    expect(framed(last.id)).not.toContain('btn fresh')
    actions.updateFrame(last.id, { html: framed(last.id).replace('<p>text 7</p>', '<p>edited</p>') }, actor)

    await propagation.whenIdle()
    expect(framed(last.id)).toContain('<p>edited</p>')
    expect(framed(last.id)).toContain('btn fresh')
  })

  it('re-queues a frame that changed while it was being prepared instead of overwriting it', async () => {
    const { buttonMain, frames } = library(3)
    await propagation.whenIdle()
    const target = frames[1]!
    restyle(buttonMain.id, 'fresh')
    let raced = 0
    duringPrepare.run = (frameId) => {
      if (frameId !== target.id || raced++) return
      store.updateFrame(target.id, { html: framed(target.id).replace('<p>text 1</p>', '<p>raced</p>') }, 'Someone')
    }

    await propagation.whenIdle()
    expect(raced).toBeGreaterThan(1)
    expect(framed(target.id)).toContain('<p>raced</p>')
    expect(framed(target.id)).toContain('btn fresh')
  })

  it('lets two canvases take turns', async () => {
    const one = library(9)
    const two = library(9)
    await propagation.whenIdle()
    const order: string[] = []
    onFrameChanges((_frameId, frame) => {
      if (frame) order.push(frame.canvasId === one.canvas.id ? 'one' : 'two')
    })
    restyle(one.buttonMain.id, 'fresh')
    restyle(two.buttonMain.id, 'fresh')
    order.length = 0

    await propagation.whenIdle()
    expect(order).toHaveLength(14)
    expect(order.slice(0, 6)).toEqual(['one', 'two', 'one', 'two', 'one', 'two'])
  })

  it('coalesces a burst of edits to one main into one visit per frame and one activity line', async () => {
    const { canvas, buttonMain, frames } = library(9)
    await propagation.whenIdle()
    const perFrame = new Map<string, number>()
    for (const cls of ['a', 'b', 'c', 'd', 'e']) restyle(buttonMain.id, cls)
    onFrameChanges((frameId) => perFrame.set(frameId, (perFrame.get(frameId) ?? 0) + 1))

    await propagation.whenIdle()
    expect(perFrame.size).toBe(7)
    expect([...perFrame.values()].every((count) => count === 1)).toBe(true)
    expect(framed(frames[1]!.id)).toContain('btn e')
    const lines = activityOf(canvas.id).filter((item) => item.message.startsWith('updated “Button”'))
    expect(lines).toHaveLength(1)
    expect(lines[0]!.message).toBe('updated “Button” in 7 frames')
  })

  /* it used to load the whole canvas and hold it until the queue drained. A frame at rest
     holds references to its components (server/canvas/frames/frameRest.ts), so only frames in memory are
     visited, and a canvas is neither read nor kept for it */
  it('holds no canvas for a changed main: frames that leave memory mid-drain are passed over', async () => {
    const { canvas, buttonMain, frames } = library(3)
    await propagation.whenIdle()
    const changed: string[] = []
    restyle(buttonMain.id, 'fresh')
    expect(store.stats().held).toBe(0)
    expect(propagation.pendingFrames(canvas.id)).toBeGreaterThan(0)
    onFrameChanges((frameId) => changed.push(frameId))
    const load = vi.spyOn(store, 'load')
    store.evictIdle(0, Date.now() + 1)
    expect(store.isLoaded(canvas.id)).toBe(false)

    await propagation.whenIdle()
    expect(changed).toEqual([])
    expect(load).not.toHaveBeenCalled()
    expect(store.isLoaded(canvas.id)).toBe(false)
    expect(frames).toHaveLength(3)
  })

  it('still skips propagation on frame writes while the kill switch is on', async () => {
    const { buttonMain, frames } = library(3)
    await propagation.whenIdle()
    stubEnv('DOOP_DEFER_COMPONENT_PROPAGATION', 'true')
    restyle(buttonMain.id, 'fresh')
    await propagation.whenIdle()
    expect(framed(frames[1]!.id)).not.toContain('btn fresh')
    /* its own next write brings it up to date, as before */
    actions.updateFrame(frames[1]!.id, { html: framed(frames[1]!.id) + '<!-- touched -->' }, actor)
    expect(framed(frames[1]!.id)).toContain('btn fresh')
  })
})

describe('what a component update reports', () => {
  it('says how many frames it queued, and has changed none of them yet', async () => {
    const { canvas, buttonMain, frames } = library(6)
    await propagation.whenIdle()
    const before = htmlOf(canvas)

    const applied = await updateComponent(
      canvas.id,
      'Button',
      { find: 'class="btn"', replace: 'class="btn big"' },
      actor,
    )
    expect(applied.propagation).toEqual({ status: 'queued', frames: 5 })
    expect(framed(buttonMain.id)).toContain('btn big')
    for (const frame of frames) expect(framed(frame.id)).toBe(before[frame.id])

    await propagation.whenIdle()
    expect(framed(frames[0]!.id)).toContain('btn big')
    expect(framed(frames[1]!.id)).toContain('btn big')
  })

  it('queues new prop defaults, which no frame write carries', async () => {
    const { canvas, frames } = library(3)
    await propagation.whenIdle()
    const applied = await updateComponent(
      canvas.id,
      'Button',
      { props: [{ name: 'tone', type: 'enum', options: ['ghost', 'solid'] }] },
      actor,
    )
    expect(applied.propagation?.status).toBe('queued')
    expect(framed(frames[1]!.id)).not.toContain('data-tone')
    await propagation.whenIdle()
    expect(framed(frames[1]!.id)).toContain('data-tone="ghost"')
  })

  it('says so when the kill switch leaves the instances behind', async () => {
    const { canvas, frames } = library(3)
    await propagation.whenIdle()
    stubEnv('DOOP_DEFER_COMPONENT_PROPAGATION', 'true')
    const applied = await updateComponent(
      canvas.id,
      'Button',
      { find: 'class="btn"', replace: 'class="btn big"' },
      actor,
    )
    expect(applied.propagation).toEqual({ status: 'deferred', frames: 3 })
    await propagation.whenIdle()
    expect(framed(frames[1]!.id)).not.toContain('btn big')
  })
})

describe('large frame propagation', () => {
  const pad = '<p>body</p>'.repeat(4000)
  async function largeFrame() {
    const setup = library(2)
    await propagation.whenIdle()
    const target = setup.frames[1]!
    store.updateFrame(target.id, { html: target.html.replace('</body>', pad + '</body>') }, actor.name)
    return { ...setup, target }
  }

  it('updates a large frame off-thread, keeping edits and charging its queue operation', async () => {
    const { buttonMain, target } = await largeFrame()
    const parses: number[] = []
    const stop = onOperation({
      begin() {},
      end(op) {
        if (op.name === 'queue propagate frame ' + target.id) parses.push(op.parsedBytes)
      },
    })
    try {
      let local = false
      duringPrepare.run = (id) => {
        if (id === target.id) local = true
      }
      restyle(buttonMain.id, 'fresh')
      await propagation.whenIdle()
      expect(local).toBe(false)
      expect(parses[0]).toBeGreaterThan(pad.length)
      expect(target.html).toContain('btn fresh')
      expect(target.html).toContain(pad)
    } finally {
      stop()
    }
  })

  /* mostly text of its own, a frame holds its HTML; mostly components, the references alone */
  it.each([
    { kind: 'text', content: '', sent: true },
    { kind: 'components', content: '<doop-use component="Button" label="More"></doop-use>'.repeat(1500), sent: false },
  ])('leaves a frame of $kind lined up with its row, which a component change does not touch', async (large) => {
    const { canvas, button, buttonMain, target } = await largeFrame()
    const defs = () => store.getComponents(canvas.id)
    if (large.content) actions.updateFrame(target.id, { html: doc(large.content + '<p>body</p>') }, actor)
    await propagation.whenIdle()
    keepFrameMap(target, restingMap(target.html, defs()).map)
    const { source } = frameMapOf(target)!
    const { updatedAt } = target
    const before = current(canvas.id, button.id)
    const run = vi.spyOn(Piscina.prototype, 'run')
    restyle(buttonMain.id, 'fresh')
    await propagation.whenIdle()
    /* the worker renders it from its source, and writes out itself the HTML nobody holds */
    expect(run).toHaveBeenCalledTimes(1)
    const { html, held } = run.mock.calls[0]![0] as RenderInput
    expect(html !== undefined).toBe(large.sent)
    expect(standingMap(target) !== undefined).toBe(!large.sent)
    expect(held).toMatchObject({ source, exact: true })
    expect(held?.defs).toContain(before)
    expect(target.html).toContain('btn fresh')
    expect(target.updatedAt).toBe(updatedAt)
    expect(frameMapOf(target)).toMatchObject({ source, view: target.html })
    /* so the next edit converts what it changes, and no more */
    target.html = target.html.replace('<p>body</p>', '<p>edited</p>')
    expect(currentFrameMap(target, defs())?.source).toBe(restingHtml(target.html, defs()))
  })

  it('keeps a nested main and its copies in sync through the worker', async () => {
    const { canvas, cardMain, card, buttonMain, frames } = await largeFrame()
    const before = current(canvas.id, card.id)
    const label = 'card body '.repeat(4000)
    store.updateFrame(cardMain.id, { html: cardMain.html.replace('</h2>', '</h2><p>' + label + '</p>') }, actor.name)
    restyle(buttonMain.id, 'fresh')
    await propagation.whenIdle()
    expect(current(canvas.id, card.id).rev).toBeGreaterThan(before.rev)
    expect(cardMain.html).toContain('btn fresh')
    expect(frames[0]!.html).toContain('btn fresh')
    expect(frames[0]!.html).toContain(label.trim())
  })

  it('discards an in-flight result when a render changes the HTML without changing updatedAt', async () => {
    const { canvas, target, button } = await largeFrame()
    const before = target.updatedAt
    const result = actions.propagateIntoFrame(canvas.id, target.id, [button.id], actor)
    await Promise.resolve()
    store.rerenderFrame(target.id, target.html.replace('text 1', 'later'))
    expect(await result).toEqual({ requeue: true })
    expect(target.updatedAt).toBe(before)
    expect(target.html).toContain('later')
  })

  it('discards an in-flight result when the definition changes', async () => {
    const { canvas, target, button } = await largeFrame()
    const result = actions.propagateIntoFrame(canvas.id, target.id, [button.id], actor)
    store.saveComponent(canvas.id, { ...current(canvas.id, button.id), description: 'changed' })
    expect(await result).toEqual({ requeue: true })
  })

  it('discards an in-flight render when a token is edited', async () => {
    const { canvas, target, button } = await largeFrame()
    const setFont = (value: string) =>
      store.setTokens(
        canvas.id,
        [{ name: '--brand-font', type: 'fontFamily', value, order: 1, updatedAt: 1, updatedBy: actor.name }],
        [],
      )
    setFont('Brand A')
    const result = actions.propagateIntoFrame(canvas.id, target.id, [button.id], actor)
    await Promise.resolve()
    setFont('Brand B')
    expect(await result).toEqual({ requeue: true })
  })

  function queueUpdate({ canvas, target, button }: Awaited<ReturnType<typeof largeFrame>>) {
    const id = canvas.id
    const def = current(id, button.id)
    store.saveComponent(id, {
      ...def,
      rev: def.rev + 1,
      template: def.template.replace('class="btn"', 'class="btn next"'),
    })
    propagation.enqueue('propagate', id, [button.id], actor, { onlyFrameIds: [target.id] })
  }

  it('retries an in-flight render after a property commit on its canvas', async () => {
    const { holdPropertyCommit } = await import('../server/canvas/frames/propertyCommit.ts')
    const setup = await largeFrame()
    const { canvas, target } = setup
    const original = store.rerenderFrame.bind(store)
    const rerender = vi.spyOn(store, 'rerenderFrame').mockImplementationOnce((id, html) => {
      const release = holdPropertyCommit(canvas.id)
      setImmediate(release)
      return original(id, html)
    })
    queueUpdate(setup)
    await propagation.whenIdle()
    expect(rerender).toHaveBeenCalledTimes(2)
    expect(target.html).toContain('btn next')
  })

  it('times out a stuck render without dropping the next canvas waiting for the worker', async () => {
    const first = await largeFrame()
    const second = await largeFrame()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const send = vi.spyOn(Piscina.prototype, 'run').mockImplementationOnce((_task, options) => {
      const signal = options?.signal
      if (!(signal instanceof AbortSignal)) throw new Error('expected a cancellable render')
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldClearNativeTimers: true })
    try {
      queueUpdate(first)
      queueUpdate(second)
      // Start both turns at the same clock time. Only the first can dispatch.
      await new Promise((resolve) => setImmediate(resolve))
      await new Promise((resolve) => setImmediate(resolve))
      vi.advanceTimersByTime(propagation.TURN_TIMEOUT_MS)
    } finally {
      vi.useRealTimers()
    }
    await propagation.whenIdle()
    expect(errors).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(2)
    expect(first.target.html).not.toContain('btn next')
    expect(second.target.html).toContain('btn next')
  })

  it('keeps the last visit pending and retries a concurrent edit against the latest HTML', async () => {
    const setup = await largeFrame()
    const {
      canvas: { id },
      target,
      button,
    } = setup
    queueUpdate(setup)
    await new Promise((resolve) => setImmediate(resolve))
    expect(propagation.isPending(id, 'propagate', button.id)).toBe(true)
    store.updateFrame(target.id, { html: target.html.replace('text 1', 'concurrent') }, actor.name)
    await propagation.whenCanvasIdle(id)
    expect(target.html).toContain('concurrent')
    expect(target.html).toContain('btn next')
    expect(propagation.isPending(id, 'propagate', button.id)).toBe(false)
  })

  it('uses the live store when a pasted main needs a lookup in another frame', async () => {
    const { canvas, target, button } = await largeFrame()
    const pasted = `<button ${DOOP_ATTR.component}="${button.id}">Copy</button>`
    store.updateFrame(target.id, { html: target.html.replace('</body>', pasted + '</body>') }, actor.name)
    const main = current(canvas.id, button.id)
    propagation.enqueue('propagate', canvas.id, [button.id], actor, { onlyFrameIds: [target.id] })
    await propagation.whenIdle()
    expect(current(canvas.id, button.id)).toBe(main)
    expect(target.html).not.toContain(pasted)
    expect(target.html.split(`${DOOP_ATTR.instance}="${button.id}"`)).toHaveLength(3)
  })

  it('cancels an outstanding render and processes the next one on a healthy worker', async () => {
    const { canvas, target, button, buttonMain } = await largeFrame()
    const cancel = new AbortController()
    const result = actions.propagateIntoFrame(canvas.id, target.id, [button.id], actor, { signal: cancel.signal })
    await Promise.resolve()
    cancel.abort(new Error('turn cancelled'))
    await expect(result).rejects.toThrow('turn cancelled')
    restyle(buttonMain.id, 'recovered')
    await propagation.whenIdle()
    expect(target.html).toContain('btn recovered')
  })
})
