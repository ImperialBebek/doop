// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HitInfo } from '../src/frame-runtime/hit'
import type { DocumentStamp, EditorMessage, FrameMessage, RuntimePortMessage } from '../src/frame-runtime/protocol'
import { requestFrame, showFrameDocument } from '../src/lib/frameBridge'
import { createFrameSession, type FrameHost } from '../src/lib/frameSession'
import { rewriteElement, stampElement } from '../src/lib/layers'

/* An open frame's session against a runtime played by the test: what it posts, in which order, and which of the
   runtime's answers still count. */

type Sent<T extends EditorMessage['type']> = Extract<EditorMessage, { type: T }> & { reqId: number }

/** The private port between the two, which hands over what is said at once. */
class Channel {
  port1 = {
    onmessage: null as ((ev: { data: unknown }) => void) | null,
    close() {
      this.onmessage = null
    },
  }
  port2 = { postMessage: (data: unknown) => this.port1.onmessage?.({ data }) }
}

const disconnects: (() => void)[] = []
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('MessageChannel', Channel)
})
afterEach(() => {
  for (const disconnect of disconnects.splice(0)) disconnect()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const element = (selector: string, x = 0): HitInfo => ({
  selector,
  elementId: undefined,
  tag: 'div',
  text: '',
  snippet: '',
  rect: { x, y: 0, width: 10, height: 10 },
  sizable: true,
  rotation: 0,
  box: { width: 10, height: 10 },
  locked: false,
})

/** A session on a canvas whose frame holds `source`, and the runtime in its iframe. */
function open(source = 'first') {
  const canvas = {
    source,
    streaming: false,
    saves: [] as string[],
    /** the documents edits were made in */
    madeIn: [] as (string | undefined)[],
    /** nothing of an edit is saved, as when somebody else has changed the frame */
    refuses: false,
    typing: 0,
    shows: [] as string[],
    activated: [] as [string, string | null][],
    letGo: [] as string[],
  }
  /* a source that uses a button is composed with the button's styles */
  const documentOf = (from: string) => ({
    source: from,
    html: `<main>${from}</main>`,
    shared: from.includes('button') ? 'its styles' : '',
  })
  const host: FrameHost = {
    document: () => documentOf(canvas.source),
    streaming: () => canvas.streaming,
    compose: documentOf,
    read: (html) => html,
    save(edited, before) {
      canvas.madeIn.push(before)
      if (canvas.refuses) return
      canvas.saves.push(edited)
      canvas.source = edited
    },
    typing() {
      canvas.typing++
      return () => void canvas.typing--
    },
    nameText: ({ id, selector }, shown) => (canvas.source = stampElement(shown, selector, id)!),
    saveText({ id, html }) {
      const from = canvas.source
      const change = rewriteElement(from, id, html)
      if (typeof change !== 'object' || canvas.refuses) return undefined
      canvas.saves.push(html)
      canvas.source = change.html
      return { from, to: change.html }
    },
    shows: (shown) => canvas.shows.push(shown),
    activated: (...picked) => canvas.activated.push(picked),
    unpick: (selector) => canvas.letGo.push(selector),
    deselect: () => canvas.letGo.push('frame'),
  }

  const sent: EditorMessage[] = []
  let port: MessagePort | null = null
  const win = {
    postMessage(message: EditorMessage, _target: string, transfer?: MessagePort[]) {
      sent.push(message)
      if (message.type === 'doop:runtime-port') port ??= transfer![0]!
    },
  } as unknown as Window
  const say = (message: FrameMessage) =>
    window.dispatchEvent(new MessageEvent('message', { data: message, source: win }))

  const session = createFrameSession('frame', host)
  const relayed = vi.fn()
  const connect = () => void disconnects.push(session.connect(() => win, relayed))
  connect()

  /** every message of this type the runtime was sent, in order */
  const all = <T extends EditorMessage['type']>(type: T) => sent.filter((m) => m.type === type) as Sent<T>[]
  const last = <T extends EditorMessage['type']>(type: T) => all(type).at(-1)!
  return {
    canvas,
    session,
    relayed,
    say,
    all,
    last,
    /** end the connection and make another, to a runtime that has not started yet */
    connectAgain() {
      disconnects.pop()!()
      port = null
      connect()
    },
    boot: () => say({ type: 'doop:frame-ready' }),
    /** render the document posted last, as the runtime says it has */
    render(about: DocumentStamp = { doc: last('doop:html').doc!, edits: 0 }) {
      say({ type: 'doop:frame-updated' })
      say({ type: 'doop:html-result', reqId: about.doc, about })
    },
    /** refuse the document posted last, which lacks an edit made in the one the runtime keeps */
    refuse: (about: DocumentStamp) =>
      say({ type: 'doop:html-result', reqId: last('doop:html').doc, about, outdated: true }),
    /** answer the `n`th hit test asked */
    hit: (n: number, selector: string | null, about: DocumentStamp) =>
      say({
        type: 'doop:probe-result',
        reqId: all('doop:probe')[n]!.reqId,
        about,
        hit: selector === null ? null : element(selector),
      }),
    /** answer the last question where an element is: at `x`, or null for one the document has not got */
    locate(x: number | null, doc: number, path?: string) {
      const { reqId, selector } = last('doop:locate')
      const { rect, box, rotation, sizable, locked } = element(selector, x ?? 0)
      const found = x === null ? { path: null, tag: null, rect: null } : { path: path ?? selector, tag: 'div', rect }
      say({
        type: 'doop:locate-result',
        reqId,
        about: { doc, edits: 0 },
        selector,
        box,
        rotation,
        sizable,
        locked,
        ...found,
      })
      return vi.advanceTimersByTimeAsync(0)
    },
    /** say something down the runtime's port, which only it holds */
    send(message: RuntimePortMessage) {
      port!.postMessage(message)
      return vi.advanceTimersByTimeAsync(0)
    },
  }
}

const at = { x: 1, y: 1, grouped: true, selected: [] }

/** What a promise has come to by now: `pending` until it settles. */
async function outcome<T>(promise: Promise<T>): Promise<T | 'pending'> {
  await vi.advanceTimersByTimeAsync(0)
  return Promise.race([promise, Promise.resolve('pending' as const)])
}

it('gives every question its own answer, in whatever order they come', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  const first = frame.session.ask('doop:probe', at)
  const second = frame.session.ask('doop:probe', at)
  frame.hit(1, '#second', { doc: 1, edits: 0 })
  expect(await outcome(first)).toBe('pending')
  frame.hit(0, '#first', { doc: 1, edits: 0 })
  expect((await first)?.hit?.selector).toBe('#first')
  expect((await second)?.hit?.selector).toBe('#second')
})

it('asks again once the frame shows the new document, when the answer is about an older one', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  const asked = frame.session.ask('doop:probe', at)
  frame.canvas.source = 'second'
  frame.session.update()
  await vi.advanceTimersByTimeAsync(150)
  expect(frame.last('doop:html')).toMatchObject({ html: '<main>second</main>', doc: 2 })
  frame.hit(0, '#old', { doc: 1, edits: 0 })
  expect(await outcome(asked)).toBe('pending')
  expect(frame.all('doop:probe')).toHaveLength(1)
  frame.render()
  await vi.advanceTimersByTimeAsync(0)
  frame.hit(1, '#new', { doc: 2, edits: 0 })
  expect((await asked)?.hit?.selector).toBe('#new')
})

