import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import { DOOP_ATTR, FIGMA_COMPONENT_ATTR } from '../shared/doopAttrs.ts'
import { wakingMap } from '../shared/frameLift.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import { wakingHtml } from '../shared/frameWake.ts'
import { remapFrameTargets } from '../shared/prototype.ts'
import type { Frame } from '../shared/types.ts'

/* What a copied page or canvas is made of (server/canvas/frames/frameCopies.ts). Large frames are copied as their
   references: nothing writes them out on this thread, and memory does not hold them. */

vi.mock('../server/db/index.ts', () => ({ db: {} }))
const { answeredCopies, componentsWithoutImports, copyFrames, copySources } =
  await import('../server/canvas/frames/frameCopies.ts')
const { htmlLoaded, setHtml } = await import('../server/canvas/frames/frameHtml.ts')
const { keepFrameMap, standingMap } = await import('../server/canvas/frames/frameMaps.ts')
const { onOperation } = await import('../server/canvas/workBudget.ts')

const card: ComponentDef = {
  ...blankComponent(() => 'ccard00001', { name: 'Card', by: 'Ada', now: 1 }),
  rev: 1,
  template: `<section data-doop-part="root"><b data-doop-part="name" data-doop-prop="label">Name</b><i data-doop-part="fill">${'x'.repeat(40_000)}</i></section>`,
  props: [{ name: 'label', type: 'text' }],
}

const box = { x: 0, y: 0, width: 10, height: 10, createdAt: 1, updatedAt: 1, updatedBy: 'Ada' }
const frameWith = (id: string, html: string): Frame => ({ id, canvasId: 'canvas', name: id, ...box, html })

/** A frame of about 160,000 characters held as its references. `use`: what one of them says besides. */
function large(id: string, body: string, { use = '', defs = [card] }: { use?: string; defs?: ComponentDef[] } = {}) {
  const uses = Array.from(
    { length: 4 },
    (_, at) => `<doop-use component="ccard00001" id="p0000${at}"${at ? '' : use}></doop-use>`,
  )
  const source = `<html><body>${body}${uses.join('')}</body></html>`
  const { view, map } = wakingMap(source, defs, id)
  const frame = frameWith(id, view)
  keepFrameMap(frame, map)
  expect(standingMap(frame)).toBeDefined()
  return { frame, source, view }
}

const ids = new Map([
  ['start', 'start-copy'],
  ['target', 'target-copy'],
])
const link = (to: string) => `<a ${DOOP_ATTR.action}="navigate:${to}">Go</a>`

async function copied(frames: Frame[], defs = [card], options: { withoutImports?: boolean } = {}) {
  const sources = await copySources(
    'canvas',
    () => frames,
    () => true,
    () => defs,
  )
  return copyFrames(sources, { ids, fields: ({ id }) => ({ id: ids.get(id)!, name: `${id} copy` }), ...options })
}

let writtenHere: string[] = []
let stop = () => {}
beforeEach(() => {
  writtenHere = []
  stop = onOperation({ begin: ({ name }) => writtenHere.push(name), end: () => {} })
})
afterEach(() => stop())

it('copies a few small frames as they are, and keeps them in memory', async () => {
  const { frames, stored } = await copied([
    frameWith('start', `<p>${link('target')}${link('elsewhere')}</p>`),
    frameWith('target', '<p>There</p>'),
  ])
  expect(frames.map(({ id, name, html }) => ({ id, name, html }))).toEqual([
    { id: 'start-copy', name: 'start copy', html: `<p>${link('target-copy')}${link('elsewhere')}</p>` },
    { id: 'target-copy', name: 'target copy', html: '<p>There</p>' },
  ])
  expect(stored.size).toBe(0)
  expect(answeredCopies(frames)).toBe(frames)
})

