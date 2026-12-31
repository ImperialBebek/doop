import { expectText } from './support/expectText.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decisionsOf, storedComments } from './support/persistStandIn.ts'

/* Both surfaces write the canvas; these tests only compare what each answers, so
   persistence is stubbed. */
/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
vi.mock('../server/canvas/canvasSettings.ts', { spy: true })
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

const actions = await import('../server/canvas/actions.ts')
const persist = await import('../server/db/persist.ts')
const settings = await import('../server/canvas/canvasSettings.ts')
const { store } = await import('../server/canvas/store.ts')
const { buildMcpServer } = await import('../server/agents/mcp.ts')
const { agentTouch, agentsInRoom, startPresenceExpiry } = await import('../server/realtime/presence.ts')
const { execTool, newRunState } = await import('../server/agents/resident.ts')
const { NotSaved } = await import('../server/db/writes/notSaved.ts')
const { canvasPages } = await import('../shared/pages.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')

const OWNER = 'test-owner-id'
const html = '<!doctype html><html><body>hi</body></html>'
const actor = () => actions.resolveActor({ name: roleName(DEFAULT_ROLE_ID), kind: 'agent' })

let canvasId: string
let frameId: string
let client: Client
let close: () => Promise<void>

type Answer = { error: boolean; body: unknown }

/** The JSON an answer carries, or its text when it is not JSON (a refusal). */
function body(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

async function overMcp(name: string, args: Record<string, unknown>): Promise<Answer> {
  const result = await client.callTool({ name, arguments: { canvas_id: canvasId, agent_name: 'Claude', ...args } })
  const [first] = result.content as { type: string; text: string }[]
  /* every MCP refusal starts "Error: " (server/agents/mcp/responses.ts `err`), whatever the tool */
  return { error: result.isError === true, body: body(first!.text.replace(/^Error: /, '')) }
}

async function inRun(name: string, input: Record<string, unknown>): Promise<Answer> {
  const result = await execTool({ type: 'tool_use', id: 't1', name, input }, canvasId, actor(), newRunState())
  return { error: result.is_error === true, body: body(expectText(result.content)) }
}

/** Each surface's answer to the same call, made on the canvas as the other left it. */
async function both(name: string, input: Record<string, unknown>) {
  return { mcp: await overMcp(name, input), run: await inRun(name, input) }
}

const pages = () => canvasPages(store.getCanvas(canvasId)!).map(({ id, name }) => ({ id, name }))

beforeEach(async () => {
  actions.wire(
    () => {},
    () => {},
  )
  canvasId = store.createCanvas('Shared', OWNER).id
  storedComments.length = 0
  frameId = actions.createFrame(canvasId, { name: 'Home', width: 390, height: 844, html, x: 0, y: 0 }, actor())!.id
  const server = buildMcpServer('Test Owner', OWNER)
  client = new Client({ name: 'shared-handlers-test', version: '1.0.0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  close = async () => {
    await client.close()
    await server.close()
  }
})

afterEach(async () => {
  store.canvases.delete(canvasId)
  await close()
})

describe('MCP status across a pause', () => {
  const status = 'Designing the pricing page'
  const live = () => agentsInRoom(canvasId).find((p) => p.name === 'Claude')?.status
  const write = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: { agent_name: 'Claude', ...args } })
    expect(result.isError).toBeFalsy()
    return JSON.stringify(result.content)
  }
  const create = (agent_name = 'Claude', html = '') =>
    write('create_frame', { canvas_id: canvasId, agent_name, name: 'Pricing', html })

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    actions.wire(() => {}, agentTouch)
    startPresenceExpiry()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('resumes the same task on a frame write, even if a read reconnected the agent first', async () => {
    expect((await overMcp('set_status', { status })).body).toEqual({ ok: true, status })
    const original = (await persist.readTasks(canvasId))[0]!
    await vi.advanceTimersByTimeAsync(65_000)
    expect(agentsInRoom(canvasId)).toHaveLength(0)
    expect((await persist.readTasks(canvasId))[0]).toMatchObject({ id: original.id, endedAt: expect.any(Number) })
    expect(await create('Other')).toContain('set_status')
    await overMcp('get_tokens', {})
    expect(agentsInRoom(canvasId).some((p) => p.name === 'Claude')).toBe(true)
    expect(live()).toBeUndefined()
    expect(await create()).not.toContain('set_status')
    expect(live()).toBe(status)
    await vi.advanceTimersByTimeAsync(65_000)
    for (const [old_str, new_str] of [
      ['hi', 'Basic'],
      ['Basic', 'Pro'],
      ['Pro', 'Team'],
    ]) {
      expect(await write('edit_frame_html', { frame_id: frameId, old_str, new_str })).not.toContain('set_status')
    }
    const tasks = (await persist.readTasks(canvasId)).filter((task) => task.agentName === 'Claude')
    expect(tasks).toHaveLength(1)
    expect(tasks[0]!.id).toBe(original.id)
    expect(tasks[0]!.endedAt).toBeUndefined()
    expect(tasks[0]!.frameIds).toHaveLength(2)
  })

  it('keeps the announcement through a pause between streamed edits and the end of the stream', async () => {
    await overMcp('set_status', { status })
    const version = String(store.getFrame(frameId)!.updatedAt)
    for (const chunk of [{ start: true, version }, { done: true }]) {
      await vi.advanceTimersByTimeAsync(65_000)
      const result = await write('append_frame_html', { frame_id: frameId, html_chunk: '<p>Pricing</p>', ...chunk })
      expect(result).not.toContain('set_status')
      expect(live()).toBe(status)
    }
  })

  it.each(['clear', 'long absence'])('leaves the old task closed after a %s', async (reason) => {
    await overMcp('set_status', { status })
    await vi.advanceTimersByTimeAsync(65_000)
    if (reason === 'clear') await overMcp('set_status', { status: '' })
    else await vi.advanceTimersByTimeAsync(10 * 60_000 - 65_000)
    expect(await create('Claude', html)).toContain('set_status')
    expect(live()).toBeUndefined()
  })

  it('counts an explicit status even when it matches the inferred text', async () => {
    await create('Claude', html)
    await overMcp('set_status', { status: 'Designing “Pricing”' })
    expect(await create()).not.toContain('set_status')
  })
})

