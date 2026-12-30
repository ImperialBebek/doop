import { FrameHtmlNotLoadedError, setHtml, unloadHtml } from '../server/canvas/frames/frameHtml.ts'
import { transaction } from '../server/db/writes/journal.ts'
import { DependencyIndex } from '../shared/dependencyIndex.ts'
import { componentsNesting, referenceNames, referenceStyles } from '../shared/componentCommands.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

/* every engine parse of a document, by what was parsed: how a test knows which frames were read */
const parsed = vi.hoisted(() => ({ documents: [] as string[] }))

vi.mock('../server/canvas/workBudget.ts', async (original) => {
  const real = await original<typeof import('../server/canvas/workBudget.ts')>()
  return {
    ...real,
    parse: ((html: string, options?: never) => {
      parsed.documents.push(html)
      return real.parse(html, options)
    }) as typeof real.parse,
  }
})

import { buildMcpServer } from '../server/agents/mcp.ts'
import { store } from '../server/canvas/store.ts'
import * as actions from '../server/canvas/actions.ts'
import * as propagation from '../server/canvas/frames/propagation.ts'
import { blankComponent } from '../server/canvas/components/components.ts'
import { catalog, componentDetail, usageOf } from '../server/canvas/components/componentActions.ts'
import { placementsOf } from '../server/canvas/components/componentPlacements.ts'
import { onOperation } from '../server/canvas/workBudget.ts'
import type { Actor, Canvas } from '../shared/types.ts'
import { DOOP_ATTR } from '../shared/doopAttrs.ts'

const OWNER = 'owner-usage'
const actor = { name: 'Tester', kind: 'user', color: '#000', clientId: 'x' } as unknown as Actor

const doc = (body: string) => `<!doctype html><html><head><style></style></head><body>${body}</body></html>`
const framed = (id: string) => store.getFrame(id)!.html

/** Usage as it was computed before the index: one split of every frame per component. */
function oldUsageOf(canvas: Canvas, id: string) {
  const marker = ` ${DOOP_ATTR.instance}="${id}"`
  const frames = canvas.frames.flatMap((frame) => {
    const instances = frame.html.split(marker).length - 1
    return instances
      ? [{ id: frame.id, name: frame.name, instances, approved: frame.approval?.status === 'ready_for_dev' }]
      : []
  })
  return { instances: frames.reduce((total, frame) => total + frame.instances, 0), frames }
}

/** Five components (one nesting another, one unused) across twenty frames, some approved. */
function fixture() {
  const canvas = store.createCanvas('usage test', OWNER)
  const make = (name: string, markup: (id: string) => string) => {
    const def = blankComponent({ name, by: 'Tester' })
    store.saveComponent(canvas.id, def)
    const frame = actions.createFrame(canvas.id, { name: `${name} main`, html: '' }, actor)!
    actions.updateFrame(frame.id, { html: doc(markup(def.id)) }, actor)
    return { def, frame }
  }
  const button = make('Button', (id) => `<button class="btn" ${DOOP_ATTR.component}="${id}"><span>Buy</span></button>`)
  const tag = make('Tag', (id) => `<span class="tag" ${DOOP_ATTR.component}="${id}">New</span>`)
  const card = make(
    'Card',
    (id) => `<div class="card" ${DOOP_ATTR.component}="${id}"><h2>T</h2><doop-use component="Button"></doop-use></div>`,
  )
  const row = make('Row', (id) => `<li class="row" ${DOOP_ATTR.component}="${id}"><span>Row</span></li>`)
  const unused = make('Unused', (id) => `<i ${DOOP_ATTR.component}="${id}">x</i>`)
  const bodies = [
    `<doop-use component="Button"></doop-use><doop-use component="Button"></doop-use>`,
    `<doop-use component="Card"></doop-use><doop-use component="Tag"></doop-use>`,
    `<ul><doop-use component="Row"></doop-use><doop-use component="Row"></doop-use><doop-use component="Row"></doop-use></ul>`,
    `<p>no components, but the text data-doop-instance="${button.def.id}" in a paragraph</p>`,
    `<p>plain</p>`,
  ]
  const frames = Array.from({ length: 20 }, (_, index) => {
    const frame = actions.createFrame(canvas.id, { name: `Page ${index}`, html: '' }, actor)!
    actions.updateFrame(frame.id, { html: doc(bodies[index % bodies.length]!) }, actor)
    if (index % 4 === 0) actions.setFrameApproval(frame.id, true, { id: 'u', name: 'Reviewer' })
    return frame
  })
  return { canvas, button, tag, card, row, unused, frames }
}

afterEach(async () => {
  vi.restoreAllMocks()
  await propagation.whenIdle()
})

