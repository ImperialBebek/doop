import { expectText } from './support/expectText.ts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { filedVersions } from './support/persistStandIn.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { execTool, newRunState } = await import('../server/agents/resident.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')

const agent = () => actions.resolveActor({ name: roleName(DEFAULT_ROLE_ID), kind: 'agent' })
const person = () => actions.resolveActor({ name: 'Vera', kind: 'user' })
const call = (name: string, input: unknown) => ({ type: 'tool_use' as const, id: 't1', name, input })

const BEFORE = '<!doctype html><html><body><h1>Alpha</h1><p>the design the person made</p></body></html>'
const AFTER =
  '<!doctype html><html><body><main><h2>Beta</h2><section>the agent’s redesign, nothing alike</section></main></body></html>'

let canvasId: string
let frameId: string

interface Listed {
  frame: { id: string; name: string }
  versions: { id: string; savedBy: string; savedByKind?: string; width: number; height: number; htmlBytes: number }[]
}

async function listVersions(): Promise<Listed> {
  const result = await execTool(call('list_frame_versions', { frame_id: frameId }), canvasId, agent(), newRunState())
  expect(result.is_error).toBeUndefined()
  return JSON.parse(expectText(result.content)) as Listed
}

beforeEach(async () => {
  filedVersions.length = 0
  actions.wire(
    () => {},
    () => {},
  )
  canvasId = store.createCanvas('versions', 'vera').id
  frameId = actions.createFrame(canvasId, { name: 'Home', width: 390, height: 844, html: BEFORE }, person())!.id
  /* the agent's redesign, at another size: what it replaced is filed */
  const redesign = await execTool(
    call('set_frame_html', { frame_id: frameId, html: AFTER, version: String(store.getFrame(frameId)!.updatedAt) }),
    canvasId,
    agent(),
    newRunState(),
  )
  expect(redesign.is_error).toBeUndefined()
  await execTool(call('update_frame', { frame_id: frameId, width: 1280 }), canvasId, agent(), newRunState())
})

describe('the Doop Agent goes back to an earlier version of a frame', () => {
  it('lists the design its redesign replaced, by whom, without the HTML', async () => {
    const listed = await listVersions()
    expect(listed.frame).toMatchObject({ id: frameId, name: 'Home' })
    expect(listed.versions).toHaveLength(1)
    expect(listed.versions[0]).toMatchObject({ savedBy: 'Vera', savedByKind: 'user', width: 390, height: 844 })
    expect(listed.versions[0]!.htmlBytes).toBe(BEFORE.length)
    expect(listed.versions[0]).not.toHaveProperty('html')
  })

  it('restores the HTML and size, and files the redesign so the restore can be undone', async () => {
    const [original] = (await listVersions()).versions
    const runState = newRunState()
    const result = await execTool(
      call('restore_frame_version', { frame_id: frameId, version_id: original!.id }),
      canvasId,
      agent(),
      runState,
    )
    expect(result.is_error).toBeUndefined()
    expect(result.content).toContain('can be undone')

    const frame = store.getFrame(frameId)!
    expect(frame.html).toContain('<h1>Alpha</h1>')
    expect(frame.html).not.toContain('Beta')
    expect([frame.width, frame.height]).toEqual([390, 844])
    /* a design change like any other: the run delivered it, and still has to look at it */
    expect(runState.mutatedFrames.has(frameId)).toBe(true)
    expect(runState.verifiedFrames.has(frameId)).toBe(false)

    /* the redesign is on file now, ahead of the original, and attributed to the agent */
    const after = (await listVersions()).versions
    expect(after).toHaveLength(2)
    expect(after[0]).toMatchObject({ savedBy: roleName(DEFAULT_ROLE_ID), savedByKind: 'agent', width: 1280 })
    expect(after[1]!.id).toBe(original!.id)
  })

  it('refuses a version that is not this frame’s, and says where the ids come from', async () => {
    const result = await execTool(
      call('restore_frame_version', { frame_id: frameId, version_id: 'nope' }),
      canvasId,
      agent(),
      newRunState(),
    )
    expect(result.is_error).toBe(true)
    expect(result.content).toContain('list_frame_versions')
    expect(store.getFrame(frameId)!.html).toContain('Beta')
  })

  it('reaches only frames on its own canvas', async () => {
    const other = store.createCanvas('elsewhere', 'vera').id
    const elsewhere = actions.createFrame(other, { name: 'Away', html: BEFORE }, person())!.id
    for (const [name, input] of [
      ['list_frame_versions', { frame_id: elsewhere }],
      ['restore_frame_version', { frame_id: elsewhere, version_id: 'any' }],
    ] as const) {
      const result = await execTool(call(name, input), canvasId, agent(), newRunState())
      expect(result.is_error).toBe(true)
      expect(result.content).toBe('frame not found on this canvas')
    }
  })

  it('refuses a call without a version id before it runs', async () => {
    const result = await execTool(
      call('restore_frame_version', { frame_id: frameId }),
      canvasId,
      agent(),
      newRunState(),
    )
    expect(result.is_error).toBe(true)
    expect(result.content).toContain('version_id')
  })
})
