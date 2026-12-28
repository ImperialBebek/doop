import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

/* the bucket, in memory: nothing here may reach the real one */
const bucket = new Map<string, Buffer>()
vi.mock('../server/assets/storage.ts', () => ({
  getObject: async (key: string) => bucket.get(key) ?? null,
  putObject: async (key: string, body: Buffer) => void bucket.set(key, body),
}))

vi.stubEnv('ICONIFY_API_URL', 'https://icons.test/')
vi.stubEnv('ICONIFY_API_KEY', 'sesame')
const { searchIcons } = await import('../server/agents/imageSearch')
const { hostedIconSvg } = await import('../server/assets/iconProxy')
const { env } = await import('../server/env')

/**
 * Iconify's public API limits requests per IP, and every agent's search leaves from the server's
 * one address: a busy instance drew 429s that agents reported as Doop's. With `ICONIFY_API_URL`
 * set, icons come from our own Iconify API instead.
 */

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>'

/** A fetch that answers with `status`, recording each URL and the authorization header it was sent. */
function iconify(status: number, body: () => globalThis.Response) {
  const asked: { url: string; authorization: string | null }[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    asked.push({ url, authorization: new Headers(init?.headers).get('authorization') })
    return status === 200 ? body() : new Response(null, { status })
  })
  return asked
}

const search = () => Response.json({ icons: ['lucide:home'] })
const svg = () => new Response(SVG, { headers: { 'content-type': 'image/svg+xml' } })

afterEach(() => {
  vi.unstubAllGlobals()
  bucket.clear()
})

describe('our own Iconify API', () => {
  it('is asked for searches, with our key', async () => {
    const asked = iconify(200, search)
    expect((await searchIcons('house')).map((icon) => icon.id)).toEqual(['lucide:home'])
    expect(asked).toEqual([{ url: 'https://icons.test/search?query=house&limit=32', authorization: 'Bearer sesame' }])
  })

  it('tells agents a rate limit is worth waiting out', async () => {
    iconify(429, search)
    await expect(searchIcons('busy')).rejects.toThrow(/wait a few seconds/)
  })

  it('answers a repeated search from memory, whatever its limit or case', async () => {
    const asked = iconify(200, search)
    await searchIcons('Chimney', { limit: 8 })
    await searchIcons('chimney ', { limit: 24 })
    expect(asked).toHaveLength(1)
    /* the brand-mark search is another question */
    await searchIcons('chimney', { logos: true })
    expect(asked).toHaveLength(2)
  })

  it('answers a missing icon with nothing', async () => {
    iconify(404, svg)
    expect(await hostedIconSvg(new URL(`${env.BETTER_AUTH_URL}/icons/iconify/mdi/nothing.svg`))).toBeNull()
  })

  it('serves icon copies, keyed by the public URL so existing copies stay valid', async () => {
    const asked = iconify(200, svg)
    const copy = await hostedIconSvg(new URL(`${env.BETTER_AUTH_URL}/icons/iconify/mdi/home.svg?color=%23f00`))
    expect(copy?.toString()).toBe(SVG)
    expect(asked).toEqual([{ url: 'https://icons.test/mdi/home.svg?color=%23f00', authorization: 'Bearer sesame' }])
    const key = createHash('sha256').update('https://api.iconify.design/mdi/home.svg?color=%23f00').digest('hex')
    expect([...bucket.keys()]).toEqual([`iconify/${key}.svg`])
  })
})
