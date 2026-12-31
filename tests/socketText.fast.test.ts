import { expect, it } from 'vitest'
import { socketText } from '../server/lib/socketText.ts'

it('decodes the whole message even when a UTF-8 character spans fragments', () => {
  const message = 'a☃b'
  const bytes = Buffer.from(message)
  expect(socketText(bytes)).toBe(message)
  expect(socketText([bytes.subarray(0, 2), bytes.subarray(2)])).toBe(message)
  expect(socketText(new TextEncoder().encode(message).buffer)).toBe(message)
})
