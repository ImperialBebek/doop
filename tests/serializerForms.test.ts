import { readFileSync } from 'node:fs'
import { parse, parseFragment, serialize } from 'parse5'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Actor, Canvas, Frame } from '../shared/types.ts'
import { DOOP_ATTR } from '../shared/doopAttrs.ts'
import { comparableMarkup, sameMarkup } from '../shared/attrAngles.ts'
import type { ComponentDef } from '../shared/components.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { createComponentFromHtml } = await import('../server/canvas/frames/frameComponents.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { prepareFrameHtml } = await import('../server/canvas/components/components.ts')
const { runFrameHtml } = await import('../server/canvas/actions/frames.ts')
const { compactFrameHtml } = await import('../server/canvas/components/componentActions.ts')
const { sourceHtml } = await import('../server/canvas/frames/frameCompose.ts')
const { forgetKeptReferences, restingHtml, wakingHtml } = await import('../server/canvas/frames/frameRest.ts')
const { forgetKeptTemplates } = await import('../server/canvas/components/componentEngine.ts')
const { libraryChanges, publishLibrary } = await import('../server/canvas/components/componentLibrary.ts')
const { transaction } = await import('../server/db/writes/journal.ts')

/**
 * Markup the server wrote before parse5 8.1, read and written by a server on 8.1.
 *
 * parse5 up to 8.0 left `<` and `>` in attribute values as they are; 8.1 writes `&lt;` and
 * `&gt;`, as the HTML Standard's serializer and current browsers do. Frames, component
 * templates and kept revisions stored before the change hold the old text, and nothing
 * rewrites them: each is read as the markup it is, compared as markup (shared/attrAngles.ts),
 * and takes the new form when its element is next serialized.
 *
 * Two sources of the old text. `tests/fixtures/parse5-8.0/canvas.json` is a canvas a server on
 * parse5 8.0.1 really wrote (components and frames like this file's, made with that package
 * installed): its definitions, each frame's HTML, the row it was stored as (`rest`) and what
 * agents read (`compact`). And `asStoredBefore` turns a canvas made here into that state, for
 * tests that need one canvas both ways: `comparableMarkup` of 8.1's templates and frames is
 * 8.0's text for them, which was checked against that fixture's run with the ids held equal.
 */

const human: Actor = { name: 'Kevin', kind: 'user', color: '#2743ee' }
actions.wire(
  () => {},
  () => {},
)

const doc = (body: string) => `<!doctype html>\n<html><head><style></style></head>\n<body>\n${body}\n</body></html>`

/* attribute values of the kinds frames really hold: Tailwind child selectors and arbitrary
   variants in `class`, a comparison in an expression, JSON */
const BUTTON =
  '<button class="btn [&>svg]:size-4" data-rule=\'{"if":"a>b","then":"<i>"}\'><span data-doop-prop="label">Buy</span><svg viewBox="0 0 1 1"></svg></button>'
const CARD =
  '<div class="card group-data-[state=open]>p:block"><h2 data-doop-prop="title">Title</h2><div class="body [&>p]:m-0" data-doop-slot="body"><p>Default</p></div><doop-use component="Button" label="Inside"></doop-use></div>'
const PAGE =
  '<main class="[&>section]:p-4" x-show="n > 1"><doop-use component="Button" label="One"></doop-use><doop-use component="Card" title="T"><p class="[&>b]:font-bold">Mine <b>x</b></p></doop-use></main>'

async function setup() {
  const canvas = store.createCanvas('serializer forms', 'kevin')
  await createComponentFromHtml(canvas.id, { name: 'Button', html: BUTTON, css: '.btn { padding: 8px }' }, human)
  await createComponentFromHtml(canvas.id, { name: 'Card', html: CARD, css: '.card { border: 1px solid }' }, human)
  const frame = (body: string) => actions.createFrame(canvas.id, { name: 'Page', html: doc(body) }, human)!
  return { canvas, frame }
}