describe('component usage', () => {
  it('skips malformed overrides while keeping nested references and colors', () => {
    const overrides = JSON.stringify({
      broken: null,
      icon: {
        style: { background: ['#bad'], color: '#abc' },
        use: { props: { tint: '#def', other: ['#bad'] }, parts: { label: { swap: 'Badge' } } },
      },
    })
    const html = `<doop-use component="Card" overrides='${overrides}'></doop-use>`
    expect(Object.fromEntries(referenceNames(html))).toEqual({ Card: 1, Badge: 1 })
    expect(referenceStyles(html).declarations).toEqual(['color:#abc', 'color:#def'])
  })

  it('is what splitting every frame per component gave', () => {
    const { canvas, frames } = fixture()
    for (const def of canvas.components ?? []) expect(usageOf(canvas, def.id)).toEqual(oldUsageOf(canvas, def.id))
    expect(usageOf(canvas, 'nosuch')).toEqual({ instances: 0, frames: [] })
    /* and again after a write, a rename, an approval and a delete */
    actions.updateFrame(frames[4]!.id, { html: doc(`<doop-use component="Tag"></doop-use>`) }, actor)
    actions.updateFrame(frames[0]!.id, { name: 'Renamed' }, actor)
    actions.setFrameApproval(frames[1]!.id, true, { id: 'u', name: 'Reviewer' })
    actions.deleteFrame(frames[2]!.id, actor)
    for (const def of canvas.components ?? []) expect(usageOf(canvas, def.id)).toEqual(oldUsageOf(canvas, def.id))
  })

  it('lists what is placed, and apart from it what comes inside another component', () => {
    const { canvas, button, tag, frames } = fixture()
    const named = (placement: { frames: { name: string; instances: number }[] }) =>
      Object.fromEntries(placement.frames.map((frame) => [frame.name, frame.instances]))
    /* two on every fifth page and one in the main of Card. Not the pages a Card brings one to, nor
       one that only spells the attribute in its text */
    expect(placementsOf(canvas).get(button.def.id)).toMatchObject({ instances: 9, inside: ['Card'] })
    const buttons = { 'Card main': 1, 'Page 0': 2, 'Page 5': 2, 'Page 10': 2, 'Page 15': 2 }
    expect(named(placementsOf(canvas).get(button.def.id)!)).toEqual(buttons)
    expect(componentDetail(canvas, button.def).usage_by_frame).toEqual(placementsOf(canvas).get(button.def.id)!.frames)
    expect(placementsOf(canvas).get(tag.def.id)).toMatchObject({ instances: 4, inside: [] })

    actions.updateFrame(frames[0]!.id, { html: doc(`<doop-use component="Tag"></doop-use>`), name: 'Renamed' }, actor)
    actions.setFrameApproval(frames[10]!.id, true, { id: 'u', name: 'Reviewer' })
    actions.deleteFrame(frames[5]!.id, actor)
    const after = placementsOf(canvas)
    expect(named(after.get(button.def.id)!)).toEqual({ 'Card main': 1, 'Page 10': 2, 'Page 15': 2 })
    expect(named(after.get(tag.def.id)!)).toMatchObject({ Renamed: 1 })
    expect(after.get(button.def.id)!.frames.find((frame) => frame.name === 'Page 10')).toMatchObject({ approved: true })
  })

  it('reads each frame once for the lists, and only written frames after that', async () => {
    const { canvas, frames } = fixture()
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildMcpServer('Owner', OWNER).connect(serverSide)
    const client = new Client({ name: 'usage-test', version: '0' })
    await client.connect(clientSide)
    const listed = async () => {
      const response = (await client.callTool({
        name: 'get_canvas',
        arguments: { canvas_id: canvas.id, agent_name: 'Tester' },
      })) as { content: { text?: string }[] }
      const data = JSON.parse(response.content[0]!.text!) as { components: { name: string; instances: number }[] }
      return Object.fromEntries(data.components.map((entry) => [entry.name, entry.instances]))
    }
    let read = 0
    const stop = onOperation({ begin: (operation) => void (operation.name === 'describe frame' && read++), end() {} })
    try {
      const counts = Object.fromEntries(catalog(canvas).map((entry) => [entry.name, entry.instances]))
      expect(counts).toEqual({ Button: 9, Tag: 4, Card: 4, Row: 12, Unused: 0 })
      expect(read).toBe(canvas.frames.length)
      /* however many components there are, and whichever list asks */
      expect(await listed()).toEqual(counts)
      expect(catalog(canvas)).toHaveLength(5)
      expect(read).toBe(canvas.frames.length)

      actions.updateFrame(frames[4]!.id, { html: doc(`<doop-use component="Tag"></doop-use>`) }, actor)
      expect(await listed()).toEqual({ ...counts, Tag: 5 })
      expect(read).toBe(canvas.frames.length + 1)
    } finally {
      stop()
      await client.close()
    }
  })

  it('parses no frame that only uses a component when update_component changes it', async () => {
    const { canvas, button, frames } = fixture()
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildMcpServer('Owner', OWNER).connect(serverSide)
    const client = new Client({ name: 'usage-test', version: '0' })
    await client.connect(clientSide)
    const using = frames.filter((frame) => framed(frame.id).includes(`data-doop-instance="${button.def.id}"`))
    expect(using.length).toBeGreaterThan(0)
    /* each frame as it was when the call began: what parsing it would have handed the engine */
    const before = using.map((frame) => framed(frame.id))
    parsed.documents.length = 0
    const response = (await client.callTool({
      name: 'update_component',
      arguments: { canvas_id: canvas.id, agent_name: 'Tester', component: 'Button', css: '.btn { color: red }' },
    })) as { isError?: boolean }
    expect(response.isError).toBeFalsy()
    /* the instances follow later, in the propagation queue: the call itself reads none of their frames */
    for (const html of before) expect(parsed.documents).not.toContain(html)
    await client.close()
  })
})

