import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Frame } from '../shared/types'

/* Mock only the leaves (Chromium, byte storage) — previews.ts and thumbs.ts
 * run for real, so these tests cover the integrated dispatch: cache → stored
 * thumb → rate limit → render. */
const mocks = vi.hoisted(() => ({
  renderFrame: vi.fn(),
  putObject: vi.fn(),
  getObject: vi.fn(),
  bucketObjectExists: vi.fn(),
  deleteObject: vi.fn(),
  redirectsOn: vi.fn(),
}))

vi.mock('../server/render/screenshot.ts', () => ({ renderFrame: mocks.renderFrame }))
/* what a render is supplied by its canvas is read off the store; here every frame names one token */
vi.mock('../server/canvas/frames/frameCompose.ts', () => ({
  stampRender: (stamp: RenderStamp, source: Frame) =>
    stampDependencies(source.canvasId, stamp, [tokenDependency('--ink')]),
}))
vi.mock('../server/canvas/frames/unloadedFrames.ts', { spy: true })
vi.mock('../server/assets/storage.ts', () => ({
  putObject: mocks.putObject,
  getObject: mocks.getObject,
  bucketObjectExists: mocks.bucketObjectExists,
  deleteObject: mocks.deleteObject,
  redirectsOn: mocks.redirectsOn,
}))

import { frameScreenshot, getImage } from '../server/render/previews.ts'
import { renderSource } from '../server/canvas/frames/unloadedFrames.ts'
import {
  bumpStyle,
  stampDependencies,
  tokenDependency,
  type RenderStamp,
} from '../server/canvas/frames/styleVersion.ts'

let seq = 0
const frame = (over: Partial<Frame> = {}): Frame =>
  ({
    id: `f${seq++}`,
    canvasId: 'c',
    name: 'f',
    x: 0,
    y: 0,
    width: 1280,
    height: 900,
    html: '',
    updatedAt: 1,
    updatedBy: 't',
    ...over,
  }) as Frame

const anon = () => Promise.resolve(false)
const authed = () => Promise.resolve(true)
const req = (over: Partial<Parameters<typeof getImage>[1]> = {}): Parameters<typeof getImage>[1] => ({
  ext: 'jpg',
  scale: 1,
  quality: 90,
  preview: false,
  reuseStored: true,
  ip: `ip${seq++}`,
  isAuthenticated: anon,
  ...over,
})

beforeEach(() => {
  mocks.renderFrame.mockReset().mockResolvedValue(Buffer.from('rendered'))
  mocks.putObject.mockReset().mockResolvedValue(undefined)
  mocks.getObject.mockReset().mockResolvedValue(null)
  mocks.bucketObjectExists.mockReset().mockResolvedValue(false)
  mocks.deleteObject.mockReset().mockResolvedValue(undefined)
  mocks.redirectsOn.mockReset().mockReturnValue(false)
})

/** The bytes of an image served from this process. */
const bytes = (r: Awaited<ReturnType<typeof getImage>>) =>
  r.status === 'ok' && 'buf' in r ? r.buf.toString() : undefined
/** The storage key of an image the browser is sent to the bucket for. */
const storedAt = (r: Awaited<ReturnType<typeof getImage>>) =>
  r.status === 'ok' && 'stored' in r ? r.stored : undefined

