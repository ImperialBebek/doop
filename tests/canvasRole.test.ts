import { describe, expect, it, vi } from 'vitest'
import type { Canvas } from '../shared/types.ts'
import type { CanvasAccess, PersonAccess } from '../server/workspaces/accessReads.ts'

/* The access matrix behind every canvas gate (REST, the WS room, MCP): who
 * reads, who comments, who edits and who approves. What the gate reads from
 * the database (server/workspaces/accessReads.ts) is built from this world instead, so
 * the matrix needs no database. */
const world = vi.hoisted(() => ({
  /* who is in each workspace ('admin' is its admin); 'ws-locked' has switched link sharing off */
  members: { 'ws-1': ['owner', 'teammate', 'admin', 'approver', 'viewer'], 'ws-locked': ['owner'] } as Record<
    string,
    string[]
  >,
  approvals: 'editors' as 'editors' | 'approvers',
  folders: new Map<string, { id: string; workspaceId: string; parentId: string | null; access: string }>(),
  /* folder id -> user id -> role */
  grants: new Map<string, Record<string, string>>(),
  /* the canvases the tests made, as their rows would hold them */
  canvases: new Map<string, unknown>(),
}))
vi.mock('../server/workspaces/accessReads.ts', () => {
  const person = (userId: string): PersonAccess => {
    const workspaces = new Map<string, 'admin' | 'member'>()
    for (const [id, people] of Object.entries(world.members))
      if (people.includes(userId)) workspaces.set(id, userId === 'admin' ? 'admin' : 'member')
    const folders = new Map(
      [...world.folders.values()]
        .filter((f) => workspaces.has(f.workspaceId))
        .map((f) => [f.id, f as PersonAccess['folders'] extends Map<string, infer F> ? F : never]),
    )
    const grants = new Map<string, never>()
    for (const [folderId, byUser] of world.grants)
      if (folders.has(folderId) && byUser[userId]) grants.set(folderId, byUser[userId] as never)
    return { userId, workspaces, folders, grants }
  }
  const row = (c: Canvas): CanvasAccess => {
    const workspaceId = c.workspaceId && world.members[c.workspaceId] ? c.workspaceId : undefined
    return {
      id: c.id,
      ...(c.ownerId ? { ownerId: c.ownerId } : {}),
      linkAccess: (['view', 'comment', 'edit'] as const).find((level) => level === c.linkAccess) ?? 'none',
      ...(workspaceId ? { workspaceId } : {}),
      ...(workspaceId && c.folderId ? { folderId: c.folderId } : {}),
      invites: new Map((c.memberIds ?? []).map((id) => [id, c.memberRoles?.[id] ?? 'edit'])),
      linkSharing: c.workspaceId === 'ws-locked' ? 'off' : 'allowed',
      approvals: world.approvals,
    }
  }
  return {
    personAccess: async (userId: string) => person(userId),
    accessOn: async (userId: string, id: string) => [
      person(userId),
      world.canvases.has(id) ? row(world.canvases.get(id) as Canvas) : undefined,
    ],
    readPeopleAccess: async (ids: string[]) => new Map(ids.map((id) => [id, person(id)])),
    readCanvasesAccess: async (ids: string[]) =>
      new Map(ids.flatMap((id) => (world.canvases.has(id) ? [[id, row(world.canvases.get(id) as Canvas)]] : []))),
  }
})

const {
  canAccessCanvas,
  canApproveCanvas,
  canCommentCanvas,
  canEditCanvas,
  canManageCanvas,
  canvasRole,
  canvasesAllowing,
  canvasesHeld,
  guestCanvasRole,
  hasDurableCanvasAccess,
  roomMessageNeeds,
} = await import('../server/workspaces/access.ts')
const { roleAllows, storedLinkAccess, toLinkAccess } = await import('../shared/canvasRole.ts')
const { store } = await import('../server/canvas/store.ts')

let made = 0
function canvas(overrides: Partial<Canvas> = {}): Canvas {
  const c: Canvas = {
    id: `c${++made}`,
    name: 'Matrix',
    ownerId: 'owner',
    memberIds: ['member'],
    workspaceId: 'ws-1',
    createdAt: 0,
    updatedAt: 0,
    frames: [],
    ...overrides,
  }
  world.canvases.set(c.id, c)
  return c
}

