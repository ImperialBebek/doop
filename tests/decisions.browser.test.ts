import { describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { pagePerTest, serveBuilt } from './browser'
import { Client, freePort, startServer } from './harness'

describe.skipIf(!findBrowserPath())('canvas Memory', () => {
  const pages = pagePerTest()
  it('updates the switch and decision list from the room and keeps both changes after reload', async () => {
    const port = await freePort()
    const web = await serveBuilt({
      '/api': { target: `http://localhost:${port}` },
      '/ws': { target: `ws://localhost:${port}`, ws: true },
    })
    const env = { PORT: String(port), BETTER_AUTH_URL: web.origin, ANTHROPIC_API_KEY: '' }
    let server = await startServer(env)
    const page = await pages.open()
    try {
      const owner = await new Client(server).signUp('memory@example.test', 'Tester')
      await owner.put('/api/me/onboarding', { role: null, intent: null })
      const canvas = await (await owner.post('/api/canvases', { name: 'Memory test' })).json()
      const { secret } = await (await owner.post('/api/agent-keys', { name: 'Designer' })).json()
      await page.setViewport({ width: 1440, height: 900 })
      await page
        .browserContext()
        .setCookie(...Array.from(owner.cookies, ([name, value]) => ({ name, value, domain: 'localhost' })))
      const open = async () => {
        await page.goto(`${web.origin}/c/${canvas.id}`)
        await page.locator('button[aria-label="Memory"],button[role="tab"][title^="Design memory"]').click()
        await page.waitForSelector('[role="tabpanel"] [role="switch"]')
      }
      await open()
      const toggle = '[role="tabpanel"] [role="switch"]'
      const remove = 'button[aria-label="Delete decision"]'
      await page.waitForSelector(toggle + '[aria-checked=true]')
      const res = await fetch(`${server.base}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'save_decision',
            arguments: { canvas_id: canvas.id, agent_name: 'Designer', decision: 'Prefer green for primary buttons' },
          },
        }),
      })
      expect(await res.text()).toContain('Saved to the canvas Memory')
      await page.waitForSelector(remove)
      await page.locator(toggle).click()
      await page.waitForSelector(toggle + '[aria-checked=false]')
      await page.locator(remove).click()
      await page.locator('[role="alertdialog"] button ::-p-text(Cancel)').click()
      await page.locator(remove).click()
      await page.locator('[role="alertdialog"] button ::-p-text(Delete decision)').click()
      await page.waitForSelector(remove, { hidden: true })
      await page.goto('about:blank')
      await server.settleWrites()
      await server.stop({ keepData: true })
      server = await startServer(env, server.dataDir)
      await open()
      await page.waitForSelector(toggle + '[aria-checked=false]')
      expect(await page.$(remove)).toBeNull()
      await page.locator(toggle).click()
      await page.waitForSelector(toggle + '[aria-checked=true]')
    } finally {
      await page.close()
      await server.stop()
      await web.close()
    }
  }, 90000)
})
