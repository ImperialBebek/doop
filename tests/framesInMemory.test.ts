import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import { restingMap, wakingMap } from '../shared/frameLift.ts'
import { unpackMap } from '../shared/frameMap.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import { wakingHtml } from '../shared/frameWake.ts'
import type { Frame } from '../shared/types.ts'
import { frameSnapshots } from '../server/canvas/frames/frameSnapshot.ts'
import {
  carriesHtml,
  htmlKey,
  htmlLoaded,
  instancesShown,
  isCanvasElement,
  loadedHtmlLength,
  residentOverview,
  unloadHtml,
} from '../server/canvas/frames/frameHtml.ts'
import { mappedBrowserSource } from '../server/canvas/frames/browserSource.ts'
import { sentWhole } from '../server/canvas/frames/frameViews.ts'
import prepare from '../server/canvas/frames/pageFrameWorker.ts'
import { packWithDigest } from '../server/canvas/frames/viewDigest.ts'
import { viewDigest } from '../shared/viewDigest.ts'
import { currentFrameMap, frameMapOf, keepFrameMap, standingMap } from '../server/canvas/frames/frameMaps.ts'
import { onOperation } from '../server/canvas/workBudget.ts'

/* A large frame of components is held as its references (server/canvas/frames/frameMaps.ts): its HTML is
   written out when it is read, and what is asked of every frame needs no reading. */

const def: ComponentDef = {
  ...blankComponent(() => 'cpicture01', { name: 'Picture', by: 'Ada', now: 1 }),
  rev: 1,
  template: `<figure data-doop-part="root"><b data-doop-part="name" data-doop-prop="label">Name</b><i data-doop-part="fill">${'x'.repeat(40_000)}</i></figure>`,
  props: [{ name: 'label', type: 'text' }],
}
const source = (id: string, copies = 3) =>
  `<html><body><p>Before ${id}</p>${Array.from({ length: copies }, (_, at) => `<doop-use component="cpicture01" id="p${String(at).padStart(5, '0')}" label="Row ${at}"></doop-use>`).join('')}</body></html>`

function frameOf(id: string, copies?: number): Frame {
  const { view, map } = wakingMap(source(id, copies), [def], id)
  const box = { x: 0, y: 0, width: 10, height: 10 }
  const frame: Frame = {
    id,
    canvasId: 'canvas',
    name: id,
    ...box,
    html: view,
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'Ada',
  }
  keepFrameMap(frame, map)
  return frame
}

/* enough other frames to take all the room there is for written out HTML */
const crowdOut = () => Array.from({ length: 12 }, (_, at) => frameOf(`other${at}`, 90))

let written: string[] = []
let stop = () => {}
beforeEach(() => {
  written = []
  stop = onOperation({ begin: ({ name }) => written.push(name), end: () => {} })
})
afterEach(() => stop())