describe('an MCP agent and the Doop Agent get the same answer from a shared tool', () => {
  it('update_canvas', async () => {
    const { mcp, run } = await both('update_canvas', { name: 'Renamed' })
    expect(mcp).toEqual({ error: false, body: { ok: true, id: canvasId, name: 'Renamed' } })
    expect(run).toEqual(mcp)
  })

  it('says a change was not saved, in the words a person gets', async ({ onTestFinished }) => {
    const rename = vi.mocked(settings.renameCanvas).mockImplementation(() => {
      throw new NotSaved(new Error('Failed query: update "canvases"'))
    })
    onTestFinished(() => rename.mockRestore())
    const { mcp, run } = await both('update_canvas', { name: 'Renamed' })
    expect(mcp).toEqual({ error: true, body: "Couldn't save that change. Try again." })
    expect(run).toEqual(mcp)
    expect(rename).toHaveBeenCalledTimes(2)
  })

  it('edit_frame_html with nothing to find', async () => {
    const { mcp, run } = await both('edit_frame_html', { frame_id: frameId, old_str: '', new_str: html })
    expect(mcp).toEqual({ error: true, body: 'old_str must be a non-empty exact HTML string' })
    expect(run).toEqual(mcp)
  })

  it('create_canvas_page', async () => {
    const mcp = await overMcp('create_canvas_page', { name: 'Mobile' })
    const run = await inRun('create_canvas_page', { name: 'Tablet' })
    const [first, second] = pages().slice(1)
    expect(mcp).toEqual({ error: false, body: { ok: true, page: first, pages: pages().slice(0, 2) } })
    expect(run).toEqual({ error: false, body: { ok: true, page: second, pages: pages() } })
  })

  it('set_canvas_pages', async () => {
    const renamed = pages().map((page) => ({ ...page, name: 'Screens' }))
    const { mcp, run } = await both('set_canvas_pages', { expectedPages: renamed, pages: renamed })
    expect(mcp.error).toBe(true)
    expect(run).toEqual(mcp)
    const saved = await overMcp('set_canvas_pages', { expectedPages: pages(), pages: renamed })
    expect(saved).toEqual({ error: false, body: { ok: true, pages: renamed } })
    /* the run saves the same list over the one the MCP call left: the same answer */
    expect(await inRun('set_canvas_pages', { expectedPages: pages(), pages: renamed })).toEqual(saved)
  })

  it('keeps section edits in sync between agents and protects a page containing only sections', async () => {
    await inRun('create_canvas_page', { name: 'Other' })
    const pageId = pages()[1]!.id
    const created = await inRun('create_section', {
      pageId,
      name: 'Launch',
      x: 0,
      y: 0,
      width: 800,
      height: 600,
      stroke: '#ffeeaa',
      borderRadius: 12,
    })
    expect(created.error).toBe(false)
    const { section } = created.body as { section: { id: string } }
    const target = { section_id: section.id, pageId }
    const read = await both('list_sections', { pageId })
    expect(read.run).toEqual(read.mcp)
    expect(read.run.body).toMatchObject({ sections: [{ id: section.id, stroke: '#ffeeaa', borderRadius: 12 }] })
    const update = await inRun('update_section', { ...target, stroke: null, borderRadius: null })
    expect(update.error).toBe(false)
    expect(update.body).not.toHaveProperty('section.stroke')
    expect(update.body).not.toHaveProperty('section.borderRadius')
    const remove = { expectedPages: pages(), pages: pages().slice(0, 1) }
    const refused = await both('set_canvas_pages', remove)
    expect(refused.run).toEqual({ error: true, body: expect.stringContaining('delete_section') })
    expect(refused.mcp).toEqual(refused.run)
    expect((await inRun('delete_section', target)).error).toBe(false)
    expect((await overMcp('set_canvas_pages', remove)).error).toBe(false)
  })

  it('get_prototype and set_prototype_start', async () => {
    const created = await inRun('create_section', { name: 'Launch', frame_ids: [frameId] })
    const { section } = created.body as { section: { id: string; pageId: string } }
    const read = await both('get_prototype', {})
    expect(read.run).toEqual(read.mcp)
    expect(read.run.body).toMatchObject({
      pages: [
        {
          sections: [
            {
              action: 'section:' + section.pageId + '/' + section.id,
              startFrameId: frameId,
              prototype_url: expect.stringContaining('&section=' + section.id),
            },
          ],
        },
      ],
    })
    const set = await both('set_prototype_start', { frame_id: frameId })
    expect(set.mcp.body).toMatchObject({ ok: true, prototype_url: expect.stringContaining(`/c/${canvasId}/proto`) })
    expect(set.run).toEqual(set.mcp)
    const refused = await both('set_prototype_start', { frame_id: 'nope' })
    expect(refused.mcp.error).toBe(true)
    expect(refused.run).toEqual(refused.mcp)
  })

  it('get_canvas', async () => {
    const { mcp, run } = await both('get_canvas', {})
    expect(await both('get_canvas', { view: 'full' })).toEqual({ mcp, run })
    expect(mcp.body).toMatchObject({ id: canvasId, name: 'Shared', frames: [{ id: frameId, name: 'Home' }] })
    expect(run).toEqual(mcp)
    const onePage = await both('get_canvas', { page_id: pages()[0]!.id, approval_status: 'draft' })
    expect(onePage.run).toEqual(onePage.mcp)
    const refused = await both('get_canvas', { page_id: 'nope' })
    expect(refused.mcp.error).toBe(true)
    expect(refused.run).toEqual(refused.mcp)
  })

  it('counts and locates matching frames across pages without the design system', async () => {
    const canvas = store.getCanvas(canvasId)!
    const home = canvas.frames[0]!
    const first = pages()[0]!
    const other = { id: 'other', name: 'Other' }
    canvas.pages = [first, other]
    delete home.pageId
    canvas.frames.push(
      { ...home, id: 'demo', demo: true },
      { ...home, id: 'second', name: 'Homepage', pageId: other.id, x: 100, rotation: 20 },
    )
    const counts = await both('get_canvas', { view: 'pages', query: ' HOME ', status: 'draft' })
    expect(counts.mcp.body).toEqual({
      pages: [
        { ...first, frameCount: 1 },
        { ...other, frameCount: 1 },
      ],
    })
    expect(counts.run).toEqual(counts.mcp)
    const layout = await both('get_canvas', { view: 'layout', query: 'om' })
    expect(layout.mcp.body).toEqual({
      pages: [first, other],
      frames: [
        { id: frameId, name: 'Home', pageId: first.id, x: 0, y: 0, width: 390, height: 844 },
        { id: 'second', name: 'Homepage', pageId: other.id, x: 100, y: 0, width: 390, height: 844, rotation: 20 },
      ],
    })
    expect(layout.run).toEqual(layout.mcp)
    const empty = await both('get_canvas', { view: 'pages', page_id: other.id, status: 'approved' })
    expect(empty.mcp.body).toEqual({ pages: [{ ...other, frameCount: 0 }] })
    expect(empty.run).toEqual(empty.mcp)
    const miss = await both('get_canvas', { view: 'layout', page_id: first.id, query: 'page' })
    expect(miss.mcp.body).toEqual({ pages: [first], frames: [] })
    expect(miss.run).toEqual(miss.mcp)
  })

  it('set_status', async () => {
    const { mcp, run } = await both('set_status', { status: 'Designing the hero' })
    expect(mcp).toEqual({ error: false, body: { ok: true, status: 'Designing the hero' } })
    expect(run).toEqual(mcp)
  })

  it('set_guidelines', async () => {
    const saved = await both('set_guidelines', { name: 'brand', markdown: '# Brand\n\nInk on paper.' })
    expect(saved.mcp.body).toMatchObject({ ok: true, name: 'brand' })
    expect(saved.run).toEqual(saved.mcp)
    /* each deletes a guide that is there */
    await overMcp('set_guidelines', { name: 'tone', markdown: '# Tone' })
    const deleted = await overMcp('set_guidelines', { name: 'brand', markdown: '' })
    expect(deleted).toEqual({ error: false, body: { ok: true, deleted: true } })
    expect(await inRun('set_guidelines', { name: 'tone', markdown: '' })).toEqual(deleted)
    expect(store.getGuidelines(canvasId)).toEqual([])
  })

  it('paginates token dependencies without treating one page as complete coverage', async () => {
    const ids = Array.from(
      { length: 34 },
      (_, i) =>
        actions.createFrame(canvasId, { name: 'Reader ' + i, html: '<p style="color:var(--ink)">Test</p>' }, actor())!
          .id,
    )
    const seen: string[] = []
    let after: string | undefined
    for (const count of [32, 3]) {
      const { mcp, run } = await both('get_tokens', { impact_of: '--ink', impact_after: after })
      expect(mcp.error).toBe(false)
      expect(run).toEqual(mcp)
      const { impact } = mcp.body as { impact: { next_after?: string; frames: { id: string }[] } }
      expect(impact).toMatchObject({ total_frames: 35, checked: count, coverage: 'partial' })
      seen.push(...impact.frames.map((frame) => frame.id))
      after = impact.next_after
    }
    expect(after).toBeUndefined()
    expect(seen).toEqual(ids.sort())
    expect((await overMcp('get_tokens', { impact_of: '--ink', format: 'css' })).error).toBe(true)
    expect((await inRun('get_tokens', { impact_after: frameId })).error).toBe(true)
  })

  it('get_tokens, create_tokens and set_tokens', async () => {
    const empty = await both('get_tokens', {})
    expect(empty.run).toEqual(empty.mcp)
    const brand = (name: string) => ({ tokens: [{ name, type: 'color', value: '#0177d3' }] })
    const created = {
      mcp: await overMcp('create_tokens', brand('--a')),
      run: await inRun('create_tokens', brand('--b')),
    }
    expect(created.mcp.error).toBe(false)
    expect(created.run).toEqual(JSON.parse(JSON.stringify(created.mcp).replaceAll('--a', '--b')))
    const darker = (name: string) => ({ tokens: [{ name, value: '#015ea8' }] })
    const set = { mcp: await overMcp('set_tokens', darker('--a')), run: await inRun('set_tokens', darker('--b')) }
    expect(set.mcp.error).toBe(false)
    expect(set.run).toEqual(JSON.parse(JSON.stringify(set.mcp).replaceAll('--a', '--b')))
    for (const format of [undefined, 'css', 'markdown']) {
      const read = await both('get_tokens', format ? { format } : {})
      expect(read.run, String(format)).toEqual(read.mcp)
    }
    const none = await both('get_tokens', { name_pattern: '--spacing-*' })
    expect(none.run).toEqual(none.mcp)
  })

  it('set_token_themes', async () => {
    const { mcp, run } = await both('set_token_themes', { themes: ['dark'] })
    expect(mcp).toEqual({ error: false, body: { ok: true, themes: ['dark'] } })
    expect(run).toEqual(mcp)
    const refused = await both('set_token_themes', { themes: ['Dark Mode'] })
    expect(refused.mcp.error).toBe(true)
    expect(refused.run).toEqual(refused.mcp)
  })

  it('resolve_comment', async () => {
    const pageId = pages()[0]!.id
    const thread = async (text: string) =>
      (await actions.addCanvasComment(canvasId, { pageId, x: 0, y: 0, text }, 'Ana'))!.id
    const [first, second] = [await thread('Tighter spacing?'), await thread('Darker footer?')]
    const mcp = await overMcp('resolve_comment', { comment_id: first })
    expect(mcp.body).toMatchObject({ ok: true, id: first, alreadyResolved: false })
    expect(await inRun('resolve_comment', { comment_id: second })).toEqual({
      ...mcp,
      /* each answer names the agent that resolved it */
      body: { ...(mcp.body as object), id: second, resolvedBy: actor().name, resolvedAt: expect.any(String) },
    })
    const refused = await both('resolve_comment', { comment_id: 'nope' })
    expect(refused.mcp.error).toBe(true)
    expect(refused.run).toEqual(refused.mcp)
  })

  it('save_decision', async () => {
    const decision = 'Followed the editorial exemplar: its serif headings suit a bookshop'
    const saved = await overMcp('save_decision', { decision })
    expect(saved.body).toMatchObject({ ok: true })
    expect(await inRun('save_decision', { decision: `${decision}, and the cream ground` })).toEqual(saved)
    const again = await both('save_decision', { decision })
    expect(again.run).toEqual(again.mcp)
  })

  it('skips capture across both agent surfaces and resolved comments', async () => {
    actions.setDecisionCapture(canvasId, false)
    const saved = await both('save_decision', { decision: 'Keep corners round' })
    expect(saved.mcp.body).toMatchObject({ saved: false })
    expect(saved.run).toEqual(saved.mcp)
    const { captureDecision } = await import('../server/canvas/actions/memory.ts')
    captureDecision(canvasId, { source: 'comment', from: 'Designer', text: 'Use orange' })
    expect(decisionsOf(canvasId)).toEqual([])
  })

  it('set_canvas_thumbnail', async () => {
    const set = await both('set_canvas_thumbnail', { frame_id: frameId })
    expect(set.mcp).toEqual({ error: false, body: { ok: true, thumbnailFrameId: frameId } })
    expect(set.run).toEqual(set.mcp)
    const refused = await both('set_canvas_thumbnail', { frame_id: 'nope' })
    expect(refused.mcp.error).toBe(true)
    expect(refused.run).toEqual(refused.mcp)
  })
})