describe('getImage', () => {
  it('png?preview does a full png render, never the jpeg thumb path', async () => {
    const r = await getImage(frame(), req({ ext: 'png', preview: true }))
    expect(r.status).toBe('ok')
    expect(mocks.renderFrame).toHaveBeenCalledWith(expect.anything(), 1, expect.objectContaining({ type: 'png' }))
    expect(mocks.getObject).not.toHaveBeenCalled()
    expect(mocks.putObject).not.toHaveBeenCalled()
  })

  it.each([
    [4520, 120, 1200 / 4520],
    [400, 900, 2],
    [200, 200, 3],
  ])('bounds preview density for %i × %i', async (width, height, scale) => {
    const f = frame({ width, height })
    await getImage(f, req({ preview: true, isAuthenticated: authed }))
    expect(mocks.renderFrame).toHaveBeenCalledWith(expect.anything(), scale, expect.anything())
  })

  it('jpg?preview renders card-size and persists the thumb', async () => {
    const f = frame()
    const r = await getImage(f, req({ preview: true }))
    expect(r.status).toBe('ok')
    expect(mocks.renderFrame).toHaveBeenCalledWith(
      expect.anything(),
      1200 / 1280,
      expect.objectContaining({ type: 'jpeg', quality: 85, maxHeight: 1200 }),
    )
    /* the thumb is persisted before the image is answered */
    expect(mocks.putObject).toHaveBeenCalledWith(`thumb/${f.id}.jpg`, expect.anything(), 'image/jpeg')
  })

  it('caches per frame version — one render serves repeat requests, an update re-renders', async () => {
    const f = frame()
    const r = req()
    await getImage(f, r)
    await getImage(f, r)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
    await getImage({ ...f, updatedAt: 2 }, r)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
  })

  it('a change to what the canvas supplies the frame retires the image, though no frame was written', async () => {
    const f = frame({ canvasId: 'restyled' })
    const r = req()
    await getImage(f, r)
    /* the token it names changed value: the frame's updatedAt did not move */
    bumpStyle('restyled', tokenDependency('--ink'))
    await getImage(f, r)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
    await getImage(f, r)
    /* a token it does not name, and another canvas's token of the same name, are not its */
    bumpStyle('restyled', tokenDependency('--brand'))
    bumpStyle('elsewhere', tokenDependency('--ink'))
    await getImage(f, r)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
  })

  it('a burst of requests for one image is one render, whoever asks', async () => {
    const f = frame()
    const burst = await Promise.all(Array.from({ length: 20 }, () => getImage(f, req({ ip: 'burst-ip' }))))
    expect(burst.map(bytes)).toEqual(Array.from({ length: 20 }, () => 'rendered'))
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
  })

  it('a burst for one cold dashboard preview spends one render of the budget', async () => {
    const ip = 'preview-burst-ip'
    const f = frame()
    const burst = await Promise.all(Array.from({ length: 20 }, () => getImage(f, req({ ip, preview: true }))))
    expect(burst.map(bytes)).toEqual(Array.from({ length: 20 }, () => 'rendered'))
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
    /* eleven renders are left of the twelve a minute */
    for (let i = 0; i < 11; i++) expect((await getImage(frame(), req({ ip }))).status).toBe('ok')
    expect((await getImage(frame(), req({ ip }))).status).toBe('rate-limited')
  })

  it('a failed render is not cached — the next request retries', async () => {
    mocks.renderFrame.mockRejectedValueOnce(new Error('chromium died'))
    const f = frame()
    const r = req()
    await expect(getImage(f, r)).rejects.toThrow('chromium died')
    await expect(getImage(f, r)).resolves.toMatchObject({ status: 'ok' })
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
  })

  it('meters anonymous renders per IP but lets authenticated users through', async () => {
    const ip = 'shared-proxy-ip'
    for (let i = 0; i < 12; i++) {
      expect((await getImage(frame(), req({ ip }))).status).toBe('ok')
    }
    expect((await getImage(frame(), req({ ip }))).status).toBe('rate-limited')
    expect((await getImage(frame(), req({ ip, isAuthenticated: authed }))).status).toBe('ok')
  })

  it('serves a stored thumb without consuming render budget', async () => {
    const ip = 'exhausted-ip'
    for (let i = 0; i < 12; i++) await getImage(frame(), req({ ip }))
    mocks.getObject.mockResolvedValue(Buffer.from('stored'))
    const r = await getImage(frame(), req({ ip, preview: true }))
    expect(r.status).toBe('ok')
    expect(bytes(r)).toBe('stored')
  })
})

/** What the agent app's preview card asks `/i/` for: `.jpg?scale=1&quality=90`. */
const card = (over: Partial<Parameters<typeof getImage>[1]> = {}) =>
  req({ ext: 'jpg', scale: 1, quality: 90, reuseStored: false, card: true, ...over })