it('asks again when the canvas has changed meanwhile, posted or not', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  const asked = frame.session.ask('doop:probe', at)
  frame.canvas.source = 'second'
  frame.hit(0, '#old', { doc: 1, edits: 0 })
  expect(await outcome(asked)).toBe('pending')
  expect(frame.last('doop:html')).toMatchObject({ html: '<main>second</main>', doc: 2 })
  frame.render()
  frame.hit(1, '#new', { doc: 2, edits: 0 })
  expect((await asked)?.hit?.selector).toBe('#new')
})

it('posts what the canvas has changed to before a question about it', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  frame.canvas.source = 'second'
  void frame.session.ask('doop:probe', at)
  expect(frame.last('doop:html')).toMatchObject({ html: '<main>second</main>', doc: 2 })
  expect(frame.all('doop:probe')).toHaveLength(1)
})

it('takes no answer from before an edit the frame has already sent', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  const asked = frame.session.ask('doop:probe', at)
  await frame.send({ event: 'edited', html: 'typed', discrete: true, about: { doc: 1, edits: 1 } })
  frame.hit(0, '#before', { doc: 1, edits: 0 })
  expect(await outcome(asked)).toBe('pending')
  frame.hit(1, '#after', { doc: 1, edits: 1 })
  expect((await asked)?.hit?.selector).toBe('#after')
})

it('gives up on an outdated answer when it was only asked for a look', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  frame.canvas.source = 'second'
  const asked = frame.session.ask('doop:probe', at, { peek: true })
  expect(frame.all('doop:html')).toHaveLength(1)
  void frame.session.show()
  frame.hit(0, '#old', { doc: 1, edits: 0 })
  expect(await asked).toBeNull()
  expect(frame.all('doop:probe')).toHaveLength(1)
})

