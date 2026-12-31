// @vitest-environment happy-dom
import { expectText } from './support/expectText.ts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Canvas, Frame } from '../shared/types'
import { settleSaves } from '../src/lib/editorMutation'
import { editorSession, openEditorSession } from '../src/lib/editorSession'
import { commitFrameEdit } from '../src/lib/frameMutations'
import { redo, undo } from '../src/lib/history'
import { resetLocalEdits } from '../src/lib/localEdits'
import { useStore } from '../src/lib/store'
import { beginTextEdit, nameText, noteShown, saveText, takesDocument } from '../src/lib/textEdits'
import { noteTheirSave } from '../src/lib/theirSaves'
import { withElement, type ElementSave } from './savedElement'

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
const { sent, reread } = vi.hoisted(() => ({ sent: vi.fn(), reread: vi.fn() }))
vi.mock('../src/lib/ws', async (original) => ({
  ...(await original<typeof import('../src/lib/ws')>()),
  sendWs: sent,
  rereadFrame: reread,
}))

/* What the page does with a text someone types in a frame (src/lib/textEdits.ts). The test is the frame's runtime, which
   shows a document and says what was opened and typed there, and the server, which answers with the functions the real
   one uses. */

const HEADLINE = 'body:nth-of-type(1) > h1:nth-of-type(1)'
const PRICE = 'body:nth-of-type(1) > p:nth-of-type(1)'
const page = (body: string) => `<!doctype html>\n<html><head></head><body>${body}</body></html>`
const START = page('<h1>Launch</h1><p>From $10</p>')

/** `theirs`: the version at which somebody else last changed the frame */
let server: { html: string; version: number; theirs: number }
/** what was asked of the server and how it answered: to name an element, to save it, or to save the whole document */
let requests: string[]
let sentInits: RequestInit[]
/** the server cannot be reached, or only not for the next request */
let down: boolean | 'once' = false
/** The next answers say that nothing was stored, each with the seconds after which to ask again
 *  (server/db/writes/notSaved.ts). */
let notStored: string[] = []
/** what the server's answers wait for, until `release` */
let held: Promise<void> | undefined
let release = () => {}
/** the document the frame's runtime shows */
let shown: string

const frame = () => useStore.getState().canvas!.frames[0]!
const notice = () => useStore.getState().notice?.text
const body = (html: string) => /<body>(.*)<\/body>/s.exec(html)![1]!.replaceAll(/ data-doop-id="\w{6}"/g, '')
const settled = () => settleSaves(editorSession())
const UNSAVED = 'your last change wasn’t saved'
const REPLACED = 'Your version was kept'

const asked = (url: string, { html, at }: ElementSave) =>
  !url.includes('/elements/') ? 'document' : [at && 'name', html !== undefined && 'save'].filter(Boolean).join(' and ')

function respond(url: string, save: ElementSave & { expectedUpdatedAt?: number }): Response {
  if (down) {
    if (down === 'once') down = false
    return Response.json({ error: 'down' }, { status: 500 })
  }
  const again = notStored.shift()
  if (again) return Response.json({ code: 'not_saved' }, { status: 503, headers: { 'Retry-After': again } })
  if (save.expectedUpdatedAt !== undefined && save.expectedUpdatedAt !== server.version)
    return Response.json({ error: 'frame_changed' }, { status: 409 })
  const element = /\/elements\/(\w{6})$/.exec(url)?.[1]
  const at = save.at && server.theirs <= save.at.version ? save.at : undefined
  const html = element ? withElement(server.html, element, { ...save, at }) : save.html
  if (html === undefined) return Response.json({ error: 'frame_changed' }, { status: 409 })
  server.html = html
  return Response.json({ id: 'frame-1', updatedAt: ++server.version })
}