const html = (frameId: string) => store.getFrame(frameId)!.html
const defsOf = (canvasId: string) => store.getComponents(canvasId)
const def = (canvasId: string, name: string) => defsOf(canvasId).find((each) => each.name === name)!
const atRest = (canvasId: string, source: string) => restingHtml(source, defsOf(canvasId))
const awake = (canvasId: string, stored: string) => wakingHtml(stored, defsOf(canvasId), 'test')
const revs = (canvasId: string) => defsOf(canvasId).map((each) => `${each.name}@${each.rev}/${each.history.length}`)

/** The frame after one find-and-replace in it, as edit_frame_html makes it, or why there was none. */
function edited(frameId: string, find: string, replace: string) {
  const command = { type: 'edit-frame-html', frameId, find, replace, by: human.name, inline: 'mcp' } as const
  const outcome = runFrameHtml(store.getFrame(frameId)!.canvasId, command, human)
  return outcome.ok ? html(frameId) : 'problem' in outcome && outcome.problem
}

/** What the write pipeline makes of this HTML, as a save of it would store it in memory. */
function written(canvas: Canvas, frameId: string, source: string): string {
  return transaction(() => sourceHtml(canvas.id, prepareFrameHtml(canvas, frameId, source, 'Tester', source).html))
}

/** The canvas as a server on parse5 8.0 left it: every definition's template and kept revisions,
 *  and every frame held in memory, in the text that serializer wrote. */
function asStoredBefore(canvas: Canvas) {
  transaction(() => {
    for (const each of [...defsOf(canvas.id)]) {
      store.saveComponent(canvas.id, {
        ...each,
        template: comparableMarkup(each.template),
        head: each.head.map(comparableMarkup),
        history: each.history.map((entry) => ({ ...entry, template: comparableMarkup(entry.template) })),
      })
    }
    for (const frame of store.getCanvas(canvas.id)!.frames as Frame[])
      store.updateFrame(frame.id, { html: comparableMarkup(frame.html) }, 'Tester')
  })
  forgetKeptTemplates()
  forgetKeptReferences()
}

interface KeptFrame {
  id: string
  name: string
  html: string
  rest: string
  compact: string
}
const KEPT = JSON.parse(readFileSync(new URL('./fixtures/parse5-8.0/canvas.json', import.meta.url), 'utf8')) as {
  serializer: string
  components: ComponentDef[]
  frames: KeptFrame[]
}

/** The fixture's canvas in the store, as a server restarted on it holds it: definitions and
 *  frames in the text 8.0 wrote, nothing passed through the write pipeline. */
function keptCanvas() {
  const canvas = store.createCanvas('kept from 8.0', 'kevin')
  const ids = new Map(
    KEPT.frames.map((kept) => [kept.id, actions.createFrame(canvas.id, { name: kept.name, html: doc('') }, human)!.id]),
  )
  transaction(() => {
    for (const kept of KEPT.components)
      store.saveComponent(canvas.id, { ...kept, mainFrameId: ids.get(kept.mainFrameId ?? '') ?? null })
    for (const kept of KEPT.frames) store.updateFrame(ids.get(kept.id)!, { html: kept.html }, 'Tester')
  })
  forgetKeptTemplates()
  forgetKeptReferences()
  const frames = KEPT.frames.map((kept) => ({ kept, id: ids.get(kept.id)! }))
  return { canvas, frames, frame: (name: string) => frames.find((each) => each.kept.name === name)! }
}

const count = (text: string, part: string) => text.split(part).length - 1
const dom = (source: string) => serialize(parse(source))

afterEach(async () => {
  await propagation.whenIdle()
})

