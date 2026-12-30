import { beforeEach, expect, it, vi } from 'vitest'

const rig = vi.hoisted(() => ({
  onlyTheirs: [] as string[],
  invitedTo: [] as string[],
  workspaces: new Map<string, Set<string>>(),
  dbDeletes: 0,
  deleteCanvas: vi.fn(),
  deleteRow: vi.fn(async () => ({ onActor: false })),
}))
vi.mock('../server/db/persist.ts', async () =>
  (await import('./support/persistStandIn.ts')).persistStandIn({
    deleteCanvas: rig.deleteCanvas,
    readCanvasesOnlyFor: async () => rig.onlyTheirs,
    deleteCanvasRowOnlyFor: rig.deleteRow,
    deleteMemberships: async () => rig.invitedTo,
  }),
)
vi.mock('../server/db/index.ts', () => ({
  db: {
    delete: () => ({
      where: async () => {
        rig.dbDeletes += 1
      },
    }),
  },
}))
vi.mock('../server/workspaces/workspaceMembers.ts', () => ({
  workspaceRolesOf: async (userId: string) =>
    new Map([...rig.workspaces].filter(([, m]) => m.has(userId)).map(([id]) => [id, 'member'])),
  removeMember: async (workspaceId: string, userId: string) => rig.workspaces.get(workspaceId)?.delete(userId) ?? false,
}))
vi.mock('../server/integrations/slack/jobs.ts', () => ({ disconnectAgent: vi.fn() }))
vi.mock('../server/integrations/linear/jobs.ts', () => ({ disconnectAgent: vi.fn() }))
vi.mock('../server/integrations/automations.ts', () => ({ deleteAutomationsOf: vi.fn() }))
import { addMember } from '../server/canvas/canvasSharing.ts'
import { store } from '../server/canvas/store.ts'
import { purgeUserData } from '../server/accounts/accountDeletion.ts'
import { disconnectAgent as disconnectSlack } from '../server/integrations/slack/jobs.ts'
import { disconnectAgent as disconnectLinear } from '../server/integrations/linear/jobs.ts'

beforeEach(() => {
  for (const canvas of [...store.canvases.values()]) store.deleteCanvas(canvas.id)
  rig.onlyTheirs = []
  rig.invitedTo = []
  rig.workspaces.clear()
  rig.dbDeletes = 0
  vi.clearAllMocks()
})

/* which canvases is Postgres's answer (tests/accessFromDatabase.server.test.ts): here, memory follows it */
it('deletes the canvases nobody else can reach, and takes the user off the rest', async () => {
  const mine = store.createCanvas('Private board', 'alice')
  const shared = store.createCanvas('Shared board', 'alice')
  await addMember(shared.id, 'bob', 'alice')
  const inWorkspace = store.createCanvas('Team board', 'alice', 'ws1')
  const theirs = store.createCanvas("Bob's board", 'bob')
  await addMember(theirs.id, 'alice', 'bob')
  rig.workspaces.set('ws1', new Set(['alice', 'bob']))
  rig.onlyTheirs = [mine.id]
  rig.invitedTo = [theirs.id]

  const result = await purgeUserData('alice')

  expect(result.deletedCanvases).toBe(1)
  expect(store.getCanvas(mine.id)).toBeUndefined()
  expect(store.getCanvas(shared.id)).toBeDefined()
  expect(store.getCanvas(inWorkspace.id)).toBeDefined()
  expect(store.getCanvas(theirs.id)?.memberIds ?? []).not.toContain('alice')
  expect(rig.workspaces.get('ws1')?.has('alice')).toBe(false)
  expect(rig.workspaces.get('ws1')?.has('bob')).toBe(true)
  // the person's own custom agents and their changes to the built-in ones, their own skills
  expect(rig.dbDeletes).toBe(3)
})

it('disconnects the Slack and Linear agents, so no installation outlives its installer', async () => {
  await purgeUserData('alice')
  expect(disconnectSlack).toHaveBeenCalledWith('alice')
  expect(disconnectLinear).toHaveBeenCalledWith('alice')
})

it('uses the database location to remove the actor of a canvas this server never loaded', async () => {
  rig.onlyTheirs = ['elsewhere']
  rig.deleteRow.mockResolvedValueOnce({ onActor: true })
  await purgeUserData('alice')
  expect(rig.deleteCanvas).toHaveBeenCalledExactlyOnceWith('elsewhere', true)
})
