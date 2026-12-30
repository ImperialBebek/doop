import type { ClientCanvas } from '../shared/types'
import { expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'

it('persists a complete canvas duplicate across a server restart', async () => {
  let server: Server = await startServer()
  try {
    const owner = new Client(server)
    await owner.signUp('duplicate@test.dev', 'Duplicate Owner')

    const source = await (await owner.post('/api/canvases', { name: 'Persistent design' })).json()
    const sourceFrame = await (await owner.post(`/api/canvases/${source.id}/frames`, { name: 'Image frame' })).json()
    // An older installation may still have snapshots. They stay in storage only.
    await server.sql(`INSERT INTO memory_references
      (id, canvas_id, frame_id, title, html, width, height, pinned_by, pinned_at)
      VALUES ('legacy-pin', '${source.id}', '${sourceFrame.id}', 'Private draft', '<h1>Private draft</h1>', 40, 30, 'Owner', 1)`)
    expect((await owner.post(`/api/canvases/${source.id}/references`, { frameId: sourceFrame.id })).status).toBe(404)

    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const upload = await owner.req(`/api/canvases/${source.id}/assets`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: png,
    })
    const asset = await upload.json()
    expect(upload.status, JSON.stringify(asset)).toBe(200)
    expect(
      (
        await owner.patch(`/api/frames/${sourceFrame.id}`, {
          html: `<img src="${asset.url}" alt="persistent duplicate">`,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await owner.req(`/api/canvases/${source.id}/guidelines/brand`, {
          method: 'PUT',
          body: JSON.stringify({ markdown: 'Use the brand blue.', title: 'Brand' }),
        })
      ).status,
    ).toBe(200)
    const publish = await owner.req(`/api/canvases/${source.id}/publish`, {
      method: 'PUT',
      body: JSON.stringify({ category: 'app' }),
    })
    expect(publish.status).toBe(200)
    const galleryResponse = await owner.post(`/api/community/${source.id}/copy`)
    const galleryCopy = await galleryResponse.json()
    expect(galleryResponse.status, JSON.stringify(galleryCopy)).toBe(200)
    expect(galleryCopy.references).toBeUndefined()

    const duplicateResponse = await owner.post(`/api/canvases/${source.id}/duplicate`)
    const duplicate = await duplicateResponse.json()
    expect(duplicateResponse.status, JSON.stringify(duplicate)).toBe(200)
    expect(duplicate.references).toBeUndefined()

    const dataDir = server.dataDir
    await server.stop({ keepData: true })
    server = await startServer({}, dataDir)

    const signedIn = new Client(server)
    expect(
      (
        await signedIn.post('/api/auth/sign-in/email', {
          email: 'duplicate@test.dev',
          password: 'password12345',
        })
      ).status,
    ).toBe(200)
    const response = await signedIn.get(`/api/canvases/${duplicate.id}`)
    const restored: ClientCanvas = await response.json()
    expect(response.status, JSON.stringify(restored)).toBe(200)
    expect(restored.linkAccess).toBeUndefined()
    expect(restored.memberIds).toBeUndefined()
    expect(restored.frames).toHaveLength(1)
    expect(restored.frames[0]!.id).not.toBe(sourceFrame.id)
    expect(restored.guidelines).toMatchObject([{ name: 'brand', markdown: 'Use the brand blue.', title: 'Brand' }])
    expect(restored).not.toHaveProperty('references')
    const restoredGallery = await (await signedIn.get(`/api/canvases/${galleryCopy.id}`)).json()
    expect(restoredGallery.id).toBe(galleryCopy.id)
    expect(restoredGallery.references).toBeUndefined()
    const original = await signedIn.get(`/api/canvases/${source.id}`)
    expect(original.status).toBe(200)
    expect((await original.json()).references).toBeUndefined()
    const snapshots = () => server.sql('SELECT canvas_id, html FROM memory_references')
    expect(await snapshots()).toEqual([{ canvas_id: source.id, html: '<h1>Private draft</h1>' }])
    expect((await signedIn.req(`/api/canvases/${source.id}`, { method: 'DELETE' })).status).toBe(200)
    await server.settleWrites()
    expect(await snapshots()).toEqual([])

    const assetPath = new URL(restored.frames[0]!.html.match(/src="([^"]+)"/)![1]!).pathname
    const copiedAsset = await fetch(`${server.base}${assetPath}`)
    expect(copiedAsset.status).toBe(200)
    expect(copiedAsset.headers.get('content-type')).toBe('image/png')
  } finally {
    await server.stop()
  }
}, 70_000)