describe('a canvas parse5 8.0.1 wrote', () => {
  it('holds < and > in attribute values as they are, which is not how they are written now', () => {
    expect(KEPT.serializer).toBe('<a title="<>">x</a>')
    expect(serialize(parseFragment(KEPT.serializer))).toBe('<a title="&lt;&gt;">x</a>')
    const button = KEPT.components.find((kept) => kept.name === 'Button')!
    expect(button.template).toContain('class="btn [&amp;>svg]:size-4"')
    expect(JSON.stringify(KEPT)).not.toContain('&amp;gt;svg')
    /* markup kept in an attribute, 8.0's way: a reference that is text, and a slot two levels down */
    expect(KEPT.frames.find((kept) => kept.name === 'Over')!.html).toMatch(
      new RegExp(`${DOOP_ATTR.overrides}="[^"]*<doop-use component=`),
    )
    expect(KEPT.components.find((kept) => kept.name === 'Rack')!.template).toContain('[&amp;amp;>b]:font-bold')
  })

  it('writes every frame again as it is: nothing rendered anew, no override gained, no revision made', () => {
    const { canvas, frames } = keptCanvas()
    const before = revs(canvas.id)
    for (const { kept, id } of frames) {
      expect(written(canvas, id, kept.html), kept.name).toBe(kept.html)
      const edited = kept.html.replace('</body>', '<p>beside</p></body>')
      actions.updateFrame(id, { html: edited }, human)
      expect(html(id), kept.name).toBe(edited)
    }
    expect(revs(canvas.id)).toEqual(before)
    for (const kept of KEPT.components) expect(def(canvas.id, kept.name).template).toBe(kept.template)
  })

  it('takes the same frames from a browser, which escapes as parse5 does now, with no revision and no override', () => {
    const { canvas, frames } = keptCanvas()
    const before = revs(canvas.id)
    for (const { kept, id } of frames) {
      /* every element serialized again, as a save from the editor is */
      const sent = serialize(parse(kept.html))
      expect(sent, kept.name).not.toBe(kept.html)
      actions.updateFrame(id, { html: sent }, human)
      expect(count(html(id), `${DOOP_ATTR.overrides}=`), kept.name).toBe(count(kept.html, `${DOOP_ATTR.overrides}=`))
      expect(sameMarkup(atRest(canvas.id, html(id)), atRest(canvas.id, sent)), kept.name).toBe(true)
    }
    expect(revs(canvas.id)).toEqual(before)
  })

  it('stores each frame as the references it was stored as, and wakes its row as the frame it was', () => {
    const { canvas, frames } = keptCanvas()
    for (const { kept, id } of frames) {
      const stored = atRest(canvas.id, kept.html)
      expect(sameMarkup(stored, kept.rest), kept.name).toBe(true)
      expect(count(stored, '<doop-use'), kept.name).toBe(count(kept.rest, '<doop-use'))
      const back = awake(canvas.id, kept.rest)
      /* as elements: outside an instance a frame is its author's text (a bare `&`), which the
         row keeps and a rendered instance does not */
      expect(sameMarkup(dom(back), dom(kept.html)), kept.name).toBe(true)
      expect(count(back, `${DOOP_ATTR.overrides}=`), kept.name).toBe(count(kept.html, `${DOOP_ATTR.overrides}=`))
      /* what was read is what a write of it holds, and rests as the same row */
      expect(written(canvas, id, back), kept.name).toBe(back)
      expect(atRest(canvas.id, back), kept.name).toBe(stored)
      expect(sameMarkup(compactFrameHtml(store.getFrame(id)!), kept.compact), kept.name).toBe(true)
    }
    /* an instance whose component keeps a slot's markup two levels down is still a bare reference */
    const racks = frames.find((each) => each.kept.name === 'Racks')!
    expect(atRest(canvas.id, racks.kept.html)).toBe(racks.kept.rest)
    expect(racks.kept.rest).toMatch(/<doop-use component="[a-z0-9]+" id="[a-z0-9]+"><\/doop-use>\n<\/body>/)
  })

  it('edits it by text copied from it, > in an attribute included', () => {
    const { canvas, frame } = keptCanvas()
    const page = frame('Page')
    const find = '<p class="[&amp;>b]:font-bold" title="Tom &amp; Jerry&nbsp;\'s">Mine'
    expect(page.kept.compact).toContain(find)
    for (const [from, to] of [
      [find, find.replace('Mine', 'Yours')],
      ['<main class="[&>section]:p-4" x-show="n > 1">', '<main class="[&>section]:p-8">'],
    ] as const) {
      expect(edited(page.id, from, to)).toEqual(expect.any(String))
    }
    expect(html(page.id)).toContain('<main class="[&>section]:p-8">')
    expect(html(page.id)).toContain('Yours <b>x</b>')
    expect(html(page.id)).not.toContain(DOOP_ATTR.overrides)
    expect(count(atRest(canvas.id, html(page.id)), DOOP_ATTR.instance)).toBe(0)
  })
})