describe('component dependencies', () => {
  it('keeps each direction equal to a fresh rebuild through duplicate removal, swaps, reset and detach', () => {
    const graph = new DependencyIndex()
    const state = new Map<string, Map<string, number>>()
    const change = (frame: string, refs: string[]) => {
      const counts = new Map<string, number>()
      for (const ref of refs) counts.set(ref, (counts.get(ref) ?? 0) + 1)
      state.set(frame, counts)
      graph.replace(frame, 'stamp', counts)
      for (const target of ['a', 'b']) {
        const rebuilt = new Map(
          [...state].flatMap(([key, edges]) => (edges.has(target) ? [[key, edges.get(target)!] as const] : [])),
        )
        expect(graph.consumers(target) ?? new Map()).toEqual(rebuilt)
      }
      for (const [key, edges] of state) expect(graph.dependencies(key, 'stamp')).toEqual(edges)
    }
    change('one', ['a', 'a'])
    change('two', ['b'])
    change('one', ['a'])
    change('one', ['b'])
    change('one', ['a'])
    change('one', [])
    graph.delete('two')
    expect(graph.consumers('b')).toBeUndefined()
    expect(graph.dependencies('two', 'stamp')).toBeUndefined()
  })

  it('does not count an unloaded page as empty, or return a rolled back edit at a reused stamp', () => {
    const { canvas, button, tag, frames } = fixture()
    const frame = frames[0]!
    const original = frame.html
    unloadHtml(frame)
    expect(() => usageOf(canvas, button.def.id)).toThrow(FrameHtmlNotLoadedError)
    setHtml(frame, original)
    expect(usageOf(canvas, button.def.id)).toEqual(oldUsageOf(canvas, button.def.id))
    const counted = usageOf(canvas, button.def.id)
    unloadHtml(frame)
    expect(usageOf(canvas, button.def.id)).toEqual(counted)
    setHtml(frame, original)
    const stamp = frame.updatedAt + 1
    expect(() =>
      transaction(() => {
        frame.updatedAt = stamp
        frame.html = '<p>draft</p>'
        expect(usageOf(canvas, button.def.id).frames.some((f) => f.id === frame.id)).toBe(false)
        throw new Error('rolled back')
      }),
    ).toThrow('rolled back')
    frame.html = original
    expect(usageOf(canvas, button.def.id)).toEqual(oldUsageOf(canvas, button.def.id))
    expect(usageOf(canvas, tag.def.id)).toEqual(oldUsageOf(canvas, tag.def.id))
    expect(usageOf({ ...canvas }, button.def.id)).toEqual(usageOf(canvas, button.def.id))
  })

  it('follows names, swaps and transitive parents once even with a cyclic definition', () => {
    const { button, card, row, tag } = fixture()
    const defs = [
      { ...button.def, template: '<doop-use component="Row"></doop-use>' },
      { ...row.def, template: '<doop-use component="Card"></doop-use>' },
      { ...card.def, template: '<doop-use component="Button"></doop-use>' },
      {
        ...tag.def,
        template: `<doop-use component="Other" overrides='{"root":{"swap":"${button.def.id}"}}'></doop-use>`,
      },
    ]
    expect(componentsNesting(defs, button.def.id)).toEqual(new Set([row.def.id, card.def.id, tag.def.id]))
  })
})