describe('frameScreenshot', () => {
  it('renders a JPEG once and answers an unchanged frame from the cache', async () => {
    const f = frame({ html: '<p>one</p>' })
    expect((await frameScreenshot(f, 1)).toString()).toBe('rendered')
    expect((await frameScreenshot(f, 1)).toString()).toBe('rendered')
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
    expect(mocks.renderFrame).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.id }),
      1,
      expect.objectContaining({ type: 'jpeg', quality: 90 }),
    )
  })

  it('renders again after an edit, a style change, and at another scale', async () => {
    const f = frame({ canvasId: 'shots', html: '<p>one</p>' })
    await frameScreenshot(f, 1)
    await frameScreenshot({ ...f, updatedAt: 2 }, 1)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
    await frameScreenshot({ ...f, updatedAt: 2 }, 1)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
    bumpStyle('shots', tokenDependency('--ink'))
    await frameScreenshot({ ...f, updatedAt: 2 }, 1)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(3)
    await frameScreenshot({ ...f, updatedAt: 2 }, 2)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(4)
  })

  it('is one render for twenty calls at once', async () => {
    const f = frame({ html: '<p>one</p>' })
    const shots = await Promise.all(Array.from({ length: 20 }, () => frameScreenshot(f, 1)))
    expect(shots.map(String)).toEqual(Array.from({ length: 20 }, () => 'rendered'))
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
  })

  it('does not keep a render that failed', async () => {
    const f = frame({ html: '<p>one</p>' })
    mocks.renderFrame.mockRejectedValueOnce(new Error('chromium crashed'))
    await expect(frameScreenshot(f, 1)).rejects.toThrow('chromium crashed')
    expect((await frameScreenshot(f, 1)).toString()).toBe('rendered')
  })

  it('keeps the top of a tall frame apart from the whole of it', async () => {
    const tall = frame({ height: 9000, html: '<p>one</p>' })
    await frameScreenshot(tall, 1, { maxHeight: 4000 })
    await frameScreenshot(tall, 1)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
    /* a frame the cut does not reach is the same image either way */
    const short = frame({ html: '<p>one</p>' })
    await frameScreenshot(short, 1, { maxHeight: 4000 })
    await frameScreenshot(short, 1)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(3)
  })

  it('is the image the card loads next, and is never metered', async () => {
    const ip = 'chatgpt-card-ip'
    for (let i = 0; i < 12; i++) await getImage(frame(), req({ ip }))
    const f = frame({ html: '<p>one</p>' })
    mocks.renderFrame.mockResolvedValueOnce(Buffer.from('from-the-tool'))
    /* this IP's budget is spent: the tool renders all the same */
    expect((await frameScreenshot(f, 1)).toString()).toBe('from-the-tool')
    const r = await getImage(f, card({ ip }))
    expect(bytes(r)).toBe('from-the-tool')
    expect(mocks.renderFrame).toHaveBeenCalledTimes(13)
    /* per frame version: an edit needs a real render again */
    expect((await getImage({ ...f, updatedAt: 2 }, card({ ip }))).status).toBe('rate-limited')
  })

  it('answers with an image a browser asked for first', async () => {
    const f = frame({ html: '<p>one</p>' })
    await getImage(f, card())
    expect(mocks.renderFrame).toHaveBeenCalledWith(
      expect.anything(),
      1,
      expect.objectContaining({ finishAnimations: true }),
    )
    expect((await frameScreenshot(f, 1)).toString()).toBe('rendered')
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
  })

  it('keeps a download separate from a settled screenshot of the same size', async () => {
    const f = frame()
    await getImage(f, req({ reuseStored: false }))
    await frameScreenshot(f, 1)
    expect(mocks.renderFrame.mock.calls.map((call) => !!call[2].finishAnimations)).toEqual([false, true])
  })
})

