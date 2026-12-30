import { Piscina } from 'piscina'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import { restingMap, wakingMap } from '../shared/frameLift.ts'
import { packMap } from '../shared/frameMap.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import { restingHtml } from '../shared/frameRest.ts'
import { wakingHtml } from '../shared/frameWake.ts'
import { DOOP_ATTR } from '../shared/doopAttrs.ts'
import type { Frame } from '../shared/types.ts'
import { priorState } from '../server/canvas/actions/versions.ts'
import {
  deleteFrame,
  dropFrameSaves,
  restFramesThrough,
  saveComponent,
  saveFrame,
  saveFrameNow,
  saveFrameVersion,
  settleWrites,
} from '../server/db/persist.ts'
import { forgetView, unloadHtml } from '../server/canvas/frames/frameHtml.ts'
import { frameMapOf, keepFrameMap, standingMap } from '../server/canvas/frames/frameMaps.ts'
import { beginOperation, onOperation, withinOperation } from '../server/canvas/workBudget.ts'

const insert = vi.hoisted(() => vi.fn<(row: unknown) => void>())
vi.mock('../server/db/index.ts', async () => {
  const { frameVersions } = await import('../server/db/schema.ts')
  /* the queries the save path makes, all finding nothing */
  const found = async () => []
  const rows = { orderBy: () => ({ limit: found, offset: found }) }
  const db = {
    insert: (table: unknown) => ({
      values: (row: unknown) =>
        table === frameVersions
          ? insert(row)
          : /* a frame's row, written in one statement with what it uses (writeOutlined) */
            {
              onConflictDoUpdate: () => ({ returning: () => insert(row) }),
              onConflictDoNothing: async () => insert(row),
            },
    }),
    select: () => ({ from: () => ({ where: () => rows }) }),
    delete: () => ({ where: async () => {} }),
    execute: async () => {},
    transaction: (work: (tx: unknown) => Promise<unknown>) => work(db),
  }
  return { db }
})

restFramesThrough(() => [])
afterEach(() => {
  vi.restoreAllMocks()
  insert.mockClear()
})

function large(id: string): Frame {
  return {
    id,
    canvasId: 'canvas',
    name: id,
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    html: `<div ${DOOP_ATTR.instance}="chip">${id}${'x'.repeat(35000)}</div>`,
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'Ada',
  }
}

function pauseCompaction() {
  let finish!: () => void
  const paused = new Promise<void>((resolve) => {
    finish = resolve
  })
  const started = new Promise<void>((resolve) => {
    vi.spyOn(Piscina.prototype, 'run').mockImplementationOnce(async () => {
      resolve()
      await paused
      return { ok: true, parsedBytes: 10, parseMs: 1, output: { source: 'old' } }
    })
  })
  return { started, finish }
}

it('does not insert an old row after deletion, even if its id is reused', async () => {
  const frame = large('deleted')
  const work = pauseCompaction()
  saveFrame(frame, true)
  await work.started
  deleteFrame(frame.id, frame.canvasId)
  const replacement = { ...frame, html: 'replacement' }
  saveFrame(replacement)
  work.finish()
  await settleWrites(() => replacement)
  expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ html: 'replacement' }))
})

it('does not write the saves still waiting when their canvas is deleted', async () => {
  const frame = large('of a deleted canvas')
  saveFrame(frame)
  dropFrameSaves([frame])
  await settleWrites(() => frame)
  expect(insert).not.toHaveBeenCalled()
})

it('cannot let an earlier compaction overwrite a newer save', async () => {
  const frame = large('updated')
  const work = pauseCompaction()
  saveFrame(frame, true)
  await work.started
  frame.html = 'newer'
  frame.updatedAt++
  saveFrame(frame, true)
  work.finish()
  await settleWrites(() => frame)
  expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ html: 'newer', updatedAt: 2 }))
})

it('stores every save of a burst compactly, however many wait for the worker', async () => {
  const frames = Array.from({ length: 8 }, (_, i) => large('burst-' + i))
  const work = pauseCompaction()
  const rest = vi.spyOn(Piscina.prototype, 'run')
  for (const frame of frames) saveFrame(frame, true)
  await work.started
  expect(insert).not.toHaveBeenCalled()
  rest.mockImplementation(async () => ({ ok: true, parsedBytes: 10, parseMs: 1, output: { source: 'compact' } }))
  work.finish()
  await settleWrites(() => undefined)
  expect(insert.mock.calls.map(([row]) => (row as { html: string }).html)).toEqual(['old', ...Array(7).fill('compact')])
})

