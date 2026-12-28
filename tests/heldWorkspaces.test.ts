import { expect, it, vi } from 'vitest'
import { DEFAULT_FRAME_STATUSES, type FrameStatus } from '../shared/frameStatuses.ts'

/* each read of a workspace's statuses, answered by the test */
const reads: ((statuses: FrameStatus[]) => void)[] = []

vi.mock('../server/workspaces/accessReads.ts', async (original) => ({
  ...(await original<object>()),
  /* never current: access changes all the time here */
  readWorkspaceFolders: async () => ({ folders: new Map(), current: () => false }),
}))
vi.mock('../server/workspaces/workspaces.ts', () => ({
  getWorkspace: async () => ({ frameStatuses: await new Promise<FrameStatus[]>((resolve) => reads.push(resolve)) }),
}))

const { heldWorkspace, holdWorkspace, workspacesInUse } = await import('../server/canvas/heldWorkspaces.ts')

const named = (name: string) => DEFAULT_FRAME_STATUSES.map((status) => ({ ...status, name }))

it('keeps what was read last, whichever read is answered last', async () => {
  const slow = holdWorkspace('ws-1')
  const later = holdWorkspace('ws-1')
  expect(reads).toHaveLength(2)

  reads[1]!(named('New'))
  await later
  expect(heldWorkspace('ws-1')?.frameStatuses).toEqual(named('New'))
  reads[0]!(named('Old'))
  await slow
  expect(heldWorkspace('ws-1')?.frameStatuses).toEqual(named('New'))
})

it('keeps a workspace that was just read for a canvas on its way into it, and lets it go later', async () => {
  const read = holdWorkspace('ws-2')
  reads.at(-1)!(named('Ours'))
  await read
  workspacesInUse.evict()
  expect(heldWorkspace('ws-2')?.frameStatuses).toEqual(named('Ours'))
  workspacesInUse.evict()
  expect(heldWorkspace('ws-2')).toBeUndefined()
})
