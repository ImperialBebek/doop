import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { pagePerTest, serveBuilt, type BuiltServer } from './browser'
import { Client, startServer, type Server } from './harness'

describe.skipIf(!findBrowserPath())('dashboard navigation', () => {
  const pages = pagePerTest()
  let web: BuiltServer
  let server: Server
  let owner: Client
  let page: Page
  let workspaceId: string
  let folderId: string
  let canvasId: string

  beforeAll(async () => {
    const email = 'navigation@test.dev'
    server = await startServer({ ADMIN_EMAILS: email })
    web = await serveBuilt({
      '/api': { target: server.base },
      '/ws': { target: `ws://localhost:${server.port}`, ws: true },
    })
    owner = await new Client(server).signUp(email, 'Tester')
    await owner.put('/api/me/onboarding', { role: null, intent: null })
    workspaceId = (await (await owner.post('/api/workspaces', { name: 'Studio' })).json()).id
    folderId = (await (await owner.post(`/api/workspaces/${workspaceId}/folders`, { name: 'Marketing' })).json()).id
    canvasId = (await (await owner.post('/api/canvases', { name: 'Launch', workspaceId, folderId })).json()).id
  }, 60_000)

  afterAll(async () => {
    await server?.stop()
    await web?.close()
  })

  beforeEach(async () => {
    page = await pages.open()
    await page.setViewport({ width: 1280, height: 900 })
    await page
      .browserContext()
      .setCookie(...Array.from(owner.cookies, ([name, value]) => ({ name, value, domain: 'localhost' })))
  })

  const click = (name: string) => page.locator(`::-p-aria(${name}[role="button"])`).click()
  const active = (name: string) => page.waitForSelector(`button[aria-current="page"] ::-p-text(${name})`)
  const param = (name: string) => new URL(page.url()).searchParams.get(name)

  it('returns from a canvas to its folder, including after reload and Forward', async () => {
    await page.goto(web.origin)
    await click('Studio')
    await click('Marketing')
    await page.locator('button ::-p-text(Launch)').click()
    await page.waitForSelector('[data-page-id]')
    expect(new URL(page.url()).pathname).toBe(`/c/${canvasId}`)
    await page.goBack()
    await page.waitForSelector('nav h2')
    expect(param('scope')).toBe(`ws:${workspaceId}/${folderId}`)
    await page.reload()
    await page.waitForSelector('nav h2')
    await page.goBack()
    await active('All canvases')
    expect(param('scope')).toBe(`ws:${workspaceId}`)
    await page.goForward()
    await page.waitForSelector('nav h2')
  })

  it('opens a newly created folder and keeps it selected', async () => {
    await page.goto(web.origin + `/?scope=ws:${workspaceId}`)
    await page.waitForSelector('::-p-text(Marketing)')
    await click('New folder')
    await page.locator('input[aria-label="Folder name"]').fill('Design')
    await page.keyboard.press('Enter')
    await page.waitForSelector('nav h2 ::-p-text(Design)')
    expect(param('scope')).toMatch(`ws:${workspaceId}/`)
  })

  it('opens a newly created workspace without replaying the dialog on Back', async () => {
    await page.goto(web.origin + '/?workspace=new')
    await page.locator('input[aria-label="Workspace name"]').fill('New studio')
    await page.keyboard.press('Enter')
    await page.waitForSelector('h2 ::-p-text(New studio)')
    expect(param('scope')).toMatch(/^ws:/)
    await page.goBack()
    expect(new URL(page.url()).search).toBe('')
  })

  it('keeps Billing after checkout without repeating the checkout on reload', async () => {
    await page.goto(web.origin + `/w/${workspaceId}?checkout=canceled&session_id=once&from=rail#top`)
    await active('Plan & billing')
    expect(page.url()).toContain('?from=rail&pane=billing#top')
    await page.reload()
    await active('Plan & billing')
  })

  it('replaces a stale folder link without losing the workspace or trapping Back', async () => {
    await page.goto(web.origin + '/settings')
    await page.goto(web.origin + `/?scope=ws:${workspaceId}/missing`)
    await active('All canvases')
    expect(param('scope')).toBe(`ws:${workspaceId}`)
    await page.goBack()
    await active('General')
  })

  it.each([
    ['/settings?pane=fonts&from=%2Fc%2Fabc#top', 'Fonts', 'Appearance', 'appearance'],
    ['/admin', 'Canvases', 'Sign-in', 'signin'],
    ['/w/', 'People', 'Fonts', 'fonts'],
  ])('keeps the active pane on %s', async (path, first, next, value) => {
    await page.goto(web.origin + (path === '/w/' ? path + workspaceId : path))
    await active(first)
    await click(next)
    await active(next)
    expect(param('pane')).toBe(value)
    if (path.startsWith('/settings')) expect(page.url()).toContain('from=%2Fc%2Fabc#top')
    await click(next)
    await page.reload()
    await active(next)
    await page.goBack()
    await active(first)
  })
})