beforeEach(() => {
  server = { html: START, version: 5, theirs: 1 }
  requests = []
  sentInits = []
  down = false
  notStored = []
  held = undefined
  for (const spy of [sent, reread]) spy.mockClear()
  resetLocalEdits()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const save = JSON.parse(expectText(init.body)) as ElementSave
    sentInits.push(init)
    const call = requests.push(asked(url, save)) - 1
    await held
    const response = respond(url, save)
    requests[call] += ` ${response.status}`
    return response
  })
  const box = { x: 0, y: 0, width: 100, height: 100 }
  const saved = { id: 'frame-1', canvasId: 'canvas-1', name: 'Hero', createdAt: 1, updatedAt: 5, updatedBy: 'Ada' }
  openCanvas('canvas-1', [{ ...saved, ...box, html: START }])
  shown = START
})
afterEach(async () => {
  release()
  for (const over of begun.splice(0)) over()
  await settled()
  vi.unstubAllGlobals()
})

function openCanvas(id: string, frames: Frame[]) {
  openEditorSession(id)
  useStore.setState({ canvas: { id, frames } as Canvas, notice: null, pendingFrames: {}, stalePages: {} })
}

/** Somebody else changes the frame on the server, and the room says so. This browser reads it once it is `delivered`,
 *  and the frame's runtime then shows it. */
function theyChange(from: string, to: string) {
  expect(server.html).toContain(from)
  server.html = server.html.replace(from, to)
  server.theirs = ++server.version
  noteTheirSave({ id: 'frame-1', updatedAt: server.version })
}
function delivered() {
  useStore.getState().upsertFrame({ ...frame(), html: server.html, updatedAt: server.version })
}
function show() {
  shown = frame().html
  noteShown('frame-1', shown)
}

const begun: (() => void)[] = []
function begin() {
  const over = beginTextEdit('frame-1')
  begun.push(over)
  return over
}
/** A text without an id is opened: the runtime gives it one. */
function open(selector: string, id: string) {
  shown = nameText('frame-1', { id, selector }, shown)
}
/** The open text says `html` now. */
function type(id: string, html: string, discrete = false) {
  const saying = new DOMParser().parseFromString(shown, 'text/html').querySelector(`[data-doop-id="${id}"]`)!
  const saved = saveText('frame-1', { id, html, was: saying.outerHTML }, discrete)
  shown = withElement(shown, id, { html })!
  return saved
}

/** A change of the whole document made here, such as a style's, which the runtime then shows. */
function restyle(from: string, to: string) {
  commitFrameEdit('frame-1', { html: frame().html }, { html: frame().html.replace(from, to) }, true)
  show()
}

it('gives an opened text its id, and saves what is typed in it alone', async () => {
  begin()
  open(HEADLINE, 'head01')
  await settled()
  expect(server.html).toContain('<h1 data-doop-id="head01">Launch</h1>')
  theyChange('From $10', 'From $20')
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  await settled()
  expect(requests).toEqual(['name 200', 'save 200'])
  expect(body(server.html)).toBe('<h1>Summer</h1><p>From $20</p>')
  expect(notice()).toBeUndefined()
})

it('sends nothing for a text left as it was', async () => {
  const named = START.replace('<h1>', '<h1 data-doop-id="head01">')
  server.html = named
  delivered()
  shown = named
  const over = begin()
  type('head01', '<h1 data-doop-id="head01">Launch</h1>')
  over()
  await Promise.resolve()
  expect(requests).toEqual([])
  expect(frame().html).toBe(named)
})

it('does not look for a text that was opened in an older document, and saves it once that is shown again', async () => {
  begin()
  theyChange('<h1>', '<h1>New</h1><h1>')
  delivered()
  open(HEADLINE, 'head01')
  expect(notice()).toBeUndefined()
  /* what was typed until the runtime has the frame as it is now */
  expect(type('head01', '<h1 data-doop-id="head01">Summer</h1>')).toBeUndefined()
  expect(requests).toEqual([])
  expect(notice()).toContain(UNSAVED)
  show()
  open(HEADLINE, 'head02')
  type('head02', '<h1 data-doop-id="head02">Newer</h1>')
  await settled()
  expect(body(server.html)).toBe('<h1>Newer</h1><h1>Launch</h1><p>From $10</p>')
})