describe('getImage, with browsers sent to the bucket for bytes', () => {
  beforeEach(() => mocks.redirectsOn.mockReturnValue(true))
  afterEach(() => vi.useRealTimers())

  it('rests a whole-frame render in the bucket and answers with its key, not its bytes', async () => {
    const f = frame()
    const r = await getImage(f, req({ ext: 'png' }))
    const key = storedAt(r)
    expect(key).toMatch(new RegExp(`^render/${f.id}_[A-Za-z0-9_-]+\\.png$`))
    expect(bytes(r)).toBeUndefined()
    expect(mocks.putObject).toHaveBeenCalledWith(key, Buffer.from('rendered'), 'image/png')
  })

  it('finds the image after five minutes without reading HTML, downloading bytes or spending the render budget', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 14, 12) })
    const f = frame()
    const ip = 'old-image'
    const key = storedAt(await getImage(f, req()))
    vi.advanceTimersByTime(6 * 60_000)
    for (let i = 0; i < 12; i++) await getImage(frame(), req({ ip }))
    mocks.bucketObjectExists.mockClear().mockResolvedValue(true)
    Object.defineProperty(f, 'html', {
      get: () => {
        throw new Error('unloaded')
      },
    })
    const burst = await Promise.all(Array.from({ length: 20 }, () => getImage(f, req({ ip }))))
    expect(burst.map(storedAt)).toEqual(Array(20).fill(key))
    expect(storedAt(await getImage(f, req({ ip })))).toBe(key)
    expect(mocks.bucketObjectExists).toHaveBeenCalledTimes(1)
    expect(mocks.getObject).not.toHaveBeenCalled()
    expect(mocks.renderFrame).toHaveBeenCalledTimes(13)
  })

  it('changes the filename at UTC midnight even inside the five-minute cache', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 14, 23, 59, 59) })
    const f = frame()
    const png = req({ ext: 'png', scale: 2 })
    expect(storedAt(await getImage(f, png))).toBe(`render/${f.id}_1_2x_2026-12-14.png`)
    vi.advanceTimersByTime(1000)
    expect(storedAt(await getImage(f, png))).toBe(`render/${f.id}_1_2x_2026-12-15.png`)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
    expect(mocks.bucketObjectExists).toHaveBeenCalledTimes(2)
  })

  it('uses the same filename for a fractional scale after a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 14, 12) })
    const f = frame()
    const half = req({ scale: 0.5, quality: 87.5 })
    const first = storedAt(await getImage(f, half))
    expect(first).toBe(`render/${f.id}_1_0p5x_q87p5_2026-12-14.jpg`)
    vi.resetModules()
    const fresh = await import('../server/render/previews.ts')
    mocks.bucketObjectExists.mockResolvedValue(true)
    expect(storedAt(await fresh.getImage(f, half))).toBe(first)
    expect(mocks.bucketObjectExists).toHaveBeenLastCalledWith(first)
    expect(mocks.putObject).toHaveBeenCalledTimes(1)
  })

  it('reuses the daily image across shared edits and restarts until midnight or a direct edit', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 14, 23, 59, 59) })
    const f = frame({ canvasId: 'restyled-before-restart' })
    const image = req()
    const original = storedAt(await getImage(f, image))
    bumpStyle(f.canvasId, tokenDependency('--ink'))
    f.rendered = Date.now()
    expect(storedAt(await getImage(f, image))).toBe(original)
    expect(mocks.renderFrame).toHaveBeenCalledOnce()
    expect(mocks.bucketObjectExists).toHaveBeenCalledOnce()

    vi.resetModules()
    const fresh = await import('../server/render/previews.ts')
    mocks.bucketObjectExists.mockImplementation(async (name) => name === original)
    expect(storedAt(await fresh.getImage(f, image))).toBe(original)
    expect(storedAt(await fresh.getImage({ ...f, updatedAt: 2 }, image))).not.toBe(original)
    vi.advanceTimersByTime(1000)
    expect(storedAt(await fresh.getImage(f, image))).not.toBe(original)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(3)
  })

  it('keeps bucket hits for both related and unrelated frames after a shared style edit', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 14, 12) })
    const canvasId = 'restyled-in-bucket'
    const frames = [frame({ canvasId }), frame({ canvasId })]
    const keys = frames.map((f) => `render/${f.id}_1_1x_q90_2026-12-14.jpg`)
    mocks.bucketObjectExists.mockImplementation(async (name) => keys.includes(name))
    const links = () => Promise.all(frames.map(async (f) => storedAt(await getImage(f, req()))))
    expect(await links()).toEqual(keys)
    bumpStyle(canvasId, tokenDependency('--ink'))
    frames[0]!.rendered = Date.now()
    vi.advanceTimersByTime(6 * 60_000)
    expect(await links()).toEqual(keys)
    expect(mocks.bucketObjectExists).toHaveBeenCalledTimes(4)
    expect(mocks.renderFrame).not.toHaveBeenCalled()
    expect(mocks.putObject).not.toHaveBeenCalled()
  })

  it('keeps a fresh download separate when an older public upload finishes last', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 14, 12) })
    const f = frame({ canvasId: 'restyled-during-upload' })
    const bucket = new Map<string, string>()
    mocks.bucketObjectExists.mockImplementation(async (name) => bucket.has(name))
    let finish!: () => void
    const uploading = new Promise<void>((resolve) => {
      finish = resolve
    })
    mocks.putObject.mockImplementation(async (name: string, buf: Buffer) => {
      if (buf.toString() === 'old') await uploading
      bucket.set(name, buf.toString())
    })
    mocks.renderFrame.mockResolvedValueOnce(Buffer.from('old')).mockResolvedValueOnce(Buffer.from('new'))
    bumpStyle(f.canvasId, tokenDependency('--ink'))
    const old = getImage(f, req())
    await vi.waitFor(() => expect(mocks.putObject).toHaveBeenCalledOnce())
    bumpStyle(f.canvasId, tokenDependency('--ink'))
    const current = storedAt(await getImage(f, req({ reuseStored: false })))!
    finish()
    const daily = storedAt(await old)
    expect(daily).not.toBe(current)
    expect(bucket.get(current)).toBe('new')
    expect(storedAt(await getImage(f, req({ reuseStored: false })))).toBe(current)
    vi.advanceTimersByTime(6 * 60_000)
    expect(storedAt(await getImage(f, req()))).toBe(daily)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(12 * 60 * 60_000)
    expect(storedAt(await getImage(f, req()))).toBe(`render/${f.id}_1_1x_q90_2026-12-15.jpg`)
  })

  it('does not pass an older public image to an agent or an explicit download', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 14, 12) })
    const f = frame()
    const key = storedAt(await getImage(f, req()))
    mocks.bucketObjectExists.mockResolvedValue(true)
    vi.advanceTimersByTime(6 * 60_000)
    expect(storedAt(await getImage(f, req()))).toBe(key)
    mocks.renderFrame.mockResolvedValueOnce(Buffer.from('fresh'))
    expect((await frameScreenshot(f, 1)).toString()).toBe('fresh')
    vi.advanceTimersByTime(6 * 60_000)
    mocks.renderFrame.mockResolvedValueOnce(Buffer.from('download'))
    const download = storedAt(await getImage(f, req({ reuseStored: false })))
    expect(download).not.toBe(key)
    expect(mocks.putObject).toHaveBeenLastCalledWith(download, Buffer.from('download'), 'image/jpeg')
    expect(mocks.renderFrame).toHaveBeenCalledTimes(3)
  })

  it('bounds bucket reads when a rate-limited caller repeats a miss or varies the image size', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 14, 12) })
    const ip = 'over-budget'
    for (let i = 0; i < 12; i++) await getImage(frame(), req({ ip, reuseStored: false }))
    const f = frame()
    for (let i = 0; i < 5; i++) expect((await getImage(f, req({ ip }))).status).toBe('rate-limited')
    expect(mocks.bucketObjectExists).toHaveBeenCalledTimes(1)
    for (let i = 1; i <= 210; i++) await getImage(f, req({ ip, scale: 1 + i / 100 }))
    expect(mocks.bucketObjectExists).toHaveBeenCalledTimes(200)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(12)
    vi.advanceTimersByTime(60_000)
    expect((await getImage(f, req({ ip, scale: 4 }))).status).toBe('ok')
    expect(mocks.bucketObjectExists).toHaveBeenCalledTimes(201)
  })

  it.each([0, 6])('retires a capture after a frame edit during the source read (%i minutes later)', async (minutes) => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 14, 12) })
    const f = frame({ canvasId: `style-during-read-${minutes}` })
    vi.mocked(renderSource).mockImplementationOnce(async () => {
      const source = { ...f }
      vi.advanceTimersByTime(10)
      f.updatedAt++
      vi.advanceTimersByTime(10)
      return source
    })
    expect(bytes(await getImage(f, req()))).toBe('rendered')
    expect(mocks.putObject).not.toHaveBeenCalled()
    vi.advanceTimersByTime(minutes * 60_000)
    expect(storedAt(await getImage(f, req()))).toBeDefined()
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
  })

  it('keeps per-frame style checks for downloads even while the public file is reusable', async () => {
    const f = frame({ canvasId: 'fresh-download' })
    const download = req({ reuseStored: false })
    const first = storedAt(await getImage(f, download))
    bumpStyle(f.canvasId, tokenDependency('--other'))
    expect(storedAt(await getImage(f, download))).toBe(first)
    bumpStyle(f.canvasId, tokenDependency('--ink'))
    expect(storedAt(await getImage(f, download))).not.toBe(first)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
    expect(mocks.bucketObjectExists).not.toHaveBeenCalled()
  })

  it('shares a failed lookup and falls back to one render', async () => {
    const f = frame()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.bucketObjectExists.mockRejectedValue(new Error('HEAD unavailable'))
    const burst = await Promise.all(Array.from({ length: 20 }, () => getImage(f, req())))
    expect(mocks.bucketObjectExists).toHaveBeenCalledTimes(1)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
    expect(new Set(burst.map(storedAt)).size).toBe(1)
    log.mockRestore()
  })

  it('checks the frame version again when the lookup finishes', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 14, 12) })
    const f = frame()
    const key = storedAt(await getImage(f, req()))
    vi.advanceTimersByTime(6 * 60_000)
    mocks.bucketObjectExists.mockImplementationOnce(async () => {
      f.updatedAt++
      return true
    })
    expect(storedAt(await getImage(f, req()))).not.toBe(key)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
  })

  it('renders and stores once for a burst of the same image, and again when the frame changes', async () => {
    const f = frame()
    const burst = await Promise.all(Array.from({ length: 20 }, () => getImage(f, req({ isAuthenticated: authed }))))
    expect(new Set(burst.map(storedAt)).size).toBe(1)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
    expect(mocks.putObject).toHaveBeenCalledTimes(1)

    /* the frame's next version is an object of its own, so an older upload landing late cannot
       replace the bytes a newer cache entry answers with */
    const next = await getImage({ ...f, updatedAt: 2 }, req())
    expect(storedAt(next)).toMatch(new RegExp(`^render/${f.id}_`))
    expect(storedAt(next)).not.toBe(storedAt(burst[0]!))
    expect(mocks.putObject).toHaveBeenCalledTimes(2)
  })

  it('gives each format, scale and quality an object of its own', async () => {
    const f = frame()
    const keys = [
      storedAt(await getImage(f, req({ ext: 'png' }))),
      storedAt(await getImage(f, req({ ext: 'png', scale: 2 }))),
      storedAt(await getImage(f, req({ ext: 'jpg', quality: 90 }))),
      storedAt(await getImage(f, req({ ext: 'jpg', quality: 60 }))),
    ]
    expect(new Set(keys).size).toBe(4)
    expect(mocks.putObject).toHaveBeenLastCalledWith(keys[3], expect.anything(), 'image/jpeg')
  })

  it("keeps a layer's cut-out and a dashboard preview out of render/", async () => {
    expect(bytes(await getImage(frame(), req({ ext: 'png', layer: '[data-doop-id="a"]' })))).toBe('rendered')
    expect(mocks.putObject).not.toHaveBeenCalled()
    const preview = await getImage(frame(), req({ preview: true }))
    expect(bytes(preview)).toBe('rendered')
    expect(mocks.putObject).toHaveBeenCalledWith(expect.stringMatching(/^thumb\//), expect.anything(), 'image/jpeg')
    expect(mocks.bucketObjectExists).not.toHaveBeenCalled()
  })

  it('serves the render from memory when the bucket will not take it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.putObject.mockRejectedValue(new Error('bucket down'))
    expect(bytes(await getImage(frame(), req({ ext: 'png' })))).toBe('rendered')
  })

  it("keeps an agent's screenshot here: its card is served from this origin", async () => {
    const f = frame({ html: '<p>one</p>' })
    await frameScreenshot(f, 1)
    expect(bytes(await getImage(f, card()))).toBe('rendered')
    expect(mocks.putObject).not.toHaveBeenCalled()
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
  })

  it('replaces an image whose object is gone from the bucket with one render, kept here', async () => {
    const f = frame({ html: '<p>one</p>' })
    expect(storedAt(await getImage(f, card()))).toBeDefined()
    mocks.getObject.mockResolvedValue(null)
    mocks.renderFrame.mockResolvedValue(Buffer.from('again'))
    const shots = await Promise.all(Array.from({ length: 20 }, () => frameScreenshot(f, 1)))
    expect(shots.map(String)).toEqual(Array.from({ length: 20 }, () => 'again'))
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
    /* the card and the next screenshot get those bytes, with no render and nothing new in the bucket */
    expect(bytes(await getImage(f, card()))).toBe('again')
    expect((await frameScreenshot(f, 1)).toString()).toBe('again')
    expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
    expect(mocks.putObject).toHaveBeenCalledTimes(1)
  })

  it('reads an image a browser put in the bucket back for an agent', async () => {
    const f = frame({ html: '<p>one</p>' })
    const key = storedAt(await getImage(f, card()))
    mocks.getObject.mockResolvedValue(Buffer.from('from-the-bucket'))
    expect((await frameScreenshot(f, 1)).toString()).toBe('from-the-bucket')
    expect(mocks.getObject).toHaveBeenCalledWith(key)
    expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
  })
})
