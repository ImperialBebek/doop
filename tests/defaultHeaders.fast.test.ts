import { describe, expect, it } from 'vitest'
import { withDefaultHeaders } from '../server/lib/defaultHeaders.ts'

/* Every form of `HeadersInit` a caller can pass reaches the request, over the defaults. Spreading `init.headers` into
   an object literal, as GitHub's and Linear's request helpers did, kept only the plain-object form. */
const DEFAULTS = { Authorization: 'Bearer app', Accept: 'application/json' }

describe('withDefaultHeaders', () => {
  it('keeps the defaults when the caller passes none', () => {
    const headers = withDefaultHeaders(DEFAULTS)
    expect(Object.fromEntries(headers)).toEqual({ authorization: 'Bearer app', accept: 'application/json' })
  })

  it.each([
    ['a plain object', { 'X-Extra': '1' }],
    ['a Headers instance', new Headers({ 'X-Extra': '1' })],
    ['a list of pairs', [['X-Extra', '1']] satisfies [string, string][]],
  ])('adds headers given as %s', (_, given) => {
    const headers = withDefaultHeaders(DEFAULTS, given)
    expect(headers.get('x-extra')).toBe('1')
    expect(headers.get('authorization')).toBe('Bearer app')
    expect(headers.has('0')).toBe(false)
  })

  it("lets the caller's header replace a default, whatever its case", () => {
    const headers = withDefaultHeaders(DEFAULTS, new Headers({ accept: 'text/html' }))
    expect(headers.get('Accept')).toBe('text/html')
    expect([...headers.keys()].filter((name) => name === 'accept')).toHaveLength(1)
  })
})
