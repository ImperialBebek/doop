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
const { answeredCopies, componentLinksFollowing, componentsWithoutImports, copyFrames, copySources } =
  await import('../server/canvas/frames/frameCopies.ts')
const { htmlLoaded, setHtml, unloadHtml } = await import('../server/canvas/frames/frameHtml.ts')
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

describe('frames out of memory', () => {
  const json = (value: unknown) => JSON.stringify(value).replaceAll('"', '&quot;')
  const copyStored = async (
    frames: Frame[],
    readStored: (ids: readonly string[]) => Promise<Map<string, string>>,
    defs = [card],
  ) => {
    const sources = await copySources(
      'canvas',
      () => frames,
      () => true,
      () => defs,
      readStored,
    )
    return copyFrames(sources, { ids, fields: ({ id }) => ({ id: ids.get(id)! }) })
  }

  it('are copied as stored, their links following, and stay out of memory', async () => {
    const overrides = ` overrides="${json({ name: { html: link('target') } })}"`
    const plain = '<p>navigate:target</p><a href="https://x.test/?q=overlay:target">x</a>'
    const text = `${link('target')}${link('elsewhere')}${plain}<doop-use component="ccard00001"${overrides}></doop-use>`
    const start = frameWith('start', '')
    unloadHtml(start)
    const target = frameWith('target', '<p>There</p>')
    const read = vi.fn(async (_ids: readonly string[]) => new Map([['start', text]]))
    const { frames, stored } = await copyStored([start, target], read)
    expect(read.mock.calls.flatMap(([ids]) => ids)).toEqual(['start'])
    const html = stored.get('start-copy')!.html
    expect(html.match(/navigate:target-copy/g)).toHaveLength(2)
    expect(html.replaceAll('navigate:target-copy', 'navigate:target')).toBe(text)
    expect(html).toContain(plain)
    expect(stored.get('target-copy')!.html).toBe('<p>There</p>')
    expect([start, ...frames].map(htmlLoaded)).toEqual([false, false, false])
  })

  it('file the images their components show, nested ones included', async () => {
    const photo = { ...card, id: 'cphoto0001', name: 'Photo', template: '<img src="/a/inner1.png">' }
    const outer = { ...card, template: '<b><img src="/a/outer1.png"><doop-use component="cphoto0001"></doop-use></b>' }
    const unused = { ...card, id: 'cother0001', name: 'Other', template: '<img src="/a/other1.png">' }
    const start = frameWith('start', '')
    unloadHtml(start)
    const text = '<img src="/a/hero1.png"><doop-use component="ccard00001"></doop-use>'
    const { stored } = await copyStored([start], async () => new Map([['start', text]]), [outer, photo, unused])
    expect([...stored.get('start-copy')!.assets].sort()).toEqual(['hero1', 'inner1', 'outer1'])
  })

  it('are read again when they change while they are read', async () => {
    const start = frameWith('start', '')
    unloadHtml(start)
    let reads = 0
    const { stored } = await copyStored([start], async () => {
      if (!reads++) start.updatedAt = 2
      return new Map([['start', `<p>read ${reads}</p>`]])
    })
    expect(reads).toBe(2)
    expect(stored.get('start-copy')!.html).toBe('<p>read 2</p>')
  })
})

it('points the links of a copied component, and of its earlier revisions, at the copies', () => {
  const {
    id: _id,
    history: _history,
    ...version
  } = {
    ...card,
    template: `<b>${link('target')}${link('elsewhere')}</b>`,
    props: [{ name: 'label', type: 'text' as const, default: link('target') }],
  }
  const followed = componentLinksFollowing(
    { ...card, ...version, history: [{ ...version, savedAt: 1, savedBy: 'Ada' }] },
    ids,
  )
  for (const { template, props } of [followed, followed.history[0]!]) {
    expect(template).toBe(`<b>${link('target-copy')}${link('elsewhere')}</b>`)
    expect(props).toEqual([{ name: 'label', type: 'text', default: link('target-copy') }])
  }
  expect(componentLinksFollowing(card, ids).template).toBe(card.template)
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

it('keeps URLs containing section identifiers intact while remapping action values', () => {
  const link = 'url:https://example.org/#section:flow/pay'
  const list = JSON.stringify([
    { on: 'click', action: 'section:flow/pay' },
    { on: 'press', action: link },
  ]).replaceAll('"', '&quot;')
  const html = '<button data-doop-action="' + link + '"></button><i data-doop-interactions="' + list + '"></i>'
  expect(remapFrameTargets(html, ids, { fromPageId: 'flow', toPageId: 'copy' })).toBe(
    html.replace('&quot;section:flow/pay', '&quot;section:copy/pay'),
  )
})

it('remaps section destinations inherited from a compact component only on the copied page', async () => {
  const def = { ...card, template: card.template.replace('<b ', '<b data-doop-action="section:canvas:page1/auth" ') }
  const start = large('start', '<a data-doop-action="section:other/auth">Elsewhere</a>', { defs: [def] })
  const sources = await copySources(
    'canvas',
    () => [start.frame],
    () => true,
    () => [def],
    undefined,
    'canvas:page1',
  )
  const { stored } = await copyFrames(sources, { ids, fields: () => ({ id: 'start-copy', pageId: 'copy' }) })
  const shown = wakingHtml(stored.get('start-copy')!.html, [def], 'start-copy')
  expect(shown).toContain('section:copy/auth')
  expect(shown).toContain('section:other/auth')
  expect(shown).not.toContain('section:canvas:page1/auth')
})