it('reads the frame again when the server has not got a text as it was opened, and says so each time it was typed in', async () => {
  begin()
  open(HEADLINE, 'head01')
  theyChange('From $10', 'From $20')
  await settled()
  expect(reread).toHaveBeenCalledWith('frame-1')
  expect(notice()).toBeUndefined()
  for (const typed of ['Sum', 'Summer']) {
    useStore.setState({ notice: null })
    expect(type('head01', `<h1 data-doop-id="head01">${typed}</h1>`)).toBeUndefined()
    expect(notice()).toContain(UNSAVED)
  }
  expect(requests).toEqual(['name 409'])
  expect(body(server.html)).toBe('<h1>Launch</h1><p>From $20</p>')
})

it('says that typing was not saved, and forgets its undo step, when somebody has removed the text', async () => {
  begin()
  open(HEADLINE, 'head01')
  await settled()
  theyChange('<h1 data-doop-id="head01">Launch</h1>', '')
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  await settled()
  expect(notice()).toContain(UNSAVED)
  expect(reread).toHaveBeenCalledWith('frame-1')
  expect(body(server.html)).toBe('<p>From $10</p>')
  delivered()
  const before = requests.length
  await undo()
  expect(requests).toHaveLength(before)
  expect(body(frame().html)).toBe('<p>From $10</p>')
})

it.each([
  ['before the runtime shows it', () => delivered()],
  ['before it is read here', () => {}],
])('keeps what was typed in a text that somebody else has changed %s, and says so', async (_when, reach) => {
  begin()
  open(HEADLINE, 'head01')
  await settled()
  theyChange('Launch', 'Winter')
  reach()
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  await settled()
  expect(body(server.html)).toBe('<h1>Summer</h1><p>From $10</p>')
  expect(notice()).toContain(REPLACED)
  /* it is only said of the change that was replaced */
  useStore.setState({ notice: null })
  type('head01', '<h1 data-doop-id="head01">Summer sale</h1>')
  await settled()
  expect(body(server.html)).toBe('<h1>Summer sale</h1><p>From $10</p>')
  expect(notice()).toBeUndefined()
})

it('goes on from what somebody else has made of the open text once it is shown', async () => {
  begin()
  open(HEADLINE, 'head01')
  await settled()
  theyChange('Launch', 'Winter')
  delivered()
  show()
  type('head01', '<h1 data-doop-id="head01">Winter sale</h1>')
  await settled()
  expect(body(server.html)).toBe('<h1>Winter sale</h1><p>From $10</p>')
  expect(notice()).toBeUndefined()
})

it('says nothing about typing that was saved when a second text cannot be opened', async () => {
  begin()
  open(HEADLINE, 'head01')
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  await settled()
  theyChange('From $10', 'From $20')
  delivered()
  open(PRICE, 'price1')
  expect(notice()).toBeUndefined()
  expect(body(server.html)).toBe('<h1>Summer</h1><p>From $20</p>')
})

it('goes on with the open text when the one before turns out to be gone', async () => {
  begin()
  open(HEADLINE, 'head01')
  open(PRICE, 'price1')
  await settled()
  theyChange('<h1 data-doop-id="head01">Launch</h1>', '')
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  await settled()
  type('price1', '<p data-doop-id="price1">From $20</p>')
  await settled()
  expect(notice()).toContain(UNSAVED)
  expect(body(server.html)).toBe('<p>From $20</p>')
})

it('saves what a busy frame says after its edit counts as over', async () => {
  const over = begin()
  open(HEADLINE, 'head01')
  over()
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  await settled()
  expect(body(server.html)).toBe('<h1>Summer</h1><p>From $10</p>')
})

it('saves what a frame says after its canvas was left', async () => {
  begin()
  open(HEADLINE, 'head01')
  useStore.setState({ canvas: null })
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  await vi.waitFor(() => expect(requests).toEqual(['name and save 200']))
  expect(body(server.html)).toBe('<h1>Summer</h1><p>From $10</p>')
})

