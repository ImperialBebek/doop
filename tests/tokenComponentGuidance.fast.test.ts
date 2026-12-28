import { describe, expect, it } from 'vitest'
import { COMPONENTS, COMPOSE_CHECK, DESIGN_BRIEF, DOOP_GUIDE, FRAME_STYLES, SYSTEM_FIRST } from '../server/agents/guide'
import { RESIDENT_TOOLS, systemFor } from '../server/agents/resident'
import { AGENT_ROLES } from '../shared/agents'

/**
 * The rules on tokens, components and frame CSS are written once and handed to every agent.
 * These check that each one receives them, not how they are worded.
 */
describe('tokens, components and frame CSS in the agent guidance', () => {
  it('reaches MCP agents in the guide, the component system before the rest', () => {
    expect(DOOP_GUIDE).toContain(FRAME_STYLES)
    expect(DOOP_GUIDE).toContain(SYSTEM_FIRST)
    expect(DOOP_GUIDE.indexOf(SYSTEM_FIRST)).toBeLessThan(DOOP_GUIDE.indexOf('## The room you'))
  })

  it('reaches every resident role in the same words', () => {
    for (const role of AGENT_ROLES) {
      const prompt = systemFor(role)
      for (const rules of [DESIGN_BRIEF, COMPONENTS, SYSTEM_FIRST, FRAME_STYLES]) expect(prompt).toContain(rules)
    }
  })

  it('asks for the check at the moment HTML is written, over MCP and in the resident', async () => {
    const { buildMcpServer } = await import('../server/agents/mcp')
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
    const server = buildMcpServer('Test Owner', 'test-owner-id')
    const client = new Client({ name: 'guidance-test', version: '1.0.0' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(b)
    await client.connect(a)
    const { tools } = await client.listTools()
    await client.close()
    for (const name of ['create_frame', 'append_frame_html', 'set_frame_html'])
      expect(tools.find((tool) => tool.name === name)?.description).toContain(COMPOSE_CHECK)
    for (const name of ['create_frame', 'set_frame_html', 'begin_frame_rewrite'])
      expect(RESIDENT_TOOLS.find((tool) => tool.name === name)?.description).toContain(COMPOSE_CHECK)
  })
})