describe('a large frame edited again', () => {
  const def = {
    ...blankComponent(() => 'cbutton002', { name: 'Button', by: 'Ada', now: 1 }),
    rev: 1,
    template: '<button data-doop-part="root" data-doop-prop="label">Buy</button>',
    props: [{ name: 'label', type: 'text' as const }],
  }
  const buttons = Array.from(
    { length: 400 },
    (_, at) => `<doop-use component="cbutton002" id="b${String(at).padStart(5, '0')}" label="Row ${at}"></doop-use>`,
  ).join('')
  const source = `<main><p>Before</p>${buttons}</main>`

  /** Every conversion the worker is asked for, answered as it would. */
  function countConversions() {
    return vi.spyOn(Piscina.prototype, 'run').mockImplementation(async (task) => {
      const { html, defs } = task as { html: string; defs: ComponentDef[] }
      const { source, map } = restingMap(html, defs)
      return { ok: true, parsedBytes: 1, parseMs: 1, output: { source, map: map && packMap(map, defs) } }
    })
  }

  beforeAll(async () => {
    restFramesThrough(() => [def])
    saveComponent('canvas', def, true)
    await settleWrites(() => undefined)
    insert.mockClear()
  })
  afterAll(() => restFramesThrough(() => []))

  const lastRow = () => (insert.mock.calls.at(-1)![0] as { html: string }).html

  it('is converted whole once, and after that only where it changed', async () => {
    const conversions = countConversions()
    const frame: Frame = { ...large('again'), html: wakingHtml(source, [def], 'again') }
    expect(frame.html.length).toBeGreaterThan(32 * 1024)
    saveFrame(frame, true)
    await settleWrites(() => frame)
    expect(lastRow()).toBe(source)
    for (const [from, to] of [
      ['Before', 'After'],
      ['>Row 7<', '>Row seven<'],
    ] as const) {
      frame.html = frame.html.replace(from, to)
      frame.updatedAt++
      saveFrame(frame, true)
      await settleWrites(() => frame)
      expect(lastRow()).toBe(restingHtml(frame.html, [def]))
      expect(lastRow().length).toBeLessThan(source.length + 20)
    }
    expect(conversions).toHaveBeenCalledTimes(1)
  })

  it('files the version an edit replaced from the same map', async () => {
    const conversions = countConversions()
    const frame: Frame = { ...large('version'), html: wakingHtml(source, [def], 'version') }
    saveFrame(frame, true)
    await settleWrites(() => frame)
    const prior = priorState(frame)
    frame.html = frame.html.replace('Before', 'After')
    saveFrameVersion({ ...prior, id: 'v', frameId: frame.id, savedAt: 1, savedBy: 'Ada', htmlBytes: 1 }, prior.map)
    await settleWrites(() => undefined)
    expect(lastRow()).toBe(source)
    expect(conversions).toHaveBeenCalledTimes(1)
  })

  it('leaves the map of a rendering made while it was converted, which saved nothing', async () => {
    const frame: Frame = { ...large('rendered'), html: wakingHtml(source, [def], 'rendered') }
    const work = pauseCompaction()
    saveFrame(frame, true)
    await work.started
    /* as a component change leaves it (actions/propagation.ts): other HTML, no save */
    const { view, map } = wakingMap(source.replace('Before', 'After'), [def], 'rendered')
    frame.html = view
    keepFrameMap(frame, map)
    work.finish()
    await settleWrites(() => frame)
    expect(insert).toHaveBeenCalledTimes(1)
    expect(frameMapOf(frame)?.source).toBe(map!.source)
    expect(frame.html).toBe(view)
  })

  it('stores a frame held as its references, and the version an edit replaced, as they are', async () => {
    const conversions = countConversions()
    const operations: string[] = []
    const stop = onOperation({ begin: ({ name }) => operations.push(name), end: () => {} })
    try {
      const frame: Frame = { ...large('held'), html: wakingHtml(source, [def], 'held') }
      keepFrameMap(frame, wakingMap(source, [def], 'held').map)
      const prior = priorState(frame)
      expect(prior.standing).toBe(true)
      saveFrame(frame, true)
      await settleWrites(() => frame)
      expect(lastRow()).toBe(source)
      const version = { ...prior, id: 'v', frameId: frame.id, savedAt: 1, savedBy: 'Ada', htmlBytes: 1 }
      saveFrameVersion(version, prior.map, prior.standing)
      await settleWrites(() => undefined)
      expect(lastRow()).toBe(source)
      expect(conversions).not.toHaveBeenCalled()
      expect(operations.filter((name) => name.startsWith('compact'))).toEqual([])
    } finally {
      stop()
    }
  })

  it.each([
    { where: 'markup', change: { template: def.template.replace('Buy', '<img src="/a/pic123.png">') } },
    {
      where: 'choices',
      change: {
        template: def.template.replace('>Buy', '><img data-doop-part="pic" data-doop-prop="pic">'),
        props: [{ name: 'pic', type: 'enum' as const, options: ['/a/pic123.png'], default: '/a/pic123.png' }],
      },
    },
    { where: 'nothing', change: {} },
  ])('files the assets of a frame held as its references: named by $where', async ({ where, change }) => {
    const filled = { ...def, ...change }
    const using = { ...filled, template: filled.template.replace('<button ', `<button class="${'wide '.repeat(30)}" `) }
    restFramesThrough(() => [using])
    saveComponent('canvas', using, true)
    const written: string[] = []
    const stop = onOperation({ begin: ({ name }) => written.push(name), end: () => {} })
    try {
      const plain = source.replaceAll(/ label="[^"]*"/g, '')
      const { view, map } = wakingMap(plain, [using], 'assets')
      const frame: Frame = { ...large('assets'), html: view }
      keepFrameMap(frame, map)
      expect(standingMap(frame)).toBeDefined()
      forgetView(frame)
      saveFrame(frame, true)
      await settleWrites(() => frame)
      const refs = insert.mock.calls.map(([row]) => row).filter(Array.isArray)
      expect(refs).toEqual(view.includes('/a/pic123.png') ? [[{ assetId: 'pic123', frameId: 'assets' }]] : [])
      expect(view.includes('/a/pic123.png')).toBe(where !== 'nothing')
      /* its HTML is written out to look for them only when it can hold one */
      expect(written.filter((name) => name !== 'describe frame')).toEqual(
        where === 'nothing' ? [] : ['write out frame assets'],
      )
    } finally {
      stop()
      restFramesThrough(() => [def])
    }
  })

  it('leaves a design replaced whole to the worker, not written out to be compared', async () => {
    const wide = { ...def, template: def.template.replace('<button ', `<button class="${'wide '.repeat(90)}" `) }
    restFramesThrough(() => [wide])
    saveComponent('canvas', wide, true)
    const conversions = countConversions()
    const written: string[] = []
    const stop = onOperation({ begin: ({ name }) => written.push(name), end: () => {} })
    try {
      const { view, map } = wakingMap(source, [wide], 'replaced')
      const frame: Frame = { ...large('replaced'), html: view }
      keepFrameMap(frame, map)
      expect(standingMap(frame)).toBeDefined()
      forgetView(frame)
      frame.html = view.replace('Before', 'After')
      saveFrame(frame, true)
      await settleWrites(() => frame)
      expect(lastRow()).toBe(source.replace('Before', 'After'))
      expect(conversions).toHaveBeenCalledTimes(1)
      expect(written).not.toContain('write out frame replaced')
    } finally {
      stop()
      restFramesThrough(() => [def])
    }
  })

  describe('held as references to a component that has changed since', () => {
    const wide = { ...def, template: def.template.replace('<button ', `<button class="${'wide '.repeat(90)}" `) }
    const next = { ...wide, rev: 2, template: wide.template.replace('wide ', 'wider ') }

    beforeAll(() => {
      restFramesThrough(() => [next])
      saveComponent('canvas', next, true)
    })
    afterAll(() => restFramesThrough(() => [def]))

    function behind(id: string) {
      const { view, map } = wakingMap(source, [wide], id)
      const frame: Frame = { ...large(id), html: view }
      keepFrameMap(frame, map)
      expect(standingMap(frame)).toBeDefined()
      forgetView(frame)
      return { frame, view }
    }

    it('is written out by the worker, and stored as it shows', async () => {
      const { frame, view } = behind('behind')
      const written: string[] = []
      const stop = onOperation({ begin: ({ name }) => written.push(name), end: () => {} })
      try {
        saveFrame(frame, true)
        await settleWrites(() => frame)
        expect(lastRow()).toBe(restingHtml(view, [next]))
        expect(written).not.toContain('write out frame behind')
      } finally {
        stop()
      }
    })

    it('stays deleted when that happens while the worker writes it out', async () => {
      const { frame } = behind('deleted meanwhile')
      let finish!: () => void
      const paused = new Promise<void>((resolve) => (finish = resolve))
      const worker = vi.spyOn(Piscina.prototype, 'run').mockImplementation(async () => {
        await paused
        throw new Error('nobody needs it now')
      })
      vi.spyOn(console, 'error').mockReturnValue()
      saveFrame(frame, true)
      await vi.waitFor(() => expect(worker).toHaveBeenCalled())
      insert.mockClear()
      deleteFrame(frame.id, frame.canvasId)
      finish()
      await settleWrites(() => undefined)
      expect(insert).not.toHaveBeenCalled()
    })
  })

  it('holds a map no longer than the page it is of', () => {
    const frame = { ...large('left'), html: wakingHtml(source, [def], 'left') }
    keepFrameMap(frame, wakingMap(source, [def], 'left').map)
    expect(frameMapOf(frame)?.source).toBe(source)
    unloadHtml(frame)
    expect(frameMapOf(frame)).toBeUndefined()
  })
})