it('sends what changes the document once, whatever it was made in', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  const styled = frame.session.ask('doop:style', { selector: '#a', styles: { color: 'red' }, uniformText: false })
  frame.canvas.source = 'second'
  void frame.session.show()
  frame.say({
    type: 'doop:style-result',
    reqId: frame.last('doop:style').reqId,
    about: { doc: 1, edits: 0 },
    ok: true,
    info: null,
  })
  expect(await styled).toMatchObject({ info: null })
  expect(frame.all('doop:style')).toHaveLength(1)
})

it('answers nothing once the frame is unmounted', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  const asked = frame.session.ask('doop:probe', at)
  const shown = frame.session.show('copy')
  const { reqId } = frame.last('doop:probe')
  disconnects.pop()!()
  frame.say({ type: 'doop:probe-result', reqId, about: { doc: 1, edits: 0 }, hit: element('#late') })
  expect(await asked).toBeNull()
  expect(await shown).toBe(false)
  expect(await requestFrame('frame', 'doop:probe', at)).toBeNull()
  expect(frame.session.state.getState()).toMatchObject({ ready: false, shown: null, boxes: {} })
})

it('answers nothing when the runtime does not', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  const asked = frame.session.ask('doop:probe', at)
  await vi.advanceTimersByTimeAsync(1999)
  expect(await outcome(asked)).toBe('pending')
  await vi.advanceTimersByTimeAsync(1)
  expect(await asked).toBeNull()
})

it('answers nothing when the newer document never shows', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  frame.canvas.source = 'second'
  const asked = frame.session.ask('doop:probe', at)
  frame.hit(0, '#old', { doc: 1, edits: 0 })
  await vi.advanceTimersByTimeAsync(2000)
  expect(await asked).toBeNull()
})

it('hears the last to ask in a turn alone', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  const first = frame.session.ask('doop:probe', at, { turn: frame.session.turn('click') })
  const other = frame.session.ask('doop:probe', at, { turn: frame.session.turn('hover') })
  const second = frame.session.ask('doop:probe', at, { turn: frame.session.turn('click') })
  for (const n of [0, 1, 2]) frame.hit(n, `#${n}`, { doc: 1, edits: 0 })
  expect(await first).toBeNull()
  expect((await other)?.hit?.selector).toBe('#1')
  expect((await second)?.hit?.selector).toBe('#2')
})

it('waits for a frame still loading its first document', async () => {
  const frame = open()
  const shown = frame.session.show()
  expect(await outcome(shown)).toBe('pending')
  frame.boot()
  frame.render()
  expect(await shown).toBe(true)
  expect(await showFrameDocument('frame')).toBe(true)
})

it('puts a question to a frame still loading once it shows its first document', async () => {
  const frame = open()
  const asked = frame.session.ask('doop:probe', at)
  expect(await outcome(asked)).toBe('pending')
  frame.boot()
  expect(frame.all('doop:probe')).toHaveLength(0)
  frame.render()
  await vi.advanceTimersByTimeAsync(0)
  frame.hit(0, '#a', { doc: 1, edits: 0 })
  expect((await asked)?.hit?.selector).toBe('#a')
})

it("shows a temporary document until the canvas's own is asked for", async () => {
  const frame = open()
  frame.boot()
  frame.render()
  const copy = frame.session.show('copy with a button')
  frame.render()
  expect(await copy).toBe(true)
  frame.session.update()
  await vi.advanceTimersByTimeAsync(200)
  expect(frame.last('doop:html').html).toBe('<main>copy with a button</main>')
  const back = frame.session.show()
  expect(frame.last('doop:html').html).toBe('<main>first</main>')
  frame.render()
  expect(await back).toBe(true)
})

it('sends a stream on a few times a second', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  for (let i = 0; i < 30; i++) {
    frame.canvas.source = `chunk ${i}`
    frame.session.update()
    await vi.advanceTimersByTimeAsync(10)
    frame.render()
  }
  expect(frame.all('doop:html').length).toBeLessThanOrEqual(3)
  await vi.advanceTimersByTimeAsync(150)
  expect(frame.last('doop:html').html).toBe('<main>chunk 29</main>')
})

/** A frame an agent writes into, and what sends its next chunk, 200 ms after the one before. */
function openStream() {
  const frame = open()
  frame.boot()
  frame.render()
  frame.canvas.streaming = true
  async function chunk(source: string) {
    frame.canvas.source = source
    frame.session.update()
    await vi.advanceTimersByTimeAsync(200)
  }
  return { frame, chunk }
}