it('stores large frames as their references with the links following, and holds none of them', async () => {
  const start = large('start', `${link('target')}${link('elsewhere')}<img src="/a/hero1.png">`)
  const target = large('target', '<p>There</p>')
  const { frames, stored } = await copied([start.frame, target.frame])
  expect(writtenHere).toEqual([])
  expect(frames.map(htmlLoaded)).toEqual([false, false])
  expect(stored.get('start-copy')).toEqual({
    html: start.source.replace('navigate:target"', 'navigate:target-copy"'),
    assets: new Set(['hero1']),
  })
  expect(stored.get('target-copy')!.html).toBe(target.source)
  expect(answeredCopies(frames)).toEqual([
    { ...box, id: 'start-copy', canvasId: 'canvas', name: 'start copy' },
    { ...box, id: 'target-copy', canvasId: 'canvas', name: 'target copy' },
  ])
})

it('stores large frames without components as they are', async () => {
  const text = `<p>${'word '.repeat(40_000)}</p>`
  const { frames, stored } = await copied([frameWith('start', link('target') + text), frameWith('target', text)])
  expect(frames.map(htmlLoaded)).toEqual([false, false])
  expect(stored.get('start-copy')!.html).toBe(link('target-copy') + text)
  expect(stored.get('target-copy')!.html).toBe(text)
})

describe('a link to a copied frame that an instance shows', () => {
  const opens = (to: string) => ` ${DOOP_ATTR.action}="navigate:${to}"`
  const json = (value: unknown) => JSON.stringify(value).replaceAll('"', '&quot;')
  const cases = {
    'its component’s markup has': {
      use: '',
      def: { ...card, template: card.template.replace('<b ', `<b${opens('target')} `) },
    },
    'an override has': { use: ` overrides="${json({ name: { html: link('target') } })}"`, def: card },
  }
  it.each(Object.entries(cases))('follows the copy where %s it', async (_, { use, def }) => {
    const start = large('start', '<p>Start</p>', { use, defs: [def] })
    const target = large('target', '<p>There</p>', { defs: [def] })
    expect(start.view).toContain('navigate:target"')
    const { stored } = await copied([start.frame, target.frame], [def])
    /* as it reads back */
    const read = wakingHtml(stored.get('start-copy')!.html, [def], 'start-copy')
    expect(read).toBe(remapFrameTargets(start.view, ids))
    expect(read).toContain('navigate:target-copy"')
    expect(read).not.toContain('navigate:target"')
  })
})

it('stores a frame as it is shown when its component has changed since, or is not stored', async () => {
  const start = large('start', '<p>Start</p>')
  const target = large('target', '<p>There</p>')
  const changed = { ...card, rev: 2 }
  const { stored } = await copied([start.frame, target.frame], [changed])
  expect(stored.get('start-copy')!.html).toBe(start.view)
  const unsaved = await copySources(
    'canvas',
    () => [start.frame, target.frame],
    () => false,
    () => [card],
  )
  expect(unsaved.texts.map(({ text }) => text)).toEqual([start.view, target.view])
})

it('copies the frames as they were when the copy began', async () => {
  const start = large('start', '<p>Start</p>')
  const target = large('target', '<p>There</p>')
  const sources = await copySources(
    'canvas',
    () => [start.frame, target.frame],
    () => true,
    () => [card],
  )
  setHtml(target.frame, '<p>Edited</p>')
  const { stored } = await copyFrames(sources, { ids, fields: ({ id }) => ({ id: ids.get(id)! }) })
  expect(stored.get('target-copy')!.html).toBe(target.source)
})

it('leaves out of a Community copy which imported component anything is', async () => {
  const key = ` ${FIGMA_COMPONENT_ATTR}="secret"`
  const start = large('start', `<p${key}>Start</p>`)
  const plain = frameWith('target', `<div${key}>${'<p>word</p>'.repeat(15_000)}</div>`)
  const { stored } = await copied([start.frame, plain], [card], { withoutImports: true })
  expect(stored.get('start-copy')!.html).toContain('>Start</p><doop-use component="ccard00001"')
  for (const { html } of stored.values()) expect(html).not.toContain('secret')
  const imported = { ...card, template: `<b${key}>x</b>`, head: [`<style${key}></style>`] }
  const { id: _id, history: _history, ...version } = imported
  const [shared] = await componentsWithoutImports([
    { ...imported, history: [{ ...version, savedAt: 1, savedBy: 'Ada' }] },
  ])
  expect(shared).toMatchObject({ id: card.id, history: [{ rev: 1 }] })
  expect(JSON.stringify(shared)).not.toContain('secret')
})