describe('a large frame in memory', () => {
  it('reads as the HTML it was given, whether or not that had to be written out again', () => {
    const frame = frameOf('read')
    const html = wakingHtml(source('read'), [def], 'read')
    expect(frame.html).toBe(html)
    expect(written).toEqual([])
    crowdOut()
    expect(frame.html).toBe(html)
    expect(frameMapOf(frame)!.view).toBe(html)
    expect(written).toEqual(['write out frame read'])
    expect({ ...frame }.html).toBe(html)
  })

  it('answers what is asked of every frame without writing it out', () => {
    const frame = frameOf('asked')
    const length = frame.html.length
    crowdOut()
    expect(htmlLoaded(frame)).toBe(true)
    expect(isCanvasElement(frame)).toBe(false)
    expect(loadedHtmlLength(frame)).toBe(length)
    expect(residentOverview(frame)).toMatchObject({ length, empty: false, syncMarker: undefined })
    expect([...instancesShown(frame)]).toEqual([['cpicture01', 3]])
    expect(currentFrameMap(frame, [def])?.source).toBe(source('asked'))
    expect(written).toEqual([])
  })

  it('is sent whole to whoever is in its canvas, and to a worker as its references', () => {
    const frame = frameOf('sent')
    const { html } = frame
    crowdOut()
    expect(carriesHtml(frame)).toBe(true)
    const document = frameSnapshots()(frame)
    expect(written).toEqual([])
    /* as server/canvas/frames/workerDocument.ts writes it out */
    if ('html' in document) throw new Error('sent with its HTML')
    expect(wakingHtml(document.source, document.defs, document.id)).toBe(html)
  })

  it('shows a component as it was until it is rendered again', () => {
    const frame = frameOf('changed')
    const { html } = frame
    const changed = { ...def, rev: 2, template: def.template.replace('<figure', '<figure class="new"') }
    crowdOut()
    expect(frame.html).toBe(html)
    expect(currentFrameMap(frame, [changed])).toBeUndefined()
  })

  it('goes on without its HTML after a component change that shows nothing', () => {
    const frame = frameOf('unseen')
    const { html } = frame
    const described = { ...def, rev: 2, renderRev: 1, description: 'A picture with its name' }
    keepFrameMap(frame, restingMap(html, [described]).map)
    expect(standingMap(frame)?.defs).toEqual([described])
    expect(currentFrameMap(frame, [described])).toBe(standingMap(frame))
    crowdOut()
    written = []
    expect(frame.html).toBe(html)
    expect(written).toEqual(['write out frame unseen'])
  })

  it('has the checksum a browser compares with from the worker that rendered it', () => {
    const limits = { maxChars: 50_000_000, maxMs: 5000 }
    const { view = '', map } = prepare({ canvasId: 'canvas', id: 'sum', stored: source('sum'), defs: [def], limits })
    const frame = { ...frameOf('sum'), html: view }
    keepFrameMap(frame, unpackMap(source('sum'), view, map!, [def]))
    crowdOut()
    const sent = mappedBrowserSource(frame, [def], () => frame.html)
    expect(sent).toMatchObject({ source: source('sum'), digest: viewDigest(view) })
    expect(written).toEqual([])
  })

  it('keeps its version when it lets go of its HTML, and has another once it is written', () => {
    const { view, map } = wakingMap(source('version'), [def], 'version')
    const frame = { ...frameOf('version'), html: view }
    const version = htmlKey(frame)
    keepFrameMap(frame, map)
    expect(standingMap(frame)).toBeDefined()
    expect(htmlKey(frame)).toBe(version)
    crowdOut()
    expect(frame.html).toBe(view)
    expect(htmlKey(frame)).toBe(version)
    frame.html = view.replace('Before', 'After')
    expect(htmlKey(frame)).not.toBe(version)
  })

  it('is sent whole only where its source will not do', () => {
    const { view, map } = wakingMap(source('saved'), [def], 'saved')
    const frame = { ...frameOf('saved'), html: view }
    keepFrameMap(frame, unpackMap(source('saved'), view, packWithDigest(map!, view, [def])!, [def]))
    const moved = frameOf('moved')
    moved.html = moved.html.replace('Before', 'After')
    currentFrameMap(moved, [def])
    crowdOut()
    written = []
    const whole = (mode: 'source' | 'composed', { defs = [def], streaming = false } = {}) => {
      const resources = { tokens: [], themes: [], components: defs }
      return [frame, moved].filter((one) => sentWhole(one, resources, mode, streaming, 'worker')).map(({ id }) => id)
    }
    expect(whole('source')).toEqual(['moved'])
    expect(whole('composed')).toEqual(['saved', 'moved'])
    expect(whole('source', { streaming: true })).toEqual(['saved', 'moved'])
    expect(whole('source', { defs: [{ ...def }] })).toEqual(['saved', 'moved'])
    expect(mappedBrowserSource(frame, [{ ...def }], () => view)).toBeUndefined()
    expect(mappedBrowserSource(moved, [def], () => 'as a worker wrote it')?.digest).toBe(
      viewDigest('as a worker wrote it'),
    )
    expect(whole('source')).toEqual([])
    expect(written).toEqual([])
  })

  it('holds the HTML of a write until that is lined up with its source', () => {
    const frame = frameOf('edited')
    frame.html = frame.html.replace('Before', 'After')
    expect(standingMap(frame)).toBeUndefined()
    crowdOut()
    expect(frame.html).toContain('<p>After edited</p>')
    expect(written).toEqual([])
    const map = currentFrameMap(frame, [def])!
    expect(map.source).toBe(source('edited').replace('Before', 'After'))
    expect(standingMap(frame)).toBe(frameMapOf(frame))
    crowdOut()
    expect(frame.html).toBe(wakingHtml(map.source, [def], 'edited'))
  })

  it('keeps the HTML of a frame its source does not give back to the character', () => {
    const { view, map } = wakingMap(source('inexact'), [def], 'inexact')
    const frame = { ...frameOf('inexact'), html: view }
    keepFrameMap(frame, { ...restingMap(view, [def]).map!, view, exact: false, source: map!.source })
    crowdOut()
    expect(frame.html).toBe(view)
    expect(written).toEqual([])
    expect(standingMap(frame)).toBeUndefined()
  })

  it('keeps the HTML of a frame stored without ids, which would get others each time', () => {
    const stored = source('noids').replaceAll(/ id="[^"]*"/g, '')
    const { view, map } = wakingMap(stored, [def], 'noids')
    expect(map!.exact).toBe(false)
    const frame = { ...frameOf('noids'), html: view }
    keepFrameMap(frame, map)
    crowdOut()
    expect(frame.html).toBe(view)
    expect(written).toEqual([])
    /* its next save stores the ids it was given: from then on it is held as its references */
    const saved = restingMap(view, [def]).map!
    keepFrameMap(frame, saved)
    crowdOut()
    expect(frame.html).toBe(view)
    expect(written).toEqual(['write out frame noids'])
  })

  it('goes with its page', () => {
    const frame = frameOf('left')
    unloadHtml(frame)
    expect(htmlLoaded(frame)).toBe(false)
    expect(frameMapOf(frame)).toBeUndefined()
    expect(() => frame.html).toThrow('before its page')
  })

  it('does not keep the HTML in memory by another way', () => {
    setFlagsFromString('--expose-gc')
    const collect = runInNewContext('gc') as () => void
    const held = () => {
      collect()
      return process.memoryUsage().heapUsed / 1024 / 1024
    }
    crowdOut()
    const before = held()
    /* 40 frames of about 3.6 million characters: 140 MB of HTML */
    const frames = Array.from({ length: 40 }, (_, at) => frameOf(`many${at}`, 90))
    expect(held() - before).toBeLessThan(30)
    expect(frames.every((frame) => loadedHtmlLength(frame) > 3_500_000)).toBe(true)
  })
})
