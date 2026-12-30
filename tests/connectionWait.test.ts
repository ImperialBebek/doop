// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerMessage } from '../shared/types'
import type { ConnectionEvent, ConnectionReport } from '../src/lib/connectionWait'

/* src/lib/connectionWait.ts, through the socket code that follows it (src/lib/ws.ts): a canvas whose live connection
   does not come is reported, with what became of each try. The sink here stands in for PostHog's. */

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))

class FakeSocket {
  static OPEN = 1
  static made: FakeSocket[] = []
  readyState = 0
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onclose?: (event: { code: number }) => void
  constructor() {
    FakeSocket.made.push(this)
  }
  send() {}
  close() {
    this.readyState = 3
  }
  opens() {
    this.readyState = 1
    this.onopen?.()
  }
  closes(code: number) {
    this.readyState = 3
    this.onclose?.({ code })
  }
  answers() {
    const init = {
      type: 'init',
      canvas: { id: 'c', name: 'Canvas', pages: [{ id: 'p', name: 'Page' }], frames: [], createdAt: 1, updatedAt: 1 },
      presences: [],
      activity: [],
      tasks: [],
      feedback: [],
      comments: [],
      decisions: [],
      proposals: [],
      selfColor: '#000',
      serverBuild: 'dev',
    } as unknown as ServerMessage
    this.onmessage?.({ data: JSON.stringify(init) })
  }
}
vi.stubGlobal('WebSocket', FakeSocket)

const { onConnectionReport } = await import('../src/lib/connectionWait')
const { connect, disconnect } = await import('../src/lib/ws')

let reported: [ConnectionEvent, ConnectionReport][] = []
const socket = () => FakeSocket.made.at(-1)!
const names = () => reported.map(([event]) => event)

beforeEach(() => {
  vi.useFakeTimers()
  /* every retry comes after three quarters of its window: 900 ms, 1.8 s, 3.6 s … */
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  FakeSocket.made = []
  reported = []
  onConnectionReport((event, report) => reported.push([event, report]))
})

afterEach(() => {
  disconnect()
  onConnectionReport(null)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('a canvas waiting for its live connection', () => {
  it('is reported once when its socket never opens', () => {
    connect('c', true)
    vi.advanceTimersByTime(9_999)
    expect(reported).toEqual([])

    vi.advanceTimersByTime(60_000)
    expect(reported).toEqual([
      [
        'canvas_connection_stuck',
        {
          canvas_id: 'c',
          guest: true,
          reconnect: false,
          waited_ms: 10_000,
          tries: 1,
          tries_opened: 0,
          stage: 'connecting',
          visible: true,
        },
      ],
    ])
  })

  it('counts its tries, and says how the last one failed and how long that took', () => {
    connect('c')
    vi.advanceTimersByTime(20)
    socket().closes(1006)
    vi.advanceTimersByTime(900)
    socket().opens()
    vi.advanceTimersByTime(3_000)
    socket().closes(1011)
    vi.advanceTimersByTime(1_800)
    expect(FakeSocket.made).toHaveLength(3)

    vi.advanceTimersByTime(10_000)
    expect(reported).toMatchObject([
      [
        'canvas_connection_stuck',
        { guest: false, tries: 3, tries_opened: 1, stage: 'connecting', last_close_code: 1011, last_try_ms: 3_000 },
      ],
    ])
  })

  it('tells an open socket the room does not answer on from one that does not open', () => {
    connect('c')
    socket().opens()
    vi.advanceTimersByTime(10_000)
    expect(reported).toMatchObject([['canvas_connection_stuck', { tries: 1, tries_opened: 1, stage: 'joining' }]])
  })

  it('is reported again when the room answers after all, with the whole wait', () => {
    connect('c')
    vi.advanceTimersByTime(25_000)
    socket().opens()
    socket().answers()
    expect(names()).toEqual(['canvas_connection_stuck', 'canvas_connection_recovered'])
    expect(reported[1]![1]).toMatchObject({ waited_ms: 25_000, tries: 1, tries_opened: 1 })

    vi.advanceTimersByTime(60_000)
    expect(reported).toHaveLength(2)
  })

  it('is not reported when the room answers in time', () => {
    connect('c')
    vi.advanceTimersByTime(9_000)
    socket().opens()
    socket().answers()
    vi.advanceTimersByTime(60_000)
    expect(reported).toEqual([])
  })

  it('starts over when the room is lost', () => {
    connect('c')
    socket().opens()
    socket().answers()
    vi.advanceTimersByTime(60_000)
    socket().closes(1012)
    vi.advanceTimersByTime(10_000)
    expect(reported).toMatchObject([
      ['canvas_connection_stuck', { reconnect: true, waited_ms: 10_000, tries: 1, last_close_code: 1012 }],
    ])
    expect(reported[0]![1]).not.toHaveProperty('last_try_ms')
  })

  it('is over when the server refuses the canvas, or the person leaves', () => {
    connect('c', true)
    socket().opens()
    socket().closes(4401)
    vi.advanceTimersByTime(60_000)

    connect('c')
    vi.advanceTimersByTime(5_000)
    disconnect()
    vi.advanceTimersByTime(60_000)
    expect(reported).toEqual([])
  })

  it('is not reported while the browser is offline, and is once it is back', () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    connect('c')
    vi.advanceTimersByTime(35_000)
    expect(reported).toEqual([])

    online.mockReturnValue(true)
    vi.advanceTimersByTime(5_000)
    expect(reported).toMatchObject([['canvas_connection_stuck', { waited_ms: 40_000 }]])
  })
})