it('has a stream wait for a slow frame, a chunk at a time', async () => {
  const { frame, chunk } = openStream()
  for (const source of ['one', 'one two', 'one two three']) await chunk(source)
  expect(frame.all('doop:html')).toHaveLength(2)
  frame.render()
  await vi.advanceTimersByTimeAsync(150)
  expect(frame.last('doop:html')).toMatchObject({ html: '<main>one two three</main>', doc: 3 })
})

it('puts a question during a stream about the newest chunk, once the frame is done with the last one', async () => {
  const { frame, chunk } = openStream()
  await chunk('one')
  const asked = frame.session.ask('doop:probe', at)
  await chunk('one two')
  expect(frame.all('doop:html')).toHaveLength(2)
  expect(frame.all('doop:probe')).toHaveLength(0)
  frame.render()
  await vi.advanceTimersByTimeAsync(0)
  expect(frame.last('doop:html')).toMatchObject({ html: '<main>one two</main>', doc: 3 })
  frame.render()
  frame.hit(0, '#a', { doc: 3, edits: 0 })
  expect((await asked)?.hit?.selector).toBe('#a')
})

it('answers every question during a stream, though each has the frame show a newer chunk', async () => {
  const { frame, chunk } = openStream()
  await chunk('one')
  frame.render()
  frame.canvas.source = 'one two'
  const first = frame.session.ask('doop:probe', at)
  await vi.advanceTimersByTimeAsync(0)
  frame.render()
  frame.canvas.source = 'one two three'
  const second = frame.session.ask('doop:probe', at)
  await vi.advanceTimersByTimeAsync(0)
  expect(frame.last('doop:html')).toMatchObject({ html: '<main>one two three</main>', doc: 4 })
  frame.hit(0, '#first', { doc: 3, edits: 0 })
  expect((await first)?.hit?.selector).toBe('#first')
  frame.render()
  frame.hit(1, '#second', { doc: 4, edits: 0 })
  expect((await second)?.hit?.selector).toBe('#second')
})

it('makes a change in the newest chunk of a stream, which its save would undo otherwise', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  frame.canvas.streaming = true
  frame.canvas.source = 'one'
  void frame.session.ask('doop:style', { selector: '#a', styles: { color: 'red' }, uniformText: false })
  expect(frame.last('doop:html')).toMatchObject({ html: '<main>one</main>', doc: 2 })
  expect(frame.all('doop:style')).toHaveLength(1)
})

it('goes on when the frame never says that a document shows', async () => {
  const frame = open()
  frame.boot()
  frame.canvas.source = 'second'
  frame.session.update()
  await vi.advanceTimersByTimeAsync(1999)
  expect(frame.all('doop:html')).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(frame.last('doop:html').html).toBe('<main>second</main>')
})

it("does not post the runtime's own edit back to it", async () => {
  const frame = open()
  frame.boot()
  frame.render()
  await frame.send({ event: 'edited', html: 'typed', discrete: true, about: { doc: 1, edits: 1 } })
  expect(frame.canvas.saves).toEqual(['typed'])
  frame.session.update()
  await vi.advanceTimersByTimeAsync(200)
  expect(await frame.session.show()).toBe(true)
  expect(frame.all('doop:html')).toHaveLength(1)
  expect(frame.session.state.getState().shown?.source).toBe('typed')
})

it('posts an edit again over a document that was on its way when it was made', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  frame.canvas.source = 'theirs'
  void frame.session.show()
  await frame.send({ event: 'edited', html: 'mine', discrete: true, about: { doc: 1, edits: 1 } })
  expect(frame.session.state.getState().shown?.source).toBe('mine')
  frame.render({ doc: 2, edits: 1 })
  frame.session.update()
  await vi.advanceTimersByTimeAsync(200)
  expect(frame.last('doop:html')).toMatchObject({ html: '<main>mine</main>', doc: 3, basis: 1 })
})

it('goes on with the document the runtime kept when it refuses an outdated one', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  await frame.send({ event: 'edited', html: 'typed', discrete: true, about: { doc: 1, edits: 1 } })
  /* the save added something: it goes back in, unless the runtime has edited since */
  void frame.session.show('with a font')
  frame.refuse({ doc: 1, edits: 2 })
  await vi.advanceTimersByTimeAsync(0)
  expect(frame.session.state.getState().shown?.source).toBe('typed')
  const asked = frame.session.ask('doop:probe', at)
  frame.hit(0, '#kept', { doc: 1, edits: 2 })
  expect((await asked)?.hit?.selector).toBe('#kept')
})