/* A save the server never got leaves it without the change this page shows. */
it.each([
  ['the opening of a text', () => open(HEADLINE, 'head01'), '<h1>Launch</h1>'],
  [
    'typing',
    () => {
      open(HEADLINE, 'head01')
      type('head01', '<h1 data-doop-id="head01">Summer</h1>')
    },
    '<h1>Summer</h1>',
  ],
  ['the removal of a layer', () => restyle('<h1>Launch</h1>', ''), ''],
])('sends %s along with the next text when the server did not get it', async (_what, change, headline) => {
  const over = begin()
  down = true
  change()
  await settled()
  expect(notice()).toBeDefined()
  over()
  down = false
  begin()
  open(PRICE, 'price1')
  type('price1', '<p data-doop-id="price1">From $20</p>')
  await settled()
  expect(body(server.html)).toBe(`${headline}<p>From $20</p>`)
  expect(server.html).toBe(frame().html)
  /* the server has it all again: from here on the text is saved by itself */
  theyChange('<p ', '<hr><p ')
  type('price1', '<p data-doop-id="price1">From $30</p>')
  await settled()
  expect(body(server.html)).toBe(`${headline}<hr><p>From $30</p>`)
})

it('saves a text opened again after the server did not get its id', async () => {
  const over = begin()
  down = true
  open(HEADLINE, 'head01')
  await settled()
  over()
  down = false
  begin()
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  await settled()
  expect(requests).toEqual(['name 500', 'document 200'])
  expect(body(server.html)).toBe('<h1>Summer</h1><p>From $10</p>')
})

/* The page still shows the text where the change before it has put it, and the server does not. */
it.each([
  ['', () => {}],
  [' after another canvas was opened', () => openCanvas('canvas-2', [])],
])('sends the document with a text just opened when the save before it fails%s', async (_when, meanwhile) => {
  begin()
  held = new Promise((resolve) => (release = resolve))
  down = 'once'
  restyle('<h1>Launch</h1>', '')
  open(PRICE, 'price1')
  type('price1', '<p data-doop-id="price1">From $20</p>')
  meanwhile()
  await Promise.resolve()
  release()
  await vi.waitFor(() => expect(requests).toEqual(['document 500', 'document 200']))
  expect(body(server.html)).toBe('<p>From $20</p>')
})

it('sends what waits for an answer when the page is left, so that it outlives the page', async () => {
  held = new Promise((resolve) => (release = resolve))
  begin()
  open(HEADLINE, 'head01')
  await vi.waitFor(() => expect(requests).toEqual(['name']))
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  window.dispatchEvent(new Event('pagehide'))
  await Promise.resolve()
  window.dispatchEvent(new Event('pageshow'))
  expect(requests).toEqual(['name', 'name and save'])
  expect(sentInits.map(({ keepalive }) => keepalive)).toEqual([undefined, true])
  release()
  await settled()
  expect(body(server.html)).toBe('<h1>Summer</h1><p>From $10</p>')
})

it('sends a text again that was not stored, and then what was typed since', async () => {
  begin()
  open(HEADLINE, 'head01')
  await settled()
  notStored = ['0', '0']
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  await vi.waitFor(() => expect(requests).toContain('save 503'))
  type('head01', '<h1 data-doop-id="head01">Summer sale</h1>')
  await settled()
  expect(requests).toEqual(['name 200', 'save 503', 'save 503', 'save 200', 'save 200'])
  expect(body(server.html)).toBe('<h1>Summer sale</h1><p>From $10</p>')
  expect(notice()).toBeUndefined()
})

it('sends what is typed last so that it outlives the page, once the browser asks to leave it', async () => {
  begin()
  open(HEADLINE, 'head01')
  await settled()
  window.dispatchEvent(new Event('beforeunload'))
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  await settled()
  window.dispatchEvent(new Event('pageshow'))
  type('head01', '<h1 data-doop-id="head01">Summer sale</h1>')
  await settled()
  expect(sentInits.map(({ keepalive }) => keepalive)).toEqual([undefined, true, undefined])
})

