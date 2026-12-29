import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import { addFont, deleteFont, fontsForCanvas, listFonts } from '../server/assets/fonts.ts'
import { dropLibraries, holdLibrary, removeFace } from '../server/assets/fontLibrary.ts'
import { woff2 } from './fontFiles.ts'

/** Uploads that race each other, a deletion of their workspace, or a canvas being opened. Storing a file takes a while
 *  here, as it does in production. */

const membership = { member: true }
vi.mock('../server/workspaces/workspaceMembers.ts', () => ({ isWorkspaceMember: async () => membership.member }))
vi.mock('../server/assets/assets.ts', () => ({
  storeAsset: async (buf: Buffer, type: { mime: string; ext: string }) => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    return { id: `asset${Math.random().toString(36).slice(2, 10)}`, mime: type.mime, ext: type.ext, size: buf.length }
  },
}))
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

const user = { id: 'u1', name: 'U' }
const personal = { personal: true } as const
const families = (canvas: Parameters<typeof fontsForCanvas>[0]) => fontsForCanvas(canvas).map((font) => font.family)

beforeEach(async () => {
  membership.member = true
  await db.delete(t.fonts)
  await db.delete(t.workspaces)
  await db.insert(t.workspaces).values({ id: 'ws1', name: 'W', ownerId: 'u1', createdAt: 1, updatedAt: 1 })
})

describe('uploads', () => {
  it('keeps one entry per face when the same face is uploaded concurrently', async () => {
    const face = () => woff2({ family: 'Race Mono', weight: 500 })
    await Promise.all(['a.woff2', 'b.woff2', 'c.woff2'].map((name) => addFont(personal, user, face(), name)))
    expect((await listFonts(personal, user.id)).map((font) => font.fileName)).toEqual(['c.woff2'])
  })

  it('leaves no row behind when the workspace is deleted mid-upload, and refuses later uploads', async () => {
    const scope = { workspaceId: 'ws1' }
    const inFlight = addFont(scope, user, woff2({ family: 'Gone Sans' }), 'a.woff2')
    await db.delete(t.workspaces).where(eq(t.workspaces.id, 'ws1'))
    await expect(inFlight).rejects.toThrow()
    membership.member = false
    await expect(addFont(scope, user, woff2({ family: 'Late Sans' }), 'b.woff2')).rejects.toThrow(/no longer exists/)
    expect(await listFonts(scope, user.id)).toEqual([])
  })
})

describe('the fonts an open canvas designs with', () => {
  it('follow a change of the library before the change is answered', async () => {
    const canvas = { ownerId: 'reader' }
    await holdLibrary(canvas)
    expect(families(canvas)).toEqual([])
    const font = await addFont(personal, { id: 'reader', name: 'R' }, woff2({ family: 'New Sans' }), 'a.woff2')
    expect(families(canvas)).toEqual(['New Sans'])
    await deleteFont(font.id, 'reader')
    expect(families(canvas)).toEqual([])
  })

  it('follow a stored change without asking Postgres again, which could fail', async () => {
    const canvas = { ownerId: 'remover' }
    const font = await addFont(personal, { id: 'remover', name: 'R' }, woff2({ family: 'Old Sans' }), 'a.woff2')
    await holdLibrary(canvas)
    const reads = vi.spyOn(db, 'select').mockImplementation(() => {
      throw new Error('Postgres is away')
    })
    try {
      await removeFace(font.id, canvas)
      expect(families(canvas)).toEqual([])
    } finally {
      reads.mockRestore()
    }
  })

  it('have a font stored while they were being read', async () => {
    const canvas = { ownerId: 'opener' }
    const upload = addFont(personal, { id: 'opener', name: 'O' }, woff2({ family: 'Just In' }), 'a.woff2')
    const opened = holdLibrary(canvas)
    await Promise.all([upload, opened])
    expect(families(canvas)).toEqual(['Just In'])
  })

  it('are the workspace’s on its canvases and the owner’s on personal ones, and are let go', async () => {
    await addFont({ workspaceId: 'ws1' }, user, woff2({ family: 'Team Sans' }), 'a.woff2')
    await addFont(personal, user, woff2({ family: 'My Sans' }), 'b.woff2')
    const [shared, own] = [{ workspaceId: 'ws1', ownerId: 'u1' }, { ownerId: 'u1' }]
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await Promise.all([holdLibrary({ workspaceId: 'ws1' }), holdLibrary({ ownerId: 'u1' })])
      expect([families(shared), families(own)]).toEqual([['Team Sans'], ['My Sans']])
      dropLibraries(() => true)
      expect(families(shared)).toEqual(['Team Sans'])
      vi.advanceTimersByTime(10_000)
      dropLibraries((library) => 'workspaceId' in library)
      expect([families(shared), families(own)]).toEqual([[], ['My Sans']])
    } finally {
      vi.useRealTimers()
    }
  })
})