it('is told which document the runtime kept when it refuses two', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  void frame.session.show('with a font')
  void frame.session.show('with another')
  for (const reqId of [2, 3]) {
    frame.say({ type: 'doop:html-result', reqId, about: { doc: 1, edits: 1 }, outdated: true })
    await vi.advanceTimersByTimeAsync(0)
  }
  const asked = frame.session.ask('doop:probe', at)
  frame.hit(0, '#kept', { doc: 1, edits: 1 })
  expect((await asked)?.hit?.selector).toBe('#kept')
})

/** A price beside an open headline, as somebody writes them. */
const page = (headline: string, price: number) => `<h1 data-doop-id="head01">${headline}</h1><p>$${price}</p>`

/** A frame whose headline is open, and what is typed in it: `edits` counts what the runtime has sent so far. */
function openText() {
  const frame = open(page('Old', 10))
  frame.boot()
  frame.render()
  frame.session.startEdit({ x: 1, y: 1 }, { caret: true, protectInstances: false })
  frame.say({ type: 'doop:active', hit: element('h1') })
  const type = (headline: string, about: DocumentStamp) => {
    const text = { id: 'head01', html: `<h1 data-doop-id="head01">${headline}</h1>`, was: '' }
    return frame.send({ event: 'edited', html: page(headline, 0), discrete: false, text, about })
  }
  /** the canvas has another document from now on, which is posted when its time comes */
  async function change(source: string) {
    frame.canvas.source = source
    frame.session.update()
    await vi.advanceTimersByTimeAsync(200)
  }
  return { frame, type, change }
}

it('gives the frame a newer document while a text is open, and says which edits it holds', async () => {
  const { frame, type, change } = openText()
  await type('New', { doc: 1, edits: 1 })
  await change(page('New', 20))
  expect(frame.last('doop:html')).toMatchObject({ doc: 2, basis: 1 })
  frame.session.endEdit()
  await change(page('New', 30))
  expect(frame.all('doop:html')).toHaveLength(2)
  frame.render({ doc: 2, edits: 1 })
  await vi.advanceTimersByTimeAsync(200)
  expect(frame.last('doop:html')).toMatchObject({ doc: 3, basis: 1 })
  /* the last words are on their way: the runtime keeps them, and gets the document again with them in it */
  frame.refuse({ doc: 2, edits: 2 })
  await type('Newest', { doc: 2, edits: 2 })
  await frame.send({ event: 'settled', reqId: frame.last('doop:settle').reqId })
  await vi.advanceTimersByTimeAsync(200)
  expect(frame.canvas.source).toContain('Newest')
  expect(frame.last('doop:html')).toMatchObject({ doc: 4, basis: 2 })
  expect(frame.last('doop:html').html).toContain('Newest</h1><p>$30')
})

it('tries a document the frame has refused again, a few times a second', async () => {
  const { frame, change } = openText()
  await change(page('Old', 20))
  /* a style is dragged in the open text for a second */
  for (let ms = 0, refused = 1; ms < 1000; ms += 10) {
    const { doc } = frame.last('doop:html')
    if (doc !== refused) frame.refuse({ doc: 1, edits: 0 })
    refused = doc!
    await vi.advanceTimersByTimeAsync(10)
  }
  expect(frame.all('doop:html').length).toBeGreaterThan(5)
  expect(frame.all('doop:html').length).toBeLessThan(10)
})

it("has the frame refuse a drag's temporary document that lacks the last words of a text", async () => {
  const { frame, type } = openText()
  frame.session.endEdit()
  void frame.session.show(page('Old', 10).replace('<p>', '<p style="left: 5px">'))
  expect(frame.last('doop:html')).toMatchObject({ doc: 2, basis: 0 })
  frame.refuse({ doc: 1, edits: 1 })
  await type('New', { doc: 1, edits: 1 })
  await vi.advanceTimersByTimeAsync(200)
  expect(frame.all('doop:html')).toHaveLength(2)
  expect(frame.session.state.getState().shown?.source).toBe(frame.canvas.source)
})

it('knows that an open text stays as it is in a document that was on its way', async () => {
  const { frame, type, change } = openText()
  await change(page('Old', 20))
  await type('New', { doc: 1, edits: 1 })
  expect(frame.session.state.getState().shown?.source).toContain('New</h1><p>$10')
  frame.render({ doc: 2, edits: 1 })
  expect(frame.session.state.getState().shown?.source).toContain('New</h1><p>$20')
  await vi.advanceTimersByTimeAsync(200)
  expect(frame.all('doop:html')).toHaveLength(2)
  expect(frame.canvas.shows.at(-1)).toBe(frame.canvas.source)
})