it('writes the frame as it became when a save that must land was overtaken', async () => {
  const frame = large('must-land')
  const work = pauseCompaction()
  const landed = saveFrameNow(frame)
  await work.started
  frame.html = 'newer'
  frame.updatedAt++
  saveFrame(frame)
  work.finish()
  await landed
  expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ html: 'newer', updatedAt: 2 }))
  await settleWrites(() => frame)
})

it('keeps the full document if the compaction worker fails', async () => {
  const frame = large('fallback')
  vi.spyOn(Piscina.prototype, 'run').mockRejectedValueOnce(new Error('worker stopped'))
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  saveFrame(frame, true)
  await settleWrites(() => frame)
  expect(log).toHaveBeenCalledWith(expect.stringContaining('compact'), frame.canvasId, expect.any(Error))
  expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ html: frame.html }))
})

/* the row is written after the edit that caused it has been answered, from its timer or its
   queue, which still run in the edit's async context */
it('stores a version and a row compactly after an edit that used most of its budget', async () => {
  const frame = large('spent')
  const work = vi
    .spyOn(Piscina.prototype, 'run')
    .mockResolvedValueOnce({ ok: true, parsedBytes: 10, parseMs: 146, output: { source: 'compact version' } })
    .mockResolvedValueOnce({ ok: true, parsedBytes: 10, parseMs: 148, output: { source: 'compact row' } })
  const edit = beginOperation('PATCH /api/frames/:id', frame.canvasId)
  edit.parseMs = 1_800
  withinOperation(edit, () => {
    saveFrameVersion({
      id: 'version',
      frameId: frame.id,
      canvasId: frame.canvasId,
      html: frame.html + 'before',
      width: 10,
      height: 10,
      savedAt: 1,
      savedBy: 'Ada',
      htmlBytes: 1,
    })
    saveFrame(frame, true)
  })
  await settleWrites(() => frame)
  expect(work).toHaveBeenCalledTimes(2)
  expect(insert.mock.calls.map(([row]) => (row as { html: string }).html).sort()).toEqual([
    'compact row',
    'compact version',
  ])
  expect(edit.parseMs).toBe(1_800)
})

