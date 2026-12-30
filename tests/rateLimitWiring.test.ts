import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * The per-minute caps are configurable through environment variables. This
 * loads the MCP server fresh with MCP_UPLOADS_PER_MIN=2 and drives real
 * upload_asset calls, so a wrong env key or a missed call site would fail here
 * instead of quietly leaving the tool at its old default.
 */

/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

const OWNER_ID = 'rate-limit-owner'

interface CallResult {
  content: Array<{ type: string; text?: string }>
  isError?: boolean
}

async function connect() {
  const { buildMcpServer } = await import('../server/agents/mcp.ts')
  const { store } = await import('../server/canvas/store.ts')
  /* upload_asset resolves its canvas through canAccessCanvas, so the owner
     must actually own a canvas for the call to reach the limiter */
  const canvas = store.createCanvas('rate limits', OWNER_ID)
  const server = buildMcpServer('Test Owner', OWNER_ID)
  const client = new Client({ name: 'doop-rate-limit-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  return { client, canvasId: canvas.id, close: () => server.close() }
}

async function upload(client: Client, canvasId: string, args: Record<string, unknown> = {}) {
  const result = (await client.callTool({
    name: 'upload_asset',
    arguments: { local_file: true, canvas_id: canvasId, agent_name: 'Test', ...args },
  })) as unknown as CallResult
  const raw = result.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n')
  return { raw, isError: result.isError }
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('configurable tool rate limits', () => {
  it('issues two batches of 50 and leaves the remaining 20 slots after refusing a larger batch', async () => {
    const { client, canvasId, close } = await connect()
    try {
      for (const count of [0, 1.5, 51]) expect((await upload(client, canvasId, { count })).isError).toBe(true)
      for (const source of [{ data: 'AAAA' }, { source_url: 'https://example.com/image' }]) {
        const refused = await upload(client, canvasId, { ...source, local_file: false, count: 2 })
        expect(refused.raw).toContain('count requires local_file=true')
      }
      const urls = new Set<string>()
      for (const count of [50, 50, 21, 20]) {
        const result = await upload(client, canvasId, { count })
        if (count === 21) {
          expect(result.raw).toMatch(/rate limit.*Retry in/)
          continue
        }
        const batch = JSON.parse(result.raw) as { upload_urls: string[] }
        expect(batch.upload_urls).toHaveLength(count)
        for (const url of batch.upload_urls) urls.add(url)
      }
      expect(urls.size).toBe(120)
      expect((await upload(client, canvasId)).isError).toBe(true)
    } finally {
      await close()
    }
  })

  it('charges remote and inline files to the same budget as ticket transfers', async () => {
    vi.stubEnv('MCP_UPLOAD_MIB_PER_MIN', '1')
    const { client, canvasId, close } = await connect()
    const { startUpload } = await import('../server/agents/mcp/rateLimits.ts')
    const remote = await import('../server/lib/publicUrl.ts')
    const fetch = vi.spyOn(remote, 'fetchPinnedPublicUrl').mockResolvedValue(new Response('remote image'))
    try {
      using transfer = startUpload(OWNER_ID)
      transfer.charge(1024 * 1024)
      for (const source of [{ data: 'AAAA' }, { source_url: 'https://example.com/image' }]) {
        const refused = await upload(client, canvasId, { ...source, local_file: false })
        expect(refused.raw).toMatch(/1 MiB.*Retry in/)
      }
    } finally {
      fetch.mockRestore()
      await close()
    }
  })

  it('shares five concurrent transfers per account and releases capacity on failure', async () => {
    const { startUpload } = await import('../server/agents/mcp/rateLimits.ts')
    const held = Array.from({ length: 4 }, () => startUpload(OWNER_ID))
    try {
      expect(() => {
        using fifth = startUpload(OWNER_ID)
        using other = startUpload('another-owner')
        other.charge(1)
        fifth.charge(1)
        expect(() => startUpload(OWNER_ID)).toThrow(/5 simultaneous/)
        throw new Error('transfer failed')
      }).toThrow('transfer failed')
      using retry = startUpload(OWNER_ID)
      retry.charge(1)
    } finally {
      for (const upload of held) upload[Symbol.dispose]()
    }
  })

  it('enforces MCP_UPLOADS_PER_MIN across fresh servers for the same account', async () => {
    vi.stubEnv('MCP_UPLOADS_PER_MIN', '2')
    const { client, canvasId, close } = await connect()
    try {
      for (let i = 0; i < 2; i++) {
        const r = await upload(client, canvasId)
        expect(r.isError).toBeFalsy()
        expect(r.raw).toContain('upload_url')
      }
    } finally {
      await close()
    }

    /* Each HTTP request builds a new server. The same account still uses
       its existing allowance, even when it uploads to another canvas. */
    const next = await connect()
    try {
      const limited = await upload(next.client, next.canvasId)
      expect(limited.isError).toBe(true)
      expect(limited.raw).toContain('rate limit')
    } finally {
      await next.close()
    }
  })
})
