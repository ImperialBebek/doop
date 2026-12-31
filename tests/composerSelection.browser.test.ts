import { expectText } from './support/expectText.ts'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { pagePerTest, serveBuilt, type BuiltServer } from './browser'
import { Client, freePort, startServer, type Server } from './harness'

describe.skipIf(!findBrowserPath())('prompting with a frame selection', () => {
  const pages = pagePerTest()
  let web: BuiltServer
  let server: Server
  let instructions = ''
  let attempts = 0
  const model = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const message = body && JSON.parse(body).messages?.[0]?.content
    if (typeof message === 'string' && message.includes('Redesign these screens')) {
      instructions = message
      attempts++
    }
    response.writeHead(400, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'End of test' } }))
  })

  beforeAll(async () => {
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
    /* the built app in front of the server: the web server needs the backend's port for its
       proxy and the backend needs its origin as BETTER_AUTH_URL, so the port is picked first */
    const port = await freePort()
    web = await serveBuilt({
      '/api': { target: `http://localhost:${port}` },
      '/ws': { target: `ws://localhost:${port}`, ws: true },
    })
    server = await startServer({
      PORT: String(port),
      BETTER_AUTH_URL: web.origin,
      DOOP_AGENT_PROVIDER: 'anthropic',
      RESIDENT_TASK_LIMIT: '5',
      ANTHROPIC_API_KEY: 'local-test',
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}`,
    })
  }, 60_000)
  afterAll(async () => {
    await server?.stop()
    await web?.close()
    await new Promise<void>((resolve) => model.close(() => resolve()))
  })

  it('sends the three selected frames and retries the same failed card on a second Send', async () => {
    /* straight to the server, not through the web server: that listens on `localhost`, which is
       only ::1 on Linux, and Node's fetch of `localhost` goes to 127.0.0.1. The session cookie is
       the host's, whatever the port, so the page on the web server still carries it. */
    const owner = await new Client(server).signUp('scope@test.dev', 'Scope Tester')
    /* a fresh account is asked the onboarding questions over its first canvas,
       and that modal's overlay would take the first click meant for a layer row */
    await owner.put('/api/me/onboarding', { role: null, intent: null })
    const canvas = await (await owner.post('/api/canvases', { name: 'Scope test' })).json()
    const ids: string[] = []
    for (const name of ['Home', 'Pricing', 'Account', 'Unselected']) {
      const frame = await (
        await owner.post(`/api/canvases/${canvas.id}/frames`, { name, width: 200, height: 100 })
      ).json()
      ids.push(frame.id)
    }
    const selected = ids.slice(0, 3)
    const page = await pages.open()
    await page.setViewport({ width: 1500, height: 900 })
    await page
      .browserContext()
      .setCookie(...Array.from(owner.cookies, ([name, value]) => ({ name, value, domain: 'localhost' })))
    await page.goto(`${web.origin}/c/${canvas.id}`)
    const row = (id: string) => `[data-row-key="${id}"]`
    await page.waitForSelector(row(selected[0]!))
    await page.click(row(selected[0]!))
    await page.keyboard.down('Meta')
    for (const id of selected.slice(1)) await page.click(row(id))
    await page.keyboard.up('Meta')
    await page.keyboard.press('/')
    const composer = 'textarea[aria-label="Ask the Doop Agent"]'
    await page.waitForSelector(composer, { visible: true })
    await page.click(composer)
    await page.type(composer, 'Redesign these screens')
    const saved = page.waitForResponse(
      (r) => r.url().endsWith(`/canvases/${canvas.id}/cards`) && r.request().method() === 'POST',
    )
    await page.click('button[aria-label=Send]')
    const card = await (await saved).json()
    await expect.poll(() => instructions, { timeout: 15_000 }).toContain('Redesign these screens')
    const cardInstructions = instructions.split('\n\n')[0]!
    expect([...cardInstructions.matchAll(/frame ([\w-]+) \("/g)].map((match) => match[1])).toEqual(selected)
    expect(cardInstructions).not.toContain(ids[3]!)
    expect(instructions).not.toContain(ids[3]!)
    expect(instructions).not.toContain('Deliver TWO new frames')

    /* the scope as stored, once the server's writes have landed */
    await server.settleWrites()
    const rows = await server.sql(`SELECT scope FROM tasks WHERE id = '${String(card.id).replaceAll("'", "''")}'`)
    expect(rows).toHaveLength(1)
    expect(JSON.parse(expectText(rows[0]?.scope ?? 'null'))).toEqual({
      frameId: selected[2],
      additionalTargets: selected.slice(0, 2).map((frameId) => ({ frameId })),
    })

    /* The local model refused the first attempt. Resend through the composer,
       leaving the Retry button untouched. The model must receive a second call. */
    await page.waitForSelector('button::-p-text(Retry)', { visible: true })
    await page.click(composer)
    await page.type(composer, 'Redesign these screens')
    await page.waitForSelector('button[aria-label=Send]:enabled')
    const resent = page.waitForResponse(
      (r) => r.url().endsWith(`/canvases/${canvas.id}/cards`) && r.request().method() === 'POST',
    )
    await page.keyboard.press('Enter')
    expect(await (await resent).json()).toMatchObject({ id: card.id, submission: 'retry' })
    await expect.poll(() => attempts, { timeout: 15_000 }).toBe(2)
  }, 60_000)
})