it('stores a small frame compactly after an edit that used all of its budget', async () => {
  const def = {
    ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
    rev: 1,
    template: '<button data-doop-part="root" data-doop-prop="label">Buy</button>',
    props: [{ name: 'label', type: 'text' as const }],
  }
  restFramesThrough(() => [def])
  saveComponent('canvas', def, true)
  await settleWrites(() => undefined)
  insert.mockClear()
  try {
    const source = '<main><doop-use component="cbutton001" id="abc123" label="Old"></doop-use></main>'
    const frame = { ...large('small'), html: wakingHtml(source, [def], 'small') }
    const edit = beginOperation('PATCH /api/frames/:id', frame.canvasId)
    edit.parsedBytes = 96 * 1024 * 1024
    withinOperation(edit, () => saveFrame(frame, true))
    await settleWrites(() => frame)
    expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ html: source }))
  } finally {
    restFramesThrough(() => [])
  }
})

it('coalesces a burst and drains the latest state exactly once before the timer fires', async () => {
  const frame = { ...large('burst'), html: 'first' }
  saveFrame(frame)
  frame.html = 'second'
  saveFrame(frame)
  expect(insert).not.toHaveBeenCalled()
  await settleWrites(() => frame)
  await settleWrites(() => frame)
  expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ html: 'second' }))
})