it('requires a person to request an agent handoff and never lets an automation sign off', async () => {
  const { body: created } = await inRun('create_section', { name: 'Home', frame_ids: [frameId] })
  const section_id = (created as { section: { id: string } }).section.id
  const { finishReveal } = await import('../server/canvas/actions/playback.ts')
  finishReveal(frameId)
  const { mcp, run } = await both('get_section_handoff', { section_id })
  expect(run).toEqual(mcp)
  const { expectedVersion } = run.body as { expectedVersion: string }
  const input = { section_id, status: 'ready_for_dev', expectedVersion }
  const tool = { type: 'tool_use' as const, id: 'handoff', name: 'set_section_handoff', input }
  const automated = await execTool(tool, canvasId, actor(), newRunState({ requesterId: OWNER, automated: true }))
  expect(automated.is_error).toBe(true)
  expect(automated.content).toContain('automation')
  expect((await inRun('set_section_handoff', input)).error).toBe(true)
  const auth = await import('../server/accounts/auth.ts')
  const name = vi.spyOn(auth, 'getUserName').mockResolvedValue('Owner')
  try {
    const requested = await execTool(tool, canvasId, actor(), newRunState({ requesterId: OWNER }))
    expect(requested.is_error, JSON.stringify(requested.content)).toBeFalsy()
    expect((await overMcp('get_section_handoff', { section_id })).body).toMatchObject({
      status: 'ready_for_dev',
      lastHandoff: { approvedBy: 'Owner', approvedVia: actor().name },
    })
  } finally {
    name.mockRestore()
  }
})