it('sends a text that was not stored again at once when the page is left', async () => {
  begin()
  open(HEADLINE, 'head01')
  await settled()
  notStored = ['10']
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  await vi.waitFor(() => expect(requests).toContain('save 503'))
  type('head01', '<h1 data-doop-id="head01">Summer sale</h1>')
  window.dispatchEvent(new Event('pagehide'))
  await new Promise((resolve) => setTimeout(resolve))
  window.dispatchEvent(new Event('pageshow'))
  expect(requests).toEqual(['name 200', 'save 503', 'save 200', 'save 200'])
  const [first, last] = sentInits.slice(-2)
  expect([first, last]).toMatchObject([{ keepalive: true }, { keepalive: true }])
  /* the older one says what it was typed over, and is refused where it comes in last */
  expect(JSON.parse(expectText(first!.body))).toMatchObject({ was: '<h1 data-doop-id="head01">Launch</h1>' })
  await settled()
  expect(body(server.html)).toBe('<h1>Summer sale</h1><p>From $10</p>')
})

it('sends the document of a text just opened when the page is left before a change of the whole frame is saved', async () => {
  held = new Promise((resolve) => (release = resolve))
  begin()
  restyle('<h1>Launch</h1>', '')
  open(PRICE, 'price1')
  type('price1', '<p data-doop-id="price1">From $20</p>')
  window.dispatchEvent(new Event('pagehide'))
  await Promise.resolve()
  window.dispatchEvent(new Event('pageshow'))
  /* one document with all of it: two sent at once could arrive in the other order */
  await vi.waitFor(() => expect(requests).toEqual(['document', 'document']))
  const last = JSON.parse(expectText(sentInits.at(-1)!.body)) as { html: string }
  expect(body(last.html)).toBe('<p>From $20</p>')
  release()
  await settled()
})

it('sends only the last of the changes that wait in one text', async () => {
  begin()
  open(HEADLINE, 'head01')
  await settled()
  held = new Promise((resolve) => (release = resolve))
  type('head01', '<h1 data-doop-id="head01">S</h1>')
  await vi.waitFor(() => expect(requests.at(-1)).toBe('save'))
  for (const typed of ['Su', 'Sum', 'Summer']) type('head01', `<h1 data-doop-id="head01">${typed}</h1>`)
  await Promise.resolve()
  release()
  await settled()
  expect(requests).toEqual(['name 200', 'save 200', 'save 200'])
  expect(body(server.html)).toBe('<h1>Summer</h1><p>From $10</p>')
  await undo()
  expect(body(server.html)).toBe('<h1>Launch</h1><p>From $10</p>')
})

it('does not save a document over what somebody else has changed while it waited', async () => {
  const over = begin()
  open(HEADLINE, 'head01')
  await settled()
  held = new Promise((resolve) => (release = resolve))
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  over()
  restyle('</body>', '<hr></body>')
  theyChange('From $10', 'From $20')
  release()
  await settled()
  expect(requests).toEqual(['name 200', 'save 200', 'document 409'])
  expect(body(server.html)).toBe('<h1>Summer</h1><p>From $20</p>')
  expect(notice()).toBeDefined()
})

it('takes a whole document during an edit only while the frame is what it was made from', () => {
  begin()
  open(HEADLINE, 'head01')
  expect(takesDocument('frame-1', shown)).toBe(true)
  const restyled = shown.replace(/<h1[^>]*>/, '<h1 style="color: red">')
  useStore.getState().patchFrameLocal('frame-1', { html: restyled })
  expect(takesDocument('frame-1', restyled)).toBe(true)
  expect(notice()).toBeUndefined()
  /* one the runtime shows no more */
  expect(takesDocument('frame-1', undefined)).toBe(false)
  expect(notice()).toContain(UNSAVED)
})

it.each([
  ['in the body', () => theyChange('$10', '$20'), () => delivered()],
  ['in a stylesheet', () => theyChange('<head>', '<head><style>p { color: red }</style>'), () => delivered()],
  [
    'that is not read here yet',
    () => theyChange('$10', '$20'),
    () => useStore.setState({ pendingFrames: { 'frame-1': true } }),
  ],
])('refuses a whole document that lacks what somebody else has changed %s', (_where, change, reach) => {
  begin()
  change()
  reach()
  const restyled = shown.replace('<h1>', '<h1 style="color: red">')
  for (const made of [shown, restyled]) {
    useStore.setState({ notice: null })
    expect(takesDocument('frame-1', made)).toBe(false)
    expect(notice()).toContain(UNSAVED)
  }
  useStore.setState({ pendingFrames: {} })
  delivered()
  show()
  expect(takesDocument('frame-1', shown)).toBe(true)
})