describe('markup stored before parse5 8.1', () => {
  it('differs from what is written now only in how attribute values hold < and >', async () => {
    const { canvas, frame } = await setup()
    const page = frame(PAGE)
    const now = html(page.id)
    expect(now).toContain('class="btn [&amp;&gt;svg]:size-4"')
    expect(now).toContain('data-rule="{&quot;if&quot;:&quot;a&gt;b&quot;,&quot;then&quot;:&quot;&lt;i&gt;&quot;}"')
    /* outside an instance the frame is its author's text, byte for byte */
    expect(now).toContain('<main class="[&>section]:p-4" x-show="n > 1">')
    expect(def(canvas.id, 'Button').template).toContain('[&amp;&gt;svg]')
    asStoredBefore(canvas)
    expect(html(page.id)).toContain('class="btn [&amp;>svg]:size-4"')
    expect(html(page.id)).toContain('data-rule="{&quot;if&quot;:&quot;a>b&quot;,&quot;then&quot;:&quot;<i>&quot;}"')
    expect(def(canvas.id, 'Button').template).toContain('[&amp;>svg]')
    expect(def(canvas.id, 'Card').template).toContain('group-data-[state=open]>p:block')
  })

  it('is written again as it is: no instance is rendered anew, none gains an override, no revision is made', async () => {
    const { canvas, frame } = await setup()
    const page = frame(PAGE)
    const now = html(page.id)
    const before = revs(canvas.id)
    asStoredBefore(canvas)
    const old = html(page.id)
    expect(old).not.toBe(now)

    expect(written(canvas, page.id, old)).toBe(old)
    /* and the same frame as a current browser sends it back, every value escaped */
    expect(written(canvas, page.id, now)).toBe(now)
    actions.updateFrame(page.id, { html: now }, human)
    expect(html(page.id)).toBe(now)
    expect(html(page.id)).not.toContain(DOOP_ATTR.overrides)
    expect(revs(canvas.id)).toEqual(before)
  })

  it('rests as the same references, and a row stored then wakes as the frame is written now', async () => {
    const { canvas, frame } = await setup()
    const page = frame(PAGE)
    const now = html(page.id)
    const stored = atRest(canvas.id, now)
    expect(stored).not.toContain(DOOP_ATTR.instance)
    /* slot content is markup inside the reference: 8.0 wrote it its own way */
    expect(stored).toContain('<p class="[&amp;&gt;b]:font-bold">Mine <b>x</b></p>')
    const storedThen = comparableMarkup(stored)
    expect(storedThen).toContain('<p class="[&amp;>b]:font-bold">Mine <b>x</b></p>')
    asStoredBefore(canvas)

    /* written out, as a frame was before its first compact save: every instance still compacts */
    expect(atRest(canvas.id, html(page.id))).toBe(stored)
    /* nothing in it is behind its component, so it is read as it is */
    expect(awake(canvas.id, html(page.id))).toBe(html(page.id))
    /* a row of references from then: the same frame, rendered from the old templates */
    expect(awake(canvas.id, storedThen)).toBe(now)
    expect(awake(canvas.id, storedThen)).not.toContain(DOOP_ATTR.overrides)
    expect(atRest(canvas.id, awake(canvas.id, storedThen))).toBe(stored)
  })

  it('keeps a main that did not change at its revision, in either form', async () => {
    const { canvas } = await setup()
    const card = def(canvas.id, 'Card')
    const main = store.getFrame(card.mainFrameId!)!
    const now = main.html
    const before = revs(canvas.id)
    asStoredBefore(canvas)
    expect(def(canvas.id, 'Card').template).not.toBe(card.template)

    /* saved by a browser, which escapes as 8.1 does; then with something beside the main changed */
    actions.updateFrame(main.id, { html: now }, human)
    expect(revs(canvas.id)).toEqual(before)
    actions.updateFrame(main.id, { html: html(main.id).replace('</body>', '<p>note</p></body>') }, human)
    expect(revs(canvas.id)).toEqual(before)
    actions.updateFrame(main.id, { html: comparableMarkup(now) }, human)
    expect(revs(canvas.id)).toEqual(before)
    /* the stored template is left as it was: nothing was written for it */
    expect(def(canvas.id, 'Card').template).toBe(comparableMarkup(card.template))

    /* a real change is still one */
    actions.updateFrame(main.id, { html: html(main.id).replace('>Title</h2>', '>Heading</h2>') }, human)
    expect(def(canvas.id, 'Card').rev).toBe(card.rev + 1)
    expect(def(canvas.id, 'Card').template).toContain('group-data-[state=open]&gt;p:block')
  })

  it('reads a nested instance’s slot, kept in a template as 8.0 wrote it, as the template’s own', async () => {
    const { canvas, frame } = await setup()
    /* Shelf holds a Card; Rack holds a Shelf, and in Rack's main that Card's slot is filled:
       Rack's template keeps the content as JSON on its <doop-use>, markup and all */
    await createComponentFromHtml(
      canvas.id,
      {
        name: 'Shelf',
        html: '<section class="shelf"><doop-use component="Card" title="On shelf"></doop-use></section>',
      },
      human,
    )
    await createComponentFromHtml(
      canvas.id,
      { name: 'Rack', html: '<div class="rack"><doop-use component="Shelf"></doop-use></div>' },
      human,
    )
    const rackMain = store.getFrame(def(canvas.id, 'Rack').mainFrameId!)!
    actions.updateFrame(
      rackMain.id,
      { html: rackMain.html.replace(/<p[^>]*>Default<\/p>/, '<p class="[&>b]:font-bold">Filled <b>in</b></p>') },
      human,
    )
    const rack = def(canvas.id, 'Rack')
    expect(rack.template).toMatch(/overrides="[^"]*&quot;slot&quot;[^"]*\[&amp;amp;&amp;gt;b\]:font-bold/)

    const page = frame('<doop-use component="Rack"></doop-use>')
    const now = html(page.id)
    expect(now).toContain('<p class="[&amp;&gt;b]:font-bold">Filled <b>in</b></p>')
    const stored = atRest(canvas.id, now)
    expect(stored).toMatch(new RegExp(`<doop-use component="${rack.id}" id="[a-z0-9]+"></doop-use>`))
    const before = revs(canvas.id)
    asStoredBefore(canvas)
    expect(def(canvas.id, 'Rack').template).toMatch(/overrides="[^"]*&quot;slot&quot;[^"]*\[&amp;amp;>b\]:font-bold/)

    /* the instance still is what its component renders: a bare reference, no `use` override */
    for (const source of [html(page.id), now]) {
      expect(written(canvas, page.id, source)).toBe(source)
      expect(atRest(canvas.id, source)).toBe(stored)
    }
    actions.updateFrame(page.id, { html: now.replace('</body>', '<p>beside</p></body>') }, human)
    expect(html(page.id)).not.toContain(DOOP_ATTR.overrides)
    expect(atRest(canvas.id, html(page.id))).toContain(stored.match(/<doop-use[^>]*><\/doop-use>/)![0])
    /* nor does Rack's own main, written again, become a revision */
    actions.updateFrame(rackMain.id, { html: html(rackMain.id).replace('</body>', '<p>note</p></body>') }, human)
    expect(revs(canvas.id)).toEqual(before)
  })

  it('leaves a published component unchanged for its library', async () => {
    const { canvas } = await setup()
    transaction(() => publishLibrary(store.getCanvas(canvas.id)!, undefined, 'kevin'))
    expect(libraryChanges(store.getCanvas(canvas.id)!).map((entry) => entry.change)).toEqual(['unchanged', 'unchanged'])
    /* the definitions as stored then, their published copies as written now */
    asStoredBefore(canvas)
    expect(libraryChanges(store.getCanvas(canvas.id)!).map((entry) => entry.change)).toEqual(['unchanged', 'unchanged'])
  })
})

describe('edit_frame_html over both forms', () => {
  it('finds text with > in an attribute where the frame holds it as written', async () => {
    const { canvas, frame } = await setup()
    const page = frame(PAGE)
    asStoredBefore(canvas)
    const after = edited(page.id, '<main class="[&>section]:p-4" x-show="n > 1">', '<main class="[&>section]:p-8">')
    expect(after).toContain('<main class="[&>section]:p-8">')
    expect(after).not.toContain(DOOP_ATTR.overrides)
  })

  it('finds it where the frame holds &gt;: a frame a browser saved, or serialized since the text was read', async () => {
    const { frame } = await setup()
    const page = frame(PAGE)
    actions.updateFrame(
      page.id,
      {
        html: html(page.id).replace(
          'class="[&>section]:p-4" x-show="n > 1"',
          'class="[&amp;&gt;section]:p-4" x-show="n &gt; 1"',
        ),
      },
      human,
    )
    expect(html(page.id)).toContain('x-show="n &gt; 1"')
    const after = edited(page.id, 'x-show="n > 1"', 'x-show="n > 2"')
    expect(after).toContain('<main class="[&amp;&gt;section]:p-4" x-show="n > 2">')
  })

  it('finds text copied from the compact form before the server’s serializer changed', async () => {
    const { canvas, frame } = await setup()
    const page = frame(PAGE)
    /* what get_frame answered on 8.0, kept by the agent; now the slot's markup reads otherwise */
    const read = comparableMarkup(compactFrameHtml(store.getFrame(page.id)!))
    const find = '<p class="[&amp;>b]:font-bold">Mine <b>x</b></p>'
    expect(read).toContain(find)
    expect(compactFrameHtml(store.getFrame(page.id)!)).not.toContain(find)
    expect(html(page.id)).not.toContain(find)

    const after = edited(page.id, find, '<p class="[&amp;>b]:font-bold">Yours <b>x</b></p>')
    expect(after).toContain('<p class="[&amp;&gt;b]:font-bold">Yours <b>x</b></p>')
    /* still an instance of Card, its slot filled */
    expect(after).not.toContain(DOOP_ATTR.overrides)
    expect(atRest(canvas.id, after as string)).not.toContain(DOOP_ATTR.instance)
    expect(atRest(canvas.id, after as string)).toContain('Yours <b>x</b></p></template></doop-use>')
  })

  it('finds it in a frame still held as 8.0 wrote it, and leaves the instance linked', async () => {
    const { canvas, frame } = await setup()
    const page = frame(PAGE)
    asStoredBefore(canvas)
    const after = edited(page.id, 'class="[&amp;>b]:font-bold">Mine', 'class="[&amp;>b]:font-bold">Yours')
    expect(after).toContain('<p class="[&amp;>b]:font-bold">Yours <b>x</b></p>')
    expect(after).not.toContain(DOOP_ATTR.overrides)
    expect(compactFrameHtml(store.getFrame(page.id)!)).toContain('<p class="[&amp;&gt;b]:font-bold">Yours <b>x</b></p>')
    expect(atRest(canvas.id, after as string)).not.toContain(DOOP_ATTR.instance)
  })

  it('still says when the text stands in more than one place, or nowhere', async () => {
    const { frame } = await setup()
    const page = frame(
      '<i class="a [&amp;&gt;b]:p-1">one</i><i class="b [&amp;&gt;b]:p-1">two</i><doop-use component="Button"></doop-use>',
    )
    expect(edited(page.id, '[&amp;>b]:p-1', 'p-1')).toEqual({ problem: 'ambiguous', count: 2 })
    expect(edited(page.id, '[&amp;>nav]:p-1', 'p-1')).toEqual({ problem: 'not_found' })
    expect(edited(page.id, 'class="a [&amp;>b]:p-1"', 'class="a"')).toContain('<i class="a">one</i>')
  })
})
