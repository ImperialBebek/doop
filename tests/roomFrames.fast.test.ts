import { expect, it } from 'vitest'
import { roomSendsHtml, type RoomReader } from '../server/canvas/frames/roomFrames'

/* Which room messages carry a frame's HTML to which connection (server/canvas/frames/roomFrames.ts): a browser
   that reads frames from the canvas's actor gets none but a stream's on a page it shows; every
   other connection as before. */

const conn = (over: Partial<RoomReader> = {}): RoomReader => ({
  onDemand: true,
  actorReads: false,
  pages: new Set(['p1']),
  joinedPages: new Set(['p1', 'p2']),
  shown: new Set(['p1']),
  ...over,
})

it('sends a browser that reads from the actor no frame HTML but a stream’s on a page it shows', () => {
  const reader = conn({ actorReads: true, pages: new Set() })
  expect(roomSendsHtml(reader, 'p1', false)).toBe(false)
  expect(roomSendsHtml(reader, 'p3', false)).toBe(false)
  expect(roomSendsHtml(reader, 'p1', true)).toBe(true)
  expect(roomSendsHtml(reader, 'p2', true)).toBe(false)
  expect(roomSendsHtml(reader, undefined, true)).toBe(false)
})

it('keeps the rules for every other connection', () => {
  /* from before page loading: everything */
  expect(roomSendsHtml(conn({ onDemand: false }), 'p2', false)).toBe(true)
  /* on demand: the pages it was sent, and pages made since it joined */
  expect(roomSendsHtml(conn(), 'p1', false)).toBe(true)
  expect(roomSendsHtml(conn(), 'p2', false)).toBe(false)
  expect(roomSendsHtml(conn(), 'p3', false)).toBe(true)
  expect(roomSendsHtml(conn(), undefined, false)).toBe(false)
})