it('tells the server that somebody types until the last save is answered', async () => {
  const over = begin()
  open(HEADLINE, 'head01')
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  over()
  expect(sent).not.toHaveBeenCalledWith({ type: 'typing', frameId: null })
  await vi.waitFor(() => expect(sent).toHaveBeenLastCalledWith({ type: 'typing', frameId: null }))
  expect(requests).toEqual(['name and save 200'])
})

it('takes back what was typed in one go as one step', async () => {
  begin()
  open(HEADLINE, 'head01')
  type('head01', '<h1 data-doop-id="head01">Sum</h1>')
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  type('head01', '<h1 data-doop-id="head01"><b>Summer</b></h1>', true)
  await undo()
  expect(body(server.html)).toBe('<h1>Summer</h1><p>From $10</p>')
  await undo()
  expect(body(server.html)).toBe('<h1>Launch</h1><p>From $10</p>')
  await redo()
  expect(body(server.html)).toBe('<h1>Summer</h1><p>From $10</p>')
})

it('takes back and repeats typing that followed a change of the whole document', async () => {
  restyle('<h1>', '<h1 style="color: red">')
  begin()
  open(HEADLINE, 'head01')
  type('head01', '<h1 style="color: red" data-doop-id="head01">Summer</h1>')
  await undo()
  await undo()
  expect(server.html).toBe(START)
  await redo()
  await redo()
  expect(server.html).toContain('<h1 style="color: red" data-doop-id="head01">Summer</h1>')
  expect(notice()).toBeUndefined()
})

it('leaves a text alone that somebody has changed since, here or on the server', async () => {
  begin()
  open(HEADLINE, 'head01')
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  type('head01', '<h1 data-doop-id="head01">Summer sale</h1>', true)
  await settled()
  /* not read here yet: the server finds it */
  theyChange('Summer sale', 'Winter sale')
  await undo()
  expect(requests.at(-1)).toBe('save 409')
  expect(notice()).toBe('This text has changed since, so that step can’t be undone.')
  delivered()
  useStore.setState({ notice: null })
  const before = requests.length
  await undo()
  expect(requests).toHaveLength(before)
  expect(notice()).toBe('This text has changed since, so that step can’t be undone.')
  expect(body(server.html)).toBe('<h1>Winter sale</h1><p>From $10</p>')
})

it('leaves a mark that somebody has set on the text as it is, here or on the server, through an undo too', async () => {
  begin()
  open(HEADLINE, 'head01')
  type('head01', '<h1 data-doop-id="head01">Summer</h1>')
  await settled()
  /* not read here yet */
  theyChange('data-doop-id="head01"', 'data-doop-id="head01" data-doop-locked="true"')
  type('head01', '<h1 data-doop-id="head01">Summer sale</h1>', true)
  await settled()
  expect(server.html).toContain('<h1 data-doop-id="head01" data-doop-locked="true">Summer sale</h1>')
  delivered()
  type('head01', '<h1 data-doop-id="head01">Summer sale!</h1>', true)
  expect(frame().html).toContain('<h1 data-doop-id="head01" data-doop-locked="true">Summer sale!</h1>')
  await settled()
  await undo()
  expect(server.html).toContain('<h1 data-doop-id="head01" data-doop-locked="true">Summer sale</h1>')
  expect(requests.filter((request) => !request.endsWith(' 200'))).toEqual([])
  expect(notice()).toBeUndefined()
})

it('has a text with a file in it saved with its document, which brings the file to the server', async () => {
  const image = '<img src="data:image/png;base64,iVBORw0KGgo=">'
  begin()
  open(HEADLINE, 'head01')
  await settled()
  expect(type('head01', `<h1 data-doop-id="head01">Launch ${image}</h1>`)).toBe('whole')
  /* and one it is taken out of, for the undo that puts it back */
  useStore.getState().patchFrameLocal('frame-1', { html: shown })
  expect(type('head01', '<h1 data-doop-id="head01">Launch</h1>')).toBe('whole')
  expect(requests).toEqual(['name 200'])
})