it('hears an edit after the frame has said that it shows the next document', async () => {
  const { frame, type, change } = openText()
  await change(page('Old', 20))
  frame.render({ doc: 2, edits: 1 })
  await type('New', { doc: 1, edits: 1 })
  await frame.send({ event: 'edited', html: 'whole', discrete: true, about: { doc: 1, edits: 2 } })
  expect(frame.canvas.saves).toEqual(['<h1 data-doop-id="head01">New</h1>', 'whole'])
  expect(frame.canvas.madeIn).toEqual([undefined])
  await vi.advanceTimersByTimeAsync(200)
  expect(frame.last('doop:html')).toMatchObject({ html: '<main>whole</main>', doc: 3, basis: 2 })
})

it('has the frame show again what the canvas has when an edit is not saved', async () => {
  const { frame, type } = openText()
  frame.canvas.refuses = true
  await type('New', { doc: 1, edits: 1 })
  await vi.advanceTimersByTimeAsync(200)
  expect(frame.last('doop:html')).toMatchObject({ html: `<main>${page('Old', 10)}</main>`, doc: 2, basis: 1 })
  frame.render({ doc: 2, edits: 1 })
  await frame.send({ event: 'edited', html: 'whole', discrete: true, about: { doc: 2, edits: 2 } })
  await vi.advanceTimersByTimeAsync(200)
  expect(frame.canvas.madeIn).toEqual([page('Old', 10)])
  expect(frame.last('doop:html')).toMatchObject({ html: `<main>${page('Old', 10)}</main>`, doc: 3, basis: 2 })
})

it('knows a document again that is only written in another way', async () => {
  const frame = open(page('Old', 10))
  frame.boot()
  frame.render()
  const turn = frame.session.turn('open')
  frame.canvas.source = page('Old', 10).replace('"head01"', "'head01' ")
  frame.session.update()
  await vi.advanceTimersByTimeAsync(200)
  expect(frame.all('doop:html')).toHaveLength(1)
  expect(frame.canvas.shows.at(-1)).toBe(frame.canvas.source)
  expect(await frame.session.show()).toBe(true)
  /* what is being opened was found in this document: the next one ends that */
  expect(turn.aborted).toBe(false)
  frame.canvas.source = page('Old', 20)
  void frame.session.show()
  expect(frame.all('doop:html')).toHaveLength(2)
  expect(turn.aborted).toBe(true)
})

it('gives the canvas the id the frame has given a text, and posts nothing for it', async () => {
  const frame = open('<h1>Old</h1>')
  frame.boot()
  frame.render()
  frame.session.startEdit({ x: 1, y: 1 }, { caret: true, protectInstances: false })
  await frame.send({ event: 'text-named', id: 'head01', selector: 'h1', about: { doc: 1, edits: 1 } })
  expect(frame.canvas.source).toContain('data-doop-id="head01"')
  await vi.advanceTimersByTimeAsync(200)
  expect(frame.all('doop:html')).toHaveLength(1)
  /* somebody else's document from before that has no such id */
  frame.canvas.source = page('Old', 20)
  frame.session.update()
  await vi.advanceTimersByTimeAsync(200)
  expect(frame.last('doop:html')).toMatchObject({ doc: 2, basis: 1 })
})

it.each([
  ['a script changes', () => page('Old', 20) + '<script></script>'],
  ['an agent writes', (canvas: { streaming: boolean }) => ((canvas.streaming = true), page('Old', 20))],
  ['is empty', () => ''],
])('ends the text edit for a document that %s, and leaves nothing picked', async (_why, next) => {
  const { frame, change } = openText()
  await change(next(frame.canvas))
  expect(frame.last('doop:edit').on).toBe(false)
  expect(frame.session.state.getState().editing).toBe(false)
  expect(frame.canvas.letGo).toEqual(['h1', 'frame'])
  expect(frame.last('doop:html').doc).toBe(2)
})

it('goes on without a pick when a newer document has closed the text, until the edit is ended', async () => {
  const { frame } = openText()
  frame.say({ type: 'doop:active', hit: null })
  frame.say({ type: 'doop:active', hit: null, gone: true })
  expect(frame.session.state.getState()).toMatchObject({ editing: true, active: null })
  expect(frame.canvas.letGo).toEqual(['h1'])
  frame.session.endEdit()
  expect(frame.canvas.letGo).toEqual(['h1', 'frame'])
  expect(frame.canvas.typing).toBe(1)
  await frame.send({ event: 'settled', reqId: frame.last('doop:settle').reqId })
  expect(frame.canvas.typing).toBe(0)
})