describe('canvasRole', () => {
  it.each([
    [undefined, 'none'],
    ['none', 'none'],
    ['view', 'view'],
    ['comment', 'comment'],
    ['edit', 'edit'],
  ] as const)('a stranger on a %s link gets %s', async (link, expected) => {
    const c = canvas({ linkAccess: link })
    expect(await canvasRole('stranger', c)).toBe(expected === 'none' ? null : expected)
  })

  it.each(['owner', 'member', 'teammate'])('%s edits whatever the link says', async (user) => {
    for (const link of [undefined, 'none', 'view', 'comment', 'edit'] as const) {
      expect(await canvasRole(user, canvas({ linkAccess: link }))).toBe('edit')
    }
  })

  it('reads an unknown stored value as private', async () => {
    const c = canvas({ linkAccess: 'admin' as unknown as Canvas['linkAccess'] })
    expect(await canvasRole('stranger', c)).toBeNull()
  })

  it('gives signed-out callers nothing, even on an edit link', async () => {
    expect(await canvasRole(undefined, canvas({ linkAccess: 'edit' }))).toBeNull()
  })

  it.each(['view', 'comment', 'edit'] as const)(
    'closes a %s link in a workspace that switched link sharing off',
    async (link) => {
      const c = canvas({ linkAccess: link, workspaceId: 'ws-locked' })
      expect(await canvasRole('stranger', c)).toBeNull()
      expect(await guestCanvasRole(c)).toBeNull()
      expect(await canvasRole('owner', c)).toBe('edit')
      expect(await canvasRole('member', c)).toBe('edit')
    },
  )

  it('decides several canvases from their rows alone, none of them held in memory', async () => {
    const locked = canvas({ linkAccess: 'edit', workspaceId: 'ws-locked' })
    const open = canvas({ linkAccess: 'view' })
    const ids = [locked.id, open.id, 'no-such-canvas']
    expect(store.canvasIfLoaded(open.id)).toBeUndefined()
    expect(await canvasesAllowing('stranger', ids)).toEqual(new Set([open.id]))
    expect(await canvasesAllowing('stranger', ids, 'edit')).toEqual(new Set())
    /* a share link is never held for good */
    expect(await canvasesHeld('stranger', ids, 'view')).toEqual(new Set())
    expect(await canvasesHeld('owner', ids)).toEqual(new Set([locked.id, open.id]))
    expect(await canvasesAllowing(undefined, ids)).toEqual(new Set())
  })

  it('keeps ownerless legacy canvases open so they can be claimed', async () => {
    expect(await canvasRole(undefined, canvas({ ownerId: undefined }))).toBe('edit')
  })
})

describe('folders, invites and approvers', () => {
  world.folders.set('board', { id: 'board', workspaceId: 'ws-1', parentId: null, access: 'none' })
  world.folders.set('board-q3', { id: 'board-q3', workspaceId: 'ws-1', parentId: 'board', access: 'edit' })
  world.folders.set('marketing', { id: 'marketing', workspaceId: 'ws-1', parentId: null, access: 'view' })
  world.grants.set('board', { viewer: 'view' })
  world.grants.set('marketing', { approver: 'approve', viewer: 'edit' })

  it('a private folder shows its canvases to the people it is shared with and to admins only', async () => {
    const deck = canvas({ folderId: 'board', memberIds: [] })
    expect(await canvasRole('teammate', deck)).toBeNull()
    expect(await canvasRole('viewer', deck)).toBe('view')
    expect(await canvasRole('admin', deck)).toBe('edit')
    /* having made it grants nothing inside a workspace */
    expect(await canvasRole('owner', deck)).toBeNull()
    expect(await canManageCanvas('owner', deck)).toBe(false)
    expect(await canManageCanvas('admin', deck)).toBe(true)
  })

  it('a subfolder follows its top-level folder, whatever it stores', async () => {
    const deck = canvas({ folderId: 'board-q3', memberIds: [] })
    expect(await canvasRole('teammate', deck)).toBeNull()
    expect(await canvasRole('viewer', deck)).toBe('view')
  })

  it('an open folder gives everyone its level, and its grants more', async () => {
    const ebook = canvas({ folderId: 'marketing', memberIds: [] })
    expect(await canvasRole('teammate', ebook)).toBe('view')
    expect(await canvasRole('viewer', ebook)).toBe('edit')
    expect(await canvasRole('approver', ebook)).toBe('edit')
  })

  it('a folder that is gone gives members nothing', async () => {
    const lost = canvas({ folderId: 'deleted', memberIds: [] })
    expect(await canvasRole('teammate', lost)).toBeNull()
    expect(await canvasRole('admin', lost)).toBe('edit')
  })

  it('an invite carries its own role, and the highest grant wins', async () => {
    const invited = canvas({ folderId: 'board', memberIds: ['teammate'], memberRoles: { teammate: 'comment' } })
    expect(await canvasRole('teammate', invited)).toBe('comment')
    expect(await canvasRole('teammate', canvas({ workspaceId: undefined, memberRoles: { member: 'view' } }))).toBe(null)
    expect(await canvasRole('member', canvas({ workspaceId: undefined, memberRoles: { member: 'view' } }))).toBe('view')
    expect(await canvasRole('teammate', canvas({ folderId: 'marketing', memberIds: ['teammate'] }))).toBe('edit')
  })

  it('someone who left the workspace keeps only what an invite or link gives them', async () => {
    const made = canvas({ ownerId: 'leaver', memberIds: [] })
    expect(await canvasRole('leaver', made)).toBeNull()
    expect(await hasDurableCanvasAccess('leaver', made, 'view')).toBe(false)
  })

  it('approvers only: editors edit but only approvers and admins approve', async () => {
    const ebook = canvas({ folderId: 'marketing', memberIds: [], linkAccess: 'edit' })
    const loose = canvas({ memberIds: [] })
    expect(await canApproveCanvas('viewer', ebook)).toBe(true)
    world.approvals = 'approvers'
    try {
      expect(await canEditCanvas('viewer', ebook)).toBe(true)
      expect(await canApproveCanvas('viewer', ebook)).toBe(false)
      expect(await canApproveCanvas('approver', ebook)).toBe(true)
      expect(await canApproveCanvas('admin', ebook)).toBe(true)
      expect(await canApproveCanvas('stranger', ebook)).toBe(false) // an edit link
      expect(await canApproveCanvas('teammate', loose)).toBe(false) // the top level: admins only
      expect(await canApproveCanvas('admin', loose)).toBe(true)
      expect(await canApproveCanvas('teammate', ebook)).toBe(false) // views it
    } finally {
      world.approvals = 'editors'
    }
  })
})

