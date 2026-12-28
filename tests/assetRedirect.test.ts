import { once } from 'node:events'
import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'

/* server/assets/storage.ts reads BUCKET when it loads, so each case stubs the environment and imports it fresh */
async function storageWith(vars: Record<string, string>) {
  for (const [name, value] of Object.entries(vars)) vi.stubEnv(name, value)
  vi.resetModules()
  return import('../server/assets/storage.ts')
}

const BUCKET_ENV = {
  BUCKET: 'doop-test',
  ACCESS_KEY_ID: 'key',
  SECRET_ACCESS_KEY: 'secret',
  ENDPOINT: 'https://bucket.example',
  REGION: 'auto',
}
const DAY = 24 * 60 * 60_000
const NOON = Date.UTC(2026, 11, 6, 12)

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('signed asset links', () => {
  it('gives none while the bytes are on local disk', async () => {
    const storage = await storageWith({ BUCKET: '', ASSET_REDIRECTS: 'true' })
    expect(await storage.signedGetUrl('abc.png')).toBeNull()
  })

  it('gives none until ASSET_REDIRECTS is on', async () => {
    const storage = await storageWith({ ...BUCKET_ENV, ASSET_REDIRECTS: 'false' })
    expect(await storage.signedGetUrl('abc.png')).toBeNull()
    expect(storage.redirectsOn()).toBe(false)
  })

  it('gives the same link all day, valid a day past it, and a new one the next day', async () => {
    const storage = await storageWith({ ...BUCKET_ENV, ASSET_REDIRECTS: 'true' })
    const morning = await storage.signedGetUrl('abc.png', { now: NOON - 3 * 60 * 60_000 })
    const noon = await storage.signedGetUrl('abc.png', { now: NOON })
    const tomorrow = await storage.signedGetUrl('abc.png', { now: NOON + DAY })

    expect(noon?.url).toBe(morning?.url)
    expect(tomorrow?.url).not.toBe(noon?.url)
    const url = new URL(noon!.url)
    expect(url.pathname).toContain('abc.png')
    expect(url.searchParams.get('X-Amz-Date')).toBe('20261206T000000Z')
    expect(url.searchParams.get('X-Amz-Expires')).toBe(String((2 * DAY) / 1000))
    expect(url.searchParams.get('response-cache-control')).toBe('public, max-age=86400, immutable')
    expect(url.searchParams.has('response-content-disposition')).toBe(false)
  })

  it('lets the redirect be cached until the link changes', async () => {
    const storage = await storageWith({ ...BUCKET_ENV, ASSET_REDIRECTS: 'true' })
    expect((await storage.signedGetUrl('abc.png', { now: NOON }))?.maxAge).toBe(12 * 60 * 60)
    expect((await storage.signedGetUrl('abc.png', { now: NOON + DAY / 2 - 500 }))?.maxAge).toBe(1)
  })

  it('signs a frame image under render/ with the cache time it is given', async () => {
    const storage = await storageWith({ ...BUCKET_ENV, ASSET_REDIRECTS: 'true' })
    expect(storage.redirectsOn()).toBe(true)
    const link = await storage.signedGetUrl('render/f1_abcdefgh.png', { now: NOON, cacheControl: 'public, max-age=60' })
    const url = new URL(link!.url)
    expect(url.pathname).toContain('render/f1_abcdefgh.png')
    expect(url.searchParams.get('response-cache-control')).toBe('public, max-age=60')
  })

  it('checks one exact filename with HEAD and treats a 404 as a miss', async () => {
    const requests: string[] = []
    const key = 'render/f1_42_2x_2026-12-06.png'
    const bucket = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`)
      if (req.url !== `/doop-test/${key}`) res.statusCode = 404
      res.end()
    })
    bucket.listen(0, '127.0.0.1')
    await once(bucket, 'listening')
    try {
      const address = bucket.address()
      if (!address || typeof address === 'string') throw new Error('test bucket did not bind')
      const storage = await storageWith({
        ...BUCKET_ENV,
        ASSET_REDIRECTS: 'true',
        ENDPOINT: `http://127.0.0.1:${address.port}`,
      })
      expect(await storage.bucketObjectExists(key)).toBe(true)
      expect(await storage.bucketObjectExists('render/missing.png')).toBe(false)
      expect(requests).toEqual([`HEAD /doop-test/${key}`, 'HEAD /doop-test/render/missing.png'])
    } finally {
      bucket.close()
      bucket.closeAllConnections()
    }
  })

  it('names the file on a download', async () => {
    const storage = await storageWith({ ...BUCKET_ENV, ASSET_REDIRECTS: 'true' })
    const link = await storage.signedGetUrl('abc.png', { now: NOON, downloadAs: 'abc.png' })
    expect(new URL(link!.url).searchParams.get('response-content-disposition')).toBe('attachment; filename="abc.png"')
  })

  it('knows its own links from other URLs, for the renderer that follows the redirect', async () => {
    const storage = await storageWith({ ...BUCKET_ENV, ASSET_REDIRECTS: 'true' })
    expect(storage.isSignedLinkUrl(new URL('https://bucket.example/doop-test/abc.png?X-Amz-Signature=x'))).toBe(false)
    const link = await storage.signedGetUrl('abc.png', { now: NOON })
    const origin = new URL(link!.url).origin

    expect(storage.isSignedLinkUrl(new URL(link!.url))).toBe(true)
    expect(storage.isSignedLinkUrl(new URL(`${origin}/doop-test/abc.png`))).toBe(false)
    expect(storage.isSignedLinkUrl(new URL('https://elsewhere.example/abc.png?X-Amz-Signature=x'))).toBe(false)
  })

  it('refuses a key outside the asset namespace', async () => {
    const storage = await storageWith({ ...BUCKET_ENV, ASSET_REDIRECTS: 'true' })
    await expect(storage.signedGetUrl('../secrets.env')).rejects.toThrow(/malformed storage key/)
  })
})