it('leaves the frame picked when another text was opened after one was closed', () => {
  const { frame } = openText()
  frame.say({ type: 'doop:active', hit: null, gone: true })
  frame.say({ type: 'doop:active', hit: element('h2') })
  frame.session.endEdit()
  expect(frame.canvas.letGo).toEqual(['h1'])
})

it('follows the open text to where a newer document has it, and its pick only while it has one', () => {
  const { frame } = openText()
  frame.say({ type: 'doop:text-state', state: { bold: true } })
  frame.say({ type: 'doop:active', hit: element('main > h1'), same: true })
  expect(frame.canvas.activated).toEqual([
    ['h1', null],
    ['main > h1', 'h1'],
  ])
  expect(frame.session.state.getState()).toMatchObject({ active: 'main > h1', format: { bold: true } })
})

it('saves what was typed last when the frame is unmounted, and has the text edit over then', async () => {
  const { frame, type } = openText()
  disconnects.pop()!()
  /* the runtime sends it as its document goes */
  await type('New', { doc: 1, edits: 1 })
  expect(frame.canvas.source).toContain('New</h1>')
  expect(frame.session.state.getState()).toMatchObject({ ready: false, shown: null })
  expect(frame.canvas.typing).toBe(1)
  await vi.advanceTimersByTimeAsync(1000)
  expect(frame.canvas.typing).toBe(0)
  expect(frame.all('doop:html')).toHaveLength(1)
})

it('goes on hearing the runtime when it was connected twice, as React does in development', async () => {
  const frame = open()
  frame.connectAgain()
  frame.boot()
  frame.render()
  frame.session.startEdit({ x: 1, y: 1 }, { caret: true, protectInstances: false })
  await vi.advanceTimersByTimeAsync(2000)
  expect(frame.canvas.typing).toBe(1)
  await frame.send({ event: 'edited', html: 'typed', discrete: true, about: { doc: 1, edits: 1 } })
  expect(frame.canvas.saves).toEqual(['typed'])
})

it('begins anew with another runtime, which has made no edits yet', async () => {
  const { frame, type } = openText()
  await type('New', { doc: 1, edits: 1 })
  frame.connectAgain()
  expect(frame.canvas.typing).toBe(0)
  expect(frame.session.state.getState()).toMatchObject({ ready: false, shown: null, editing: false, active: null })
  frame.boot()
  expect(frame.last('doop:html')).toMatchObject({ doc: 2, basis: undefined })
  frame.render()
  const asked = frame.session.ask('doop:probe', at)
  frame.hit(0, '#hit', { doc: 2, edits: 0 })
  expect(await outcome(asked)).toMatchObject({ hit: { selector: '#hit' } })
})

it('keeps its line to the runtime when a script in the design says it is ready', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  frame.boot()
  expect(frame.all('doop:runtime-port')).toHaveLength(1)
  expect(frame.all('doop:html')).toHaveLength(1)
  await frame.send({ event: 'edited', html: 'typed', discrete: true, about: { doc: 1, edits: 1 } })
  expect(frame.canvas.saves).toEqual(['typed'])
})

it('measures the watched elements again after every change, and forgets the others', async () => {
  const frame = open()
  const found = vi.fn()
  const unwatch = frame.session.watch(['#a'], found)
  frame.boot()
  frame.render()
  const boxes = () => frame.session.state.getState().boxes
  await frame.locate(5, 1, 'body > div')
  expect(boxes()['#a']?.rect.x).toBe(5)
  expect(found).toHaveBeenLastCalledWith(expect.objectContaining({ path: 'body > div', partial: false }))

  frame.canvas.source = 'second'
  void frame.session.show()
  frame.render()
  await frame.locate(null, 2)
  expect(boxes()).toEqual({ '#a': null })
  expect(found).toHaveBeenLastCalledWith(expect.objectContaining({ path: null, box: null, seen: true }))

  unwatch()
  frame.session.measure()
  expect(boxes()).toEqual({})
  expect(frame.all('doop:locate')).toHaveLength(2)
})

it('forgets where an element is once nobody watches it, but not while the pick changes around it', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  const unwatch = frame.session.watch(['#a', '#b'])
  await frame.locate(5, 1)
  frame.session.note(element('#a'))
  const kept: string[][] = []
  frame.session.state.subscribe(({ boxes }) => kept.push(Object.keys(boxes).sort()))
  unwatch()
  const unwatchAll = frame.session.watch(['#a', '#c'])
  await frame.locate(5, 1)
  unwatchAll()
  await Promise.resolve()
  expect(kept).toEqual([['#a'], ['#a', '#c'], []])
})