describe('the read / comment / edit gates', () => {
  const table = [
    ['view', true, false, false],
    ['comment', true, true, false],
    ['edit', true, true, true],
    ['none', false, false, false],
  ] as const

  it.each(table)('a %s link: read %s, comment %s, edit %s', async (link, read, comment, edit) => {
    const c = canvas({ linkAccess: link === 'none' ? undefined : link })
    expect(await canAccessCanvas('stranger', c)).toBe(read)
    expect(await canCommentCanvas('stranger', c)).toBe(comment)
    expect(await canEditCanvas('stranger', c)).toBe(edit)
  })

  it('never counts a share link, at any level, as durable access', async () => {
    for (const link of ['view', 'comment', 'edit'] as const) {
      expect(await hasDurableCanvasAccess('stranger', canvas({ linkAccess: link }))).toBe(false)
    }
    expect(await hasDurableCanvasAccess('teammate', canvas())).toBe(true)
  })
})

describe('room messages', () => {
  it('lets every reader share cursors and viewports but keeps frame edits to editors', async () => {
    expect(roomMessageNeeds({ type: 'cursor', x: 1, y: 2 })).toBe('view')
    expect(roomMessageNeeds({ type: 'viewport', viewport: { x: 0, y: 0, zoom: 1, width: 1, height: 1 } })).toBe('view')
    expect(roomMessageNeeds({ type: 'editing', frameId: 'f1' })).toBe('edit')
    expect(roomMessageNeeds({ type: 'typing', frameId: 'f1' })).toBe('edit')
    expect(roomMessageNeeds({ type: 'frame:drag', frameId: 'f1', x: 0, y: 0, width: 1, height: 1 })).toBe('edit')
  })

  it('treats a message type it does not know as an edit', async () => {
    expect(roomMessageNeeds({ type: 'frame:delete' } as never)).toBe('edit')
  })
})

describe('link access values', () => {
  it('ranks roles view < comment < edit', async () => {
    expect(roleAllows('edit', 'comment')).toBe(true)
    expect(roleAllows('comment', 'comment')).toBe(true)
    expect(roleAllows('comment', 'edit')).toBe(false)
    expect(roleAllows('view', 'comment')).toBe(false)
    expect(roleAllows(null, 'view')).toBe(false)
  })

  it('stores private as unset and reads legacy values back', async () => {
    expect(storedLinkAccess('none')).toBeUndefined()
    expect(storedLinkAccess(null)).toBeUndefined()
    expect(storedLinkAccess('edit')).toBe('edit')
    expect(storedLinkAccess('view')).toBe('view')
    expect(toLinkAccess('bogus')).toBe('none')
  })
})
