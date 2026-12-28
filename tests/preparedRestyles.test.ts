import { expect, it } from 'vitest'
import { htmlKey } from '../server/canvas/frames/frameHtml.ts'
import { PreparedRestyles } from '../server/canvas/components/tokenRestyle.ts'
import type { Frame } from '../shared/types.ts'

/* A token write that restyles twice (a theme renamed and another dropped, where frames are stored composed) takes
   what a worker made of each frame for both passes, but only from the version the worker read. */

const frameOf = (html: string) => ({ id: 'f', html }) as Frame

const preparedFor = (frame: Frame, passes: (string | null)[]) =>
  new PreparedRestyles(new Map([[frame.id, { from: htmlKey(frame), passes }]]))

function take(prepared: PreparedRestyles, frame: Frame, here: string) {
  prepared.nextPass()
  const html = prepared.htmlOf(frame)
  if (html === null) return
  frame.html = html ?? here
  prepared.wrote(frame)
}

it('takes every pass of a frame that is as the worker read it', () => {
  const frame = frameOf('read')
  const prepared = preparedFor(frame, ['first', null, 'third'])
  take(prepared, frame, 'here')
  expect(frame.html).toBe('first')
  take(prepared, frame, 'here')
  expect(frame.html).toBe('first')
  take(prepared, frame, 'here')
  expect(frame.html).toBe('third')
})

it('takes no later pass of a frame someone edited before the first', () => {
  const frame = frameOf('read')
  const prepared = preparedFor(frame, ['first', 'second'])
  frame.html = 'edited'
  take(prepared, frame, 'edited, first')
  take(prepared, frame, 'edited, second')
  expect(frame.html).toBe('edited, second')
})