it('asks for an element the canvas has just got in a document that has it, during a stream too', async () => {
  const { frame, chunk } = openStream()
  await chunk('one')
  frame.render()
  frame.canvas.source = 'one, and its copy'
  const found = vi.fn()
  frame.session.watch(['#copy'], found)
  await vi.advanceTimersByTimeAsync(0)
  expect(frame.last('doop:html')).toMatchObject({ html: '<main>one, and its copy</main>', doc: 3 })
  frame.render()
  await frame.locate(5, 3)
  expect(found).toHaveBeenLastCalledWith(expect.objectContaining({ path: '#copy' }))
})

it('takes no element for gone, nor moved, on the word of a document older than the canvas has', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  const found = vi.fn()
  frame.session.watch(['#a'], found)
  await frame.locate(5, 1, 'body > div')
  found.mockClear()
  /* somebody has changed the frame since, and an image in it loads before that shows */
  frame.canvas.source = 'second'
  frame.session.update()
  frame.session.measure()
  await frame.locate(null, 1)
  frame.session.measure()
  await frame.locate(9, 1, 'body > p')
  expect(found).not.toHaveBeenCalled()
  expect(frame.session.state.getState().boxes['#a']?.rect.x).toBe(9)
  await vi.advanceTimersByTimeAsync(150)
  frame.render()
  await frame.locate(null, 2)
  expect(found.mock.calls).toEqual([[expect.objectContaining({ path: null, box: null, seen: true })]])
})

it('takes no element for gone while the frame refuses the newer document', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  frame.session.startEdit(undefined, { caret: false, protectInstances: false })
  /* somebody adds a layer, and its row is clicked, while a style is dragged in the open text */
  frame.canvas.source = 'first, and a layer'
  frame.session.update()
  const found = vi.fn()
  frame.session.watch(['#layer'], found)
  await vi.advanceTimersByTimeAsync(0)
  frame.refuse({ doc: 1, edits: 0 })
  await frame.locate(null, 1)
  expect(found).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(150)
  frame.render()
  await frame.locate(5, 3)
  expect(found.mock.calls).toEqual([[expect.objectContaining({ path: '#layer' })]])
})

it('asks again where an element is once the canvas is back at the document that shows', async () => {
  const { frame, chunk } = openStream()
  await chunk('one, and its copy')
  frame.render()
  const found = vi.fn()
  frame.session.watch(['#copy'], found)
  await vi.advanceTimersByTimeAsync(0)
  /* a chunk from before the copy, and then the saved copy */
  frame.canvas.source = 'one'
  frame.session.update()
  await frame.locate(5, 2, 'body > div')
  expect(found).not.toHaveBeenCalled()
  frame.canvas.source = 'one, and its copy'
  frame.session.update()
  await vi.advanceTimersByTimeAsync(150)
  expect(frame.all('doop:html')).toHaveLength(2)
  await frame.locate(5, 2, 'body > div')
  expect(found.mock.calls).toEqual([[expect.objectContaining({ path: 'body > div', partial: true })]])
})

it('says whether the frame had a missing element before', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  const found = vi.fn()
  frame.session.watch(['#never'], found)
  await frame.locate(null, 1)
  expect(found).toHaveBeenLastCalledWith(expect.objectContaining({ box: null, seen: false }))
  frame.session.note(element('#clicked'))
  frame.session.watch(['#clicked'], found)
  await frame.locate(null, 1)
  expect(found).toHaveBeenLastCalledWith(expect.objectContaining({ box: null, seen: true }))
})

it('picks the text the caret goes to, and once closed only its own again', async () => {
  const frame = open()
  frame.boot()
  frame.render()
  frame.session.startEdit({ x: 1, y: 1 }, { caret: true, protectInstances: false })
  frame.say({ type: 'doop:active', hit: element('h1') })
  frame.say({ type: 'doop:active', hit: element('h1', 5) })
  expect(frame.canvas.activated).toEqual([['h1', null]])
  expect(frame.session.state.getState()).toMatchObject({ active: 'h1', boxes: { h1: { rect: { x: 5 } } } })
  frame.session.endEdit()
  frame.say({ type: 'doop:active', hit: element('h2') })
  expect(frame.canvas.activated).toEqual([
    ['h1', null],
    ['h2', 'h1'],
  ])
  frame.say({ type: 'doop:active', hit: null })
  expect(frame.session.state.getState().active).toBeNull()
})
