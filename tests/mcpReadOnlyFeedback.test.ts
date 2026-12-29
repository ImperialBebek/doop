import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as actions from '../server/canvas/actions.ts'
import * as persist from '../server/db/persist.ts'
import { buildMcpServer } from '../server/agents/mcp.ts'
import { store } from '../server/canvas/store.ts'
import type { Canvas, Frame, TaskFeedback } from '../shared/types.ts'
import { storedFeedback } from './support/persistStandIn.ts'

/* A tool annotated readOnlyHint: true must not write. Claiming human feedback
 * writes (deliveredAt, claimedBy, a broadcast), so reads only announce it and
 * the tools that change the canvas keep claiming. */
/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/agents/resident.ts', () => ({ onFeedback: () => {} }))

const OWNER_ID = 'owner-1'

const FRAME: Frame = {
  id: 'f1',
  canvasId: 'c1',
  name: 'Hero',
  html: '<h1>Hi</h1>',
  x: 0,
  y: 0,
  width: 640,
  height: 480,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'alice',
}

const CANVAS: Canvas = { id: 'c1', name: 'Feedback', ownerId: OWNER_ID, createdAt: 0, updatedAt: 0, frames: [FRAME] }

const FEEDBACK: TaskFeedback = {
  id: 'fb1',
  taskId: 't1',
  canvasId: CANVAS.id,
  agentName: 'Claude',
  from: 'alice',
  text: 'make the accent warmer',
  at: 1,
}

async function connect() {
  const server = buildMcpServer('Test Owner', OWNER_ID)
  const client = new Client({ name: 'doop-read-only-feedback-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  return {
    client,
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

async function callText(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = (await client.callTool({ name, arguments: args })) as { content: { type: string; text?: string }[] }
  return result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n')
}

beforeEach(() => {
  vi.restoreAllMocks()
  /* in memory, as the tool's entry point opens it */
  store.init([CANVAS])
  vi.spyOn(store, 'getCanvas').mockImplementation((id: string) => (id === CANVAS.id ? CANVAS : undefined))
  vi.spyOn(store, 'getFrame').mockImplementation((id: string) => (id === FRAME.id ? FRAME : undefined))
  vi.spyOn(actions, 'heartbeatAgent').mockImplementation(() => {})
  vi.spyOn(persist, 'readTasks').mockResolvedValue([])
})

describe('human feedback on read-only MCP tools', () => {
  it.each([
    ['get_canvas', { canvas_id: CANVAS.id, agent_name: 'Claude' }],
    ['get_frame', { frame_id: FRAME.id, agent_name: 'Claude' }],
  ])('%s announces open feedback without claiming it', async (tool, args) => {
    vi.spyOn(actions, 'openFeedbackFor').mockResolvedValue([FEEDBACK])
    const take = vi.spyOn(actions, 'takeFeedbackFor')
    const { client, close } = await connect()
    try {
      const raw = await callText(client, tool, args)
      expect(take).not.toHaveBeenCalled()
      expect(raw).toContain('HUMAN FEEDBACK — 1 open request')
      expect(raw).toContain('get_feedback')
      expect(raw).not.toContain(FEEDBACK.text)
    } finally {
      await close()
    }
  })

  it('still claims and delivers feedback on a tool that changes the canvas', async () => {
    vi.spyOn(actions, 'updateFrame').mockReturnValue(FRAME)
    const take = vi.spyOn(actions, 'takeFeedbackFor').mockResolvedValue([FEEDBACK])
    const { client, close } = await connect()
    try {
      const raw = await callText(client, 'edit_frame_html', {
        frame_id: FRAME.id,
        old_str: 'Hi',
        new_str: 'Hello',
        agent_name: 'Claude',
      })
      expect(take).toHaveBeenCalledWith(
        CANVAS.id,
        expect.objectContaining({ name: 'Claude', agentKey: expect.any(String) }),
      )
      expect(raw).toContain(FEEDBACK.text)
    } finally {
      await close()
    }
  })

  it('answers a change that is made though the feedback could not be claimed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(actions, 'takeFeedbackFor').mockRejectedValue(new Error('database unavailable'))
    const { client, close } = await connect()
    try {
      const raw = await callText(client, 'update_canvas', { canvas_id: CANVAS.id, name: 'Pay', agent_name: 'Claude' })
      expect(raw).toContain('Pay')
      expect(raw).not.toContain('HUMAN FEEDBACK')
    } finally {
      await close()
    }
  })

  it.each([
    ['create_canvas_page', { canvas_id: CANVAS.id, name: 'Mobile', agent_name: 'Claude' }],
    ['update_canvas', { canvas_id: CANVAS.id, name: 'Checkout', agent_name: 'Claude' }],
    [
      'set_canvas_pages',
      {
        canvas_id: CANVAS.id,
        expectedPages: [{ id: 'c1:page1', name: 'Page 1' }],
        pages: [{ id: 'c1:page1', name: 'Main' }],
        agent_name: 'Claude',
      },
    ],
    ['set_page_background', { canvas_id: CANVAS.id, color: '#1e1e1e', agent_name: 'Claude' }],
    ['set_prototype_start', { canvas_id: CANVAS.id, frame_id: FRAME.id, agent_name: 'Claude' }],
  ])('%s claims and delivers feedback like every other write', async (tool, args) => {
    const page = { id: 'c1:page2', name: 'Mobile' }
    vi.spyOn(actions, 'createCanvasPage').mockReturnValue({ page, pages: [{ id: 'c1:page1', name: 'Page 1' }, page] })
    vi.spyOn(actions, 'setCanvasPages').mockImplementation((_id, pages) => pages)
    vi.spyOn(actions, 'renameCanvas').mockReturnValue(CANVAS)
    vi.spyOn(actions, 'setPageBackground').mockReturnValue([{ id: 'c1:page1', name: 'Page 1' }])
    vi.spyOn(actions, 'setFlowStart').mockReturnValue([{ id: 'c1:page1', name: 'Page 1', startFrameId: FRAME.id }])
    const take = vi.spyOn(actions, 'takeFeedbackFor').mockResolvedValue([FEEDBACK])
    const { client, close } = await connect()
    try {
      const raw = await callText(client, tool, args)
      expect(take).toHaveBeenCalledWith(
        CANVAS.id,
        expect.objectContaining({ name: 'Claude', agentKey: expect.any(String) }),
      )
      expect(raw).toContain(FEEDBACK.text)
    } finally {
      await close()
    }
  })
})

describe('openFeedbackFor', () => {
  it('lists what takeFeedbackFor would claim and leaves it unclaimed', async () => {
    const entry: TaskFeedback = { ...FEEDBACK, id: 'fb-real', canvasId: 'c-open' }
    storedFeedback.push(entry)
    expect((await actions.openFeedbackFor('c-open', { name: 'Claude' })).map((f) => f.id)).toEqual(['fb-real'])
    expect(storedFeedback[0]?.deliveredAt).toBeUndefined()
    expect((await actions.takeFeedbackFor('c-open', { name: 'Claude' })).map((f) => f.id)).toEqual(['fb-real'])
    expect(storedFeedback[0]?.claimedBy).toBe('Claude')
    expect(await actions.openFeedbackFor('c-open', { name: 'Claude' })).toEqual([])
  })
})
